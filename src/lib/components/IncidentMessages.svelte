<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { ImagePlus, MessageCircle, Video } from '@lucide/svelte';
	import { resolve } from '$app/paths';
	import { apiRequest } from '#lib/client/request.ts';
	import {
		MAX_PHOTO_BYTES,
		MAX_VIDEO_BYTES,
		type IncidentConversation,
		type IncidentMessage
	} from '#lib/incident-messages.ts';
	let { incidentId, caller = false }: { incidentId: string; caller?: boolean } = $props();
	let messages = $state<IncidentMessage[]>([]);
	let text = $state('');
	let file = $state<File | null>(null);
	let closed = $state(false);
	let canSend = $state(false);
	let loading = $state(true);
	let sending = $state(false);
	let error = $state('');
	let loadError = $state('');
	let notice = $state('');
	let input = $state<HTMLInputElement>();
	let list: HTMLOListElement;
	let controller: AbortController;
	let stopped = false;
	let reading = false;
	let cursor = 0;
	let draftVersion = 0;
	type Draft = { id: string; text: string; attachment?: { name: string; base64: string } };
	let pending: Draft | null = null;
	const endpoint = $derived(resolve('/api/incidents/[id]/messages', { id: incidentId }));
	function changed() {
		draftVersion++;
		pending = null;
		notice = '';
	}
	async function refresh() {
		if (reading || stopped || document.hidden) return;
		reading = true;
		try {
			const result = await apiRequest<IncidentConversation>(`${endpoint}?after=${cursor}`, {
				signal: controller.signal
			});
			if (stopped) return;
			const stick = !list || list.scrollHeight - list.scrollTop - list.clientHeight < 60;
			const ids = new Set(messages.map((message) => message.id));
			messages = [...messages, ...result.messages.filter((message) => !ids.has(message.id))].sort(
				(a, b) => a.sequence - b.sequence
			);
			cursor = result.messages.at(-1)?.sequence ?? cursor;
			closed = result.closed;
			canSend = result.canSend;
			loadError = '';
			await tick();
			if (!stopped && stick && list) list.scrollTop = list.scrollHeight;
		} catch (cause) {
			if (!stopped) {
				loadError = cause instanceof Error ? cause.message : 'Messages could not refresh.';
				canSend = false;
				if (
					cause &&
					typeof cause === 'object' &&
					'status' in cause &&
					[401, 403, 404].includes(Number(cause.status))
				)
					messages = [];
			}
		} finally {
			if (!stopped) {
				loading = false;
				reading = false;
			}
		}
	}
	function selectFile(event: Event) {
		changed();
		error = '';
		const selected = (event.currentTarget as HTMLInputElement).files?.[0] ?? null;
		if (
			selected &&
			(!['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'].includes(
				selected.type
			) ||
				selected.size > (selected.type.startsWith('image/') ? MAX_PHOTO_BYTES : MAX_VIDEO_BYTES))
		) {
			error = 'Choose a JPEG, PNG or WebP photo up to 10 MB, or MP4/WebM video up to 25 MB.';
			file = null;
			if (input) input.value = '';
			return;
		}
		file = selected;
	}
	async function send(event: SubmitEvent) {
		event.preventDefault();
		if (sending || !canSend || (!text.trim() && !file)) return;
		sending = true;
		error = '';
		notice = '';
		const version = draftVersion;
		try {
			if (!pending) {
				const selected = file;
				const submission: Draft = {
					id: crypto.randomUUID(),
					text: text.trim()
				};
				if (selected) {
					const base64 = await new Promise<string>((accept, reject) => {
						const reader = new FileReader();
						reader.onerror = () => reject(new Error('Could not read this file. Choose it again.'));
						reader.onload = () => accept(String(reader.result).split(',')[1] ?? '');
						reader.readAsDataURL(selected);
					});
					if (stopped || version !== draftVersion) return;
					submission.attachment = { name: selected.name, base64 };
				}
				pending = submission;
			}
			const result = await apiRequest<{ message: IncidentMessage }>(
				endpoint,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(pending),
					signal: controller.signal
				},
				pending.attachment ? 120000 : 20000
			);
			if (stopped) return;
			if (!messages.some((message) => message.id === result.message.id))
				messages = [...messages, result.message].sort((a, b) => a.sequence - b.sequence);
			if (version === draftVersion) {
				text = '';
				file = null;
				if (input) input.value = '';
				pending = null;
			}
			await tick();
			if (!stopped && list) list.scrollTop = list.scrollHeight;
			notice = 'Message saved. This does not confirm a dispatcher has read it.';
		} catch (cause) {
			if (!stopped)
				error =
					cause instanceof Error
						? cause.message
						: 'Message not confirmed sent. Retry without changing it.';
		} finally {
			if (!stopped) sending = false;
		}
	}
	onMount(() => {
		controller = new AbortController();
		void refresh();
		const timer = setInterval(refresh, 2000);
		document.addEventListener('visibilitychange', refresh);
		return () => {
			stopped = true;
			controller.abort();
			clearInterval(timer);
			document.removeEventListener('visibilitychange', refresh);
		};
	});
