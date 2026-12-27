import { privateJson, readInput } from '#lib/server/api.ts';
import {
	conversationAccess,
	listMessages,
	messageInput,
	sendMessage
} from '#lib/server/incident-messages.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => privateJson(listMessages(event, event.params.id));
export const POST: RequestHandler = async (event) => {
	conversationAccess(event, event.params.id);
	const input = await readInput(event, messageInput, 15 * 1024 * 1024);
	return privateJson(sendMessage(event, event.params.id, input));
};
