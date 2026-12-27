export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
export const MAX_CASE_MEDIA_BYTES = 24 * 1024 * 1024;
export type IncidentMessage = {
	id: string;
	sequence: number;
	senderKind: 'caller' | 'dispatcher';
	senderName: string;
	text: string;
	mediaType: string | null;
	mediaName: string | null;
	mediaBytes: number;
	createdAt: string;
};
export type IncidentConversation = {
	messages: IncidentMessage[];
	closed: boolean;
	canSend: boolean;
};
