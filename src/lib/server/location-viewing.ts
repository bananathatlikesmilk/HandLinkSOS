import { error } from '@sveltejs/kit';
import { and, count, eq, gt, isNull, lte } from 'drizzle-orm';
import type { db } from './db/index.ts';
import { locationRecipient, locationSession, locationView, notification } from './db/schema.ts';
import { activeSharingOwner, sharingCandidates, type SharingExecutor } from './location-policy.ts';

export const VIEW_TIMEOUT_MS = 30000;
export type LocationViewInput = { watchId: string; active: boolean };

function personViews(executor: SharingExecutor, sessionId: string, viewerId: string) {
	return executor
		.select()
		.from(locationView)
		.where(
			and(
				eq(locationView.sessionId, sessionId),
				eq(locationView.viewerUserId, viewerId),
				isNull(locationView.endedAt)
			)
		)
		.all();
}

function endView(executor: SharingExecutor, row: typeof locationView.$inferSelect, now: Date) {
	executor
		.update(locationView)
		.set({ endedAt: now })
		.where(and(eq(locationView.id, row.id), isNull(locationView.endedAt)))
		.run();
	// Closing one tab must not report a departure while another tab/device remains active.
	if (personViews(executor, row.sessionId, row.viewerUserId).length) return;
	const session = executor
		.select()
		.from(locationSession)
		.where(eq(locationSession.id, row.sessionId))
		.get();
	if (!session || session.cancelledAt || session.expiresAt <= now) return;
	const owner = activeSharingOwner(executor, session.ownerProfileId);
	const viewer = sharingCandidates(executor, session.ownerProfileId).find(
		(person) => person.userId === row.viewerUserId
	);
	const selected = executor
		.select()
		.from(locationRecipient)
		.where(
			and(
				eq(locationRecipient.sessionId, row.sessionId),
				eq(locationRecipient.userId, row.viewerUserId),
				isNull(locationRecipient.revokedAt)
			)
		)
		.get();
	if (!owner || !viewer || !selected) return;
	executor
		.insert(notification)
		.values({
			userId: owner.user.id,
			locationSessionId: row.sessionId,
			type: 'location_view_stopped',
			actorUserId: row.viewerUserId,
			actorName: viewer.name,
			deliveryKey: `location_view_stopped:${row.episodeId}`,
			createdAt: now
		})
		.onConflictDoNothing()
		.run();
}

// Lease expiry covers killed apps, crashes and connection loss when a closing request cannot arrive.
export function expireLocationViewers(database: typeof db, now = new Date()) {
	return database.transaction(
		(tx) => {
			const rows = tx
				.select()
				.from(locationView)
				.where(
					and(
						isNull(locationView.endedAt),
						lte(locationView.lastSeenAt, new Date(now.getTime() - VIEW_TIMEOUT_MS))
					)
				)
				.limit(500)
				.all();
			for (const row of rows) endView(tx, row, now);
			return rows.length;
		},
		{ behavior: 'immediate' }
	);
}

// The request service authorizes the current viewer and available point before calling this.
export function recordLocationView(
	executor: SharingExecutor,
	session: typeof locationSession.$inferSelect,
	viewer: { id: string; name: string },
	input: LocationViewInput,
	now = new Date()
) {
	const existing = executor
		.select()
		.from(locationView)
		.where(eq(locationView.id, input.watchId))
		.get();
	if (existing && (existing.sessionId !== session.id || existing.viewerUserId !== viewer.id))
		error(404, 'Viewing session not available.');
	if (existing) {
		if (existing.endedAt) return !input.active;
		if (input.active)
			executor
				.update(locationView)
				.set({ lastSeenAt: now })
				.where(eq(locationView.id, existing.id))
				.run();
		else endView(executor, existing, now);
		return true;
	}
	const recent = executor
		.select({ n: count() })
		.from(locationView)
		.where(
			and(
				eq(locationView.viewerUserId, viewer.id),
				gt(locationView.startedAt, new Date(now.getTime() - 60000))
			)
		)
		.get()!.n;
	if (recent >= 60) error(429, 'Too many viewing sessions. Wait a minute and try again.');
	const active = personViews(executor, session.id, viewer.id);
	if (input.active && active.length >= 10)
		error(429, 'Close another location viewer before opening more.');
	const episodeId = active[0]?.episodeId ?? input.watchId;
	executor
		.insert(locationView)
		.values({
			id: input.watchId,
			sessionId: session.id,
			viewerUserId: viewer.id,
			episodeId,
			startedAt: now,
			lastSeenAt: now,
			endedAt: input.active ? null : now
		})
		.run();
	// A close that arrives before its opening request leaves a tombstone, preventing late resurrection.
	if (!input.active || active.length) return true;
	const owner = activeSharingOwner(executor, session.ownerProfileId)!;
	const previous = executor
		.select({ id: notification.id })
		.from(notification)
		.where(eq(notification.deliveryKey, `location_viewed:${session.id}:${viewer.id}`))
		.get();
	executor
		.insert(notification)
		.values({
			userId: owner.user.id,
			locationSessionId: session.id,
			type: previous ? 'location_view_returned' : 'location_viewed',
			actorUserId: viewer.id,
			actorName: viewer.name,
			createdAt: now,
			deliveryKey: previous
				? `location_view_returned:${episodeId}`
				: `location_viewed:${session.id}:${viewer.id}`
		})
		.onConflictDoNothing()
		.run();
	return true;
}
