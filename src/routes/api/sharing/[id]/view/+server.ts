import { z } from 'zod';
import { privateJson, readInput, requireUser } from '#lib/server/api.ts';
import { viewSharing } from '#lib/server/sharing.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	requireUser(event);
	const input = await readInput(
		event,
		z.union([z.strictObject({}), z.strictObject({ watchId: z.uuid(), active: z.boolean() })])
	);
	return privateJson(
		viewSharing(
			event,
			event.params.id,
			typeof input.watchId === 'string' && typeof input.active === 'boolean'
				? { watchId: input.watchId, active: input.active }
				: undefined
		)
	);
};
