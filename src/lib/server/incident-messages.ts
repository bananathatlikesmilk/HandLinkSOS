import { error, type RequestEvent } from '@sveltejs/kit';
import { and, asc, count, eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from './db/index.ts';
import { incident, incidentMessage, user } from './db/schema.ts';
import { requireStaff, requireUser } from './api.ts';
import { assertIncidentLgu } from './lgu-scope.ts';
import { canHandleIncident } from './incident-workflow.ts';
import {
	MAX_CASE_MEDIA_BYTES,
	MAX_MEDIA_BASE64_CHARS,
	MAX_PHOTO_BYTES,
	MAX_VIDEO_BYTES,
	type IncidentMessage
} from '../incident-messages.ts';

export const messageInput = z
	.strictObject({
		id: z.uuid(),
		text: z.string().trim().max(2000).default(''),
		attachment: z
			.strictObject({
				name: z.string().trim().min(1).max(150),
				base64: z.string().min(4).max(MAX_MEDIA_BASE64_CHARS)
			})
			.optional()
	})
	.refine(
		(input) => !!input.text || !!input.attachment,
		'Enter a message or select a photo/video.'
	);

export function conversationAccess(event: RequestEvent, id: string | undefined) {
	if (!id || !z.uuid().safeParse(id).success) error(400, 'Invalid incident ID.');
	const role = event.locals.user
		? db.select({ role: user.role }).from(user).where(eq(user.id, event.locals.user.id)).get()?.role
		: null;
	const actor =
		role === 'admin' || role === 'dispatcher' ? requireStaff(event) : requireUser(event).identity;
	const row = db.select().from(incident).where(eq(incident.id, id)).get();
	if (!row) error(404, 'Conversation not found.');
	const isCaller = (actor.role ?? 'user') === 'user';
	if (isCaller) {
		if (row.callerUserId !== actor.id) error(404, 'Conversation not found.');
	} else {
		const staff = requireStaff(event);
		assertIncidentLgu(staff, row.id);
		if (
			!canHandleIncident(staff, row.id) ||
			(row.dispatcherUserId && row.dispatcherUserId !== staff.id)
		)
			error(404, 'Conversation not found.');
	}
	return { actor, row, senderKind: isCaller ? ('caller' as const) : ('dispatcher' as const) };
}

const fields = {
	id: incidentMessage.id,
	sequence: incidentMessage.sequence,
	senderKind: incidentMessage.senderKind,
	senderName: incidentMessage.senderName,
	text: incidentMessage.text,
	mediaType: incidentMessage.mediaType,
	mediaName: incidentMessage.mediaName,
	mediaBytes: incidentMessage.mediaBytes,
	createdAt: incidentMessage.createdAt
};
function serialize(row: Omit<IncidentMessage, 'createdAt'> & { createdAt: Date }): IncidentMessage {
	return {
		id: row.id,
		sequence: row.sequence,
		senderKind: row.senderKind,
		senderName: row.senderName,
		text: row.text,
		mediaType: row.mediaType,
		mediaName: row.mediaName,
		mediaBytes: row.mediaBytes,
		createdAt: row.createdAt.toISOString()
	};
}

export function listMessages(event: RequestEvent, id: string | undefined) {
	return db.transaction(() => {
		const { row } = conversationAccess(event, id);
		const after = z.coerce
			.number()
			.int()
			.min(0)
			.max(Number.MAX_SAFE_INTEGER)
			.safeParse(event.url.searchParams.get('after') ?? '0');
		if (!after.success) error(422, 'Invalid message page.');
		return {
			messages: db
				.select(fields)
				.from(incidentMessage)
				.where(
					and(eq(incidentMessage.incidentId, row.id), gt(incidentMessage.sequence, after.data))
				)
				.orderBy(asc(incidentMessage.sequence))
				.limit(1000)
				.all()
				.map(serialize),
			closed: row.status === 'Resolved',
			canSend: row.status !== 'Resolved'
		};
	});
}

function decodeAttachment(input: z.output<typeof messageInput>['attachment']) {
	if (!input) return { media: null, mediaType: null, mediaName: null, mediaBytes: 0 };
	if (input.base64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.base64))
		error(422, 'Invalid attachment encoding.');
	const media = Buffer.from(input.base64, 'base64');
	if (media.toString('base64') !== input.base64) error(422, 'Invalid attachment encoding.');
	let mediaType = '';
	if (media.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) mediaType = 'image/jpeg';
	else if (media.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
		mediaType = 'image/png';
	else if (media.toString('ascii', 0, 4) === 'RIFF' && media.toString('ascii', 8, 12) === 'WEBP')
		mediaType = 'image/webp';
	else if (
		media.toString('ascii', 4, 8) === 'ftyp' &&
		/^(isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV)$/.test(media.toString('ascii', 8, 12))
	)
		mediaType = 'video/mp4';
	else if (
		media.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163])) &&
		media.subarray(0, 4096).includes(Buffer.from('webm'))
	)
		mediaType = 'video/webm';
	if (!mediaType) error(422, 'Choose a JPEG, PNG, WebP photo or MP4/WebM video.');
	if (media.length > (mediaType.startsWith('image/') ? MAX_PHOTO_BYTES : MAX_VIDEO_BYTES))
		error(413, 'Photos must be 10 MB or smaller; videos must be 25 MB or smaller.');
	const mediaName = input.name.replace(/[\\/\p{Cc}]/gu, '_');
	return { media, mediaType, mediaName, mediaBytes: media.length };
}