</script>

<section class="incident-messages" id="incident-messages" aria-label="Incident messages">
	<h2>
		<MessageCircle size={26} aria-hidden="true" />{caller
			? "Can't speak? Message dispatch"
			: 'Caller messages'}
	</h2>
	<p class="message-help">
		{caller
			? 'Text or send a photo/video. Send only when safe.'
			: 'Caller-provided information. Verify details before relying on it.'}
	</p>
	{#if loading}<p role="status">Loading messages…</p>{/if}
	{#if loadError}<p class="message-error" role="alert">{loadError}</p>
		<button class="btn btn-outline" onclick={refresh}>Refresh messages</button>{/if}
	{#if error}<p class="message-error" role="alert">{error}</p>{/if}
	<ol bind:this={list} class="message-list" aria-label="Conversation">
		{#each messages as message (message.id)}
			<li class:from-caller={message.senderKind === 'caller'}>
				<strong
					>{message.senderKind === 'dispatcher' ? 'Dispatcher' : 'Caller'} · {message.senderName}</strong
				>
				{#if message.text}<p class="message-text">{message.text}</p>{/if}
				{#if message.mediaType}
					{@const media = resolve('/api/incidents/[id]/messages/[messageId]/media', {
						id: incidentId,
						messageId: message.id
					})}
					<details class="message-attachment">
						<summary
							>View {message.mediaType.startsWith('image/') ? 'photo' : 'video'} · {message.mediaName}</summary
						>
						{#if message.mediaType.startsWith('image/')}<img
								src={media}
								alt={`Photo sent by ${message.senderName}`}
								loading="lazy"
							/>
						{:else}
							<!-- svelte-ignore a11y_media_has_caption (Caller-uploaded recordings do not include generated captions; text messaging remains available.) -->
							<video
								src={media}
								controls
								playsinline
								preload="none"
								aria-label={`Video sent by ${message.senderName}`}
								>Your browser cannot play this video.</video
							>
						{/if}
					</details>
				{/if}
				<time datetime={message.createdAt}>{new Date(message.createdAt).toLocaleString()}</time>
			</li>
		{:else}{#if !loading}<li class="message-help">
					No messages yet. {caller
						? 'A saved message is not proof it has been read.'
						: 'The caller can send details here without speaking.'}
				</li>{/if}{/each}
	</ol>
	{#if closed}<p role="status">Incident resolved. Messages are read-only.</p>
	{:else}<form onsubmit={send}>
			<label
				>Message<textarea
					class="textarea w-full"
					maxlength="2000"
					rows="3"
					bind:value={text}
					oninput={changed}
					disabled={sending}
					placeholder={caller ? 'Tell dispatch what is happening…' : 'Reply to the caller…'}
				></textarea></label
			>
			<div class="media-picker">
				<label>
					<span class="media-title">
						<ImagePlus size={24} aria-hidden="true" />
						<Video size={24} aria-hidden="true" />
						Photo or video
					</span>
					<input
						bind:this={input}
						type="file"
						accept="image/jpeg,image/png,image/webp,video/mp4,video/webm"
						onchange={selectFile}
						disabled={sending}
					/>
				</label>
				<p class="media-instruction">Choose a file, then tap Send message.</p>
				<p class="message-help">
					Photo: 10 MB max. Video: 25 MB max. Private to this case; 100 MB total per case.
				</p>
			</div>
			<button class="btn btn-primary" disabled={sending || !canSend || (!text.trim() && !file)}
				>{sending ? (file ? 'Uploading...' : 'Sending...') : 'Send message'}</button
			>
		</form>{/if}
	{#if notice}<p class="message-help" role="status">{notice}</p>{/if}
</section>

<style>
	.incident-messages {
		width: 100%;
		min-width: 0;
		padding: 1.1rem;
		border: 2px solid var(--app-accent, #16a085);
		border-radius: 14px;
		box-shadow: 0 4px 20px rgb(0 0 0 / 8%);
		scroll-margin-top: 6rem;
		background: var(--app-surface);
		color: var(--app-text);
		text-align: left;
		margin-top: 1.5rem;
	}
	h2 {
		display: flex;
		align-items: center;
		gap: 0.65rem;
		font-size: 1.25rem;
		font-weight: 700;
	}
	.message-help,
	time {
		font-size: 0.8rem;
		color: var(--app-muted);
		line-height: 1.6;
	}
	.message-help {
		margin: 0.6rem 0;
	}
	.message-error {
		color: var(--app-danger);
		margin: 0.7rem 0;
	}
	.message-list {
		max-height: 360px;
		overflow: auto;
		display: grid;
		gap: 0.75rem;
		margin: 1rem 0;
		padding: 0;
		list-style: none;
	}
	.message-list li {
		min-width: 0;
		padding: 0.8rem;
		border: 1px solid var(--app-border);
		border-radius: 10px;
		overflow-wrap: anywhere;
	}
	.message-list li.from-caller {
		background: var(--app-surface-alt);
	}
	.message-text {
		white-space: pre-wrap;
		margin: 0.5rem 0;
	}
	time {
		display: block;
		margin-top: 0.5rem;
	}
	form {
		display: grid;
		gap: 0.8rem;
	}
	label {
		display: grid;
		gap: 0.4rem;
		font-size: 0.9rem;
	}
	input {
		max-width: 100%;
	}
	.media-picker {
		min-width: 0;
		padding: 1rem;
		border: 2px solid var(--app-accent);
		border-radius: 12px;
		background: var(--app-surface-alt);
	}
	.media-title {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 1rem;
		font-weight: 700;
	}
	.media-title :global(svg) {
		flex-shrink: 0;
		color: var(--app-accent);
	}
	.media-picker input {
		width: 100%;
		min-height: 48px;
		margin-top: 0.5rem;
		font: inherit;
		color: var(--app-text);
	}
	.media-picker input::file-selector-button {
		min-height: 48px;
		margin-right: 0.65rem;
		padding: 0.65rem 1rem;
		border: 0;
		border-radius: 8px;
		background: var(--app-accent);
		color: var(--app-accent-text);
		font: inherit;
		font-weight: 700;
		cursor: pointer;
	}
	.media-picker input:focus-visible {
		outline: 2px solid var(--app-accent);
		outline-offset: 4px;
		border-radius: 8px;
	}
	.media-picker input:disabled {
		opacity: 0.6;
	}
	.media-instruction {
		margin-top: 0.65rem;
		font-size: 0.9rem;
	}
	.message-attachment summary {
		cursor: pointer;
		padding: 0.6rem 0;
	}
	img,
	video {
		max-width: 100%;
		max-height: 300px;
		border-radius: 8px;
	}
</style>
