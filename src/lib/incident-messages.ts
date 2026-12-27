export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
export const MAX_CASE_MEDIA_BYTES = 100 * 1024 * 1024;
// Base64 expands binary by 4/3; reserve space for JSON metadata and escaped text.
export const MAX_MEDIA_BASE64_CHARS = 4 * Math.ceil(MAX_VIDEO_BYTES / 3);
export const MAX_MESSAGE_BODY_BYTES = MAX_MEDIA_BASE64_CHARS + 64 * 1024;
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