export function sendMessage(
	event: RequestEvent,
	id: string | undefined,
	input: z.output<typeof messageInput>
) {
	const attachment = decodeAttachment(input.attachment);
	return db.transaction(
		(tx) => {
			const { actor, row, senderKind } = conversationAccess(event, id);
			const prior = tx.select().from(incidentMessage).where(eq(incidentMessage.id, input.id)).get();
			if (prior) {
				if (
					prior.incidentId !== row.id ||
					prior.senderUserId !== actor.id ||
					prior.text !== input.text ||
					prior.mediaName !== attachment.mediaName ||
					prior.mediaType !== attachment.mediaType ||
					!!prior.media !== !!attachment.media ||
					(prior.media && attachment.media && !prior.media.equals(attachment.media))
				)
					error(409, 'This message request ID was already used.');
				return { message: serialize(prior) };
			}
			if (row.status === 'Resolved')
				error(409, 'This incident is resolved. The conversation is read-only.');
			const now = new Date();
			if (
				tx
					.select({ n: count() })
					.from(incidentMessage)
					.where(
						and(
							eq(incidentMessage.senderUserId, actor.id),
							gt(incidentMessage.createdAt, new Date(now.getTime() - 60000))
						)
					)
					.get()!.n >= 30
			)
				error(429, 'Too many messages. Wait a moment before sending again.');
			const totals = tx
				.select({ n: count(), bytes: sql<number>`coalesce(sum(${incidentMessage.mediaBytes}),0)` })
				.from(incidentMessage)
				.where(eq(incidentMessage.incidentId, row.id))
				.get()!;
			if (totals.n >= 1000 || totals.bytes + attachment.mediaBytes > MAX_CASE_MEDIA_BYTES)
				error(413, 'This case has reached its message or media storage limit.');
			tx.insert(incidentMessage)
				.values({
					id: input.id,
					incidentId: row.id,
					senderUserId: actor.id,
					senderKind,
					senderName: actor.name,
					text: input.text,
					...attachment,
					createdAt: now
				})
				.run();
			return {
				message: serialize(
					tx.select(fields).from(incidentMessage).where(eq(incidentMessage.id, input.id)).get()!
				)
			};
		},
		{ behavior: 'immediate' }
	);
}

export function messageMedia(
	event: RequestEvent,
	id: string | undefined,
	messageId: string | undefined
) {
	return db.transaction(() => {
		const { row } = conversationAccess(event, id);
		if (!messageId || !z.uuid().safeParse(messageId).success) error(404, 'Attachment not found.');
		const message = db
			.select()
			.from(incidentMessage)
			.where(and(eq(incidentMessage.incidentId, row.id), eq(incidentMessage.id, messageId)))
			.get();
		if (!message?.media || !message.mediaType) error(404, 'Attachment not found.');
		const bytes = message.media;
		const headers = new Headers({
			'Content-Type': message.mediaType,
			'Cache-Control': 'private, no-store',
			'X-Content-Type-Options': 'nosniff',
			'Cross-Origin-Resource-Policy': 'same-origin',
			'Content-Security-Policy': "default-src 'none'; sandbox",
			'Accept-Ranges': 'bytes',
			'Content-Disposition': 'inline'
		});
		const range = event.request.headers.get('range');
		if (range) {
			const match = /^bytes=(\d*)-(\d*)$/.exec(range);
			if (!match || (!match[1] && !match[2]))
				return new Response(null, {
					status: 416,
					headers: { 'Content-Range': `bytes */${bytes.length}` }
				});
			const start = match[1] ? Number(match[1]) : Math.max(0, bytes.length - Number(match[2]));
			const end =
				match[1] && match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1;
			if (
				!Number.isSafeInteger(start) ||
				!Number.isSafeInteger(end) ||
				start > end ||
				start >= bytes.length
			)
				return new Response(null, {
					status: 416,
					headers: { 'Content-Range': `bytes */${bytes.length}` }
				});
			headers.set('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
			headers.set('Content-Length', String(end - start + 1));
			return new Response(new Uint8Array(bytes.subarray(start, end + 1)), { status: 206, headers });
		}
		headers.set('Content-Length', String(bytes.length));
		return new Response(new Uint8Array(bytes), { headers });
	});
}
