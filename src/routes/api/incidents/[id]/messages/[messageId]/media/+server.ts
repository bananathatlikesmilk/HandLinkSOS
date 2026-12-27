import { messageMedia } from '#lib/server/incident-messages.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) =>
	messageMedia(event, event.params.id, event.params.messageId);
