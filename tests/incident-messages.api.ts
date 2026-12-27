import { expect, test } from '@playwright/test';
import {
	database,
	headers,
	login,
	origin,
	provision,
	sos,
	stageMunicipalIntake
} from './incident-fixture';

const png = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRz0AAAAASUVORK5CYII=',
	'base64'
);

test('larger photos and videos respect the expanded per-case quota', async ({ request }) => {
	test.setTimeout(120000);
	const caller = await provision();
	await login(request, caller);
	const created = await request.post('/api/incidents', { headers, data: sos(caller.profileId) });
	expect(created.status()).toBe(201);
	const { id } = (await created.json()).incident;
	const endpoint = `/api/incidents/${id}/messages`;
	for (const [name, size, signature] of [
		['large.png', 6 * 1024 * 1024, png.subarray(0, 8)],
		['large.mp4', 25 * 1024 * 1024, Buffer.from([0, 0, 0, 24, ...Buffer.from('ftypisom')])]
	] as const) {
		const bytes = Buffer.alloc(size);
		signature.copy(bytes);
		const response = await request.post(endpoint, {
			headers,
			data: { id: crypto.randomUUID(), attachment: { name, base64: bytes.toString('base64') } }
		});
		expect(response.status(), await response.text()).toBe(200);
		expect((await response.json()).message.mediaBytes).toBe(size);
	}
	// Fill only the isolated fixture database to one photo below the case quota.
	const client = database();
	try {
		const { bytes } = client
			.prepare('SELECT sum(media_bytes) bytes FROM incident_message WHERE incident_id=?')
			.get(id) as { bytes: number };
		let remaining = 100 * 1024 * 1024 - bytes - png.length;
		const insert = client.prepare(
			"INSERT INTO incident_message (id,incident_id,sender_user_id,sender_kind,sender_name,media,media_type,media_name,media_bytes) VALUES (?,?,?,'caller','Synthetic caller',zeroblob(?),'video/mp4','quota.mp4',?)"
		);
		while (remaining > 0) {
			const size = Math.min(remaining, 25 * 1024 * 1024);
			insert.run(crypto.randomUUID(), id, caller.id, size, size);
			remaining -= size;
		}
	} finally {
		client.close();
	}
	const last = await request.post(endpoint, {
		headers,
		data: {
			id: crypto.randomUUID(),
			attachment: { name: 'last.png', base64: png.toString('base64') }
		}
	});
	expect(last.status()).toBe(200);
	const overQuota = await request.post(endpoint, {
		headers,
		data: {
			id: crypto.randomUUID(),
			attachment: { name: 'extra.png', base64: png.toString('base64') }
		}
	});
	expect(overQuota.status()).toBe(413);
	expect((await overQuota.json()).message).toContain('storage limit');
	expect(
		(
			await request.post(endpoint, {
				headers,
				data: { id: crypto.randomUUID(), text: 'Text still works.' }
			})
		).status()
	).toBe(200);
});

test('incident messages and private media enforce caller, dispatcher assignment, limits and resolution', async ({
	request,
	playwright
}) => {
	test.setTimeout(120000);
	const caller = await provision(),
		dispatcher = await provision('dispatcher'),
		another = await provision('dispatcher');
	await login(request, caller);
	const created = await request.post('/api/incidents', { headers, data: sos(caller.profileId) });
	expect(created.status()).toBe(201);
	const { id } = (await created.json()).incident;
	stageMunicipalIntake(id);
	const endpoint = `/api/incidents/${id}/messages`;
	const staff = await playwright.request.newContext({ baseURL: origin });
	const other = await playwright.request.newContext({ baseURL: origin });
	try {
		expect((await other.get(endpoint)).status()).toBe(401);
		await login(other, await provision());
		expect((await other.get(endpoint)).status()).toBe(404);
		await login(staff, dispatcher);
		await login(other, another);
		expect(
			(await request.post(endpoint, { data: { id: crypto.randomUUID(), text: 'Hello' } })).status()
		).toBe(403);
		expect(
			(
				await request.post(endpoint, {
					headers,
					data: { id: crypto.randomUUID(), text: 'Hello', senderKind: 'dispatcher' }
				})
			).status()
		).toBe(422);
		const input = { id: crypto.randomUUID(), text: 'I cannot speak. I need help.' };
		expect((await request.post(endpoint, { headers, data: input })).status()).toBe(200);
		expect((await request.post(endpoint, { headers, data: input })).status()).toBe(200);
		expect(
			(
				await request.post(endpoint, { headers, data: { ...input, text: 'Changed retry' } })
			).status()
		).toBe(409);
		const reply = await staff.post(endpoint, {
			headers,
			data: {
				id: crypto.randomUUID(),
				text: 'We can read your message. Please confirm where you are.'
			}
		});
		expect(reply.status()).toBe(200);
		expect((await reply.json()).message.senderKind).toBe('dispatcher');
		const photo = {
			id: crypto.randomUUID(),
			text: '',
			attachment: { name: 'scene.png', base64: png.toString('base64') }
		};
		const uploaded = await request.post(endpoint, { headers, data: photo });
		expect(uploaded.status()).toBe(200);
		const image = (await uploaded.json()).message;
		expect(image).toMatchObject({ mediaType: 'image/png', mediaBytes: png.length });
		expect(
			JSON.stringify(await (await request.post(endpoint, { headers, data: photo })).json())
		).not.toMatch(/"media":|"senderUserId":|"data":\[/);
		const media = `${endpoint}/${image.id}/media`;
		const download = await staff.get(media);
		expect(download.headers()['cache-control']).toContain('no-store');
		expect(download.headers()['content-type']).toBe('image/png');
		expect(await download.body()).toEqual(png);
		const range = await staff.get(media, { headers: { Range: 'bytes=0-7' } });
		expect(range.status()).toBe(206);
		expect(await range.body()).toEqual(png.subarray(0, 8));
		expect((await staff.get(media, { headers: { Range: 'bytes=999999-' } })).status()).toBe(416);
		expect(
			(
				await request.post(endpoint, {
					headers,
					data: {
						id: crypto.randomUUID(),
						text: '',
						attachment: {
							name: 'fake.png',
							base64: Buffer.from('<script>unsafe</script>').toString('base64')
						}
					}
				})
			).status()
		).toBe(422);
		const oversized = Buffer.alloc(10 * 1024 * 1024 + 1);
		png.subarray(0, 8).copy(oversized);
		expect(
			(
				await request.post(endpoint, {
					headers,
					data: {
						id: crypto.randomUUID(),
						text: '',
						attachment: { name: 'large.png', base64: oversized.toString('base64') }
					}
				})
			).status()
		).toBe(413);
		const clip = Buffer.concat([
			Buffer.from([0, 0, 0, 24]),
			Buffer.from('ftypisom'),
			Buffer.alloc(12)
		]);
		const video = await request.post(endpoint, {
			headers,
			data: {
				id: crypto.randomUUID(),
				text: 'Recorded clip',
				attachment: { name: 'scene.mp4', base64: clip.toString('base64') }
			}
		});
		expect(video.status()).toBe(200);
		expect((await video.json()).message.mediaType).toBe('video/mp4');
		const messages = await (await staff.get(endpoint)).json();
		expect(messages.messages).toHaveLength(4);
		expect(
			(await (await staff.get(`${endpoint}?after=${messages.messages[0].sequence}`)).json())
				.messages
		).toHaveLength(3);
		expect((await staff.get(`${endpoint}?after=-1`)).status()).toBe(422);
		expect(JSON.stringify(messages)).not.toMatch(/"media":|PRIVATE-INCIDENT/);
		const list = await (await staff.get('/api/staff/incidents?status=All')).json();
		expect(list.incidents.find((row: { id: string }) => row.id === id).callerMessageCount).toBe(3);
		expect(
			(
				await staff.post(`/api/staff/incidents/${id}/confirm`, {
					headers,
					data: { verballyConfirmed: true }
				})
			).status()
		).toBe(200);
		expect((await other.get(endpoint)).status()).toBe(404);
		expect((await other.get(media)).status()).toBe(404);
		await login(other, await provision('admin'));
		expect((await other.get(endpoint)).status()).toBe(404);
		for (const status of ['On route', 'Resolved'])
			expect(
				(await staff.patch(`/api/staff/incidents/${id}`, { headers, data: { status } })).status()
			).toBe(200);
		expect(
			(
				await request.post(endpoint, {
					headers,
					data: { id: crypto.randomUUID(), text: 'Late message' }
				})
			).status()
		).toBe(409);
		expect((await (await request.get(endpoint)).json()).closed).toBe(true);
		expect((await request.get(media)).status()).toBe(200);
	} finally {
		await staff.dispose();
		await other.dispose();
	}
});

test('caller and dispatcher exchange messages and photos without starting a call', async ({
	page,
	browser
}) => {
	test.setTimeout(90000);
	const caller = await provision(),
		dispatcher = await provision('dispatcher');
	await login(page.request, caller);
	const response = await page.request.post('/api/incidents', {
		headers,
		data: sos(caller.profileId)
	});
	const { id, reference } = (await response.json()).incident;
	stageMunicipalIntake(id);
	const context = await browser.newContext({ baseURL: origin });
	try {
		await login(context.request, dispatcher);
		const staff = await context.newPage();
		await staff.goto('/dispatch');
		await staff.getByRole('button').filter({ hasText: reference }).click();
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto(`/user/call?incident=${id}`);
		await expect(
			page.getByText("Tap Call—or message dispatch below if you can't speak.")
		).toBeVisible();
		const chat = page.getByRole('region', { name: 'Incident messages' });
		const shortcut = page.getByRole('button', { name: 'Message dispatch', exact: true });
		await expect(shortcut).toBeInViewport();
		expect(
			await shortcut.evaluate((button) => {
				const bounds = button.getBoundingClientRect();
				return button.contains(
					document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
				);
			})
		).toBe(true);
		await shortcut.click();
		await expect(chat.getByLabel('Message', { exact: true })).toBeFocused();
		const desk = staff.getByRole('region', { name: 'Incident messages' });
		await expect(chat.getByRole('button', { name: 'Send message' })).toBeDisabled();
		await chat
			.getByLabel('Message', { exact: true })
			.fill('I cannot speak. There is smoke in the hallway.');
		await expect(chat.getByRole('button', { name: 'Send message' })).toBeEnabled();
		await chat.getByRole('button', { name: 'Send message' }).click();
		await expect(
			desk.getByText('I cannot speak. There is smoke in the hallway.', { exact: true })
		).toBeVisible({ timeout: 10000 });
		await desk
			.getByLabel('Message', { exact: true })
			.fill('Message received. Stay safe; confirm your location if possible.');
		await desk.getByRole('button', { name: 'Send message' }).click();
		await expect(
			chat.getByText('Message received. Stay safe; confirm your location if possible.', {
				exact: true
			})
		).toBeVisible({ timeout: 10000 });
		await chat
			.getByLabel('Photo or video', { exact: true })
			.setInputFiles({ name: 'scene.png', mimeType: 'image/png', buffer: png });
		await chat.getByRole('button', { name: 'Send message' }).click();
		await expect(desk.getByText('View photo · scene.png', { exact: true })).toBeVisible({
			timeout: 10000
		});
		await desk.getByText('View photo · scene.png', { exact: true }).click();
		await expect(desk.getByRole('img')).toBeVisible();
		for (const theme of ['light', 'dark']) {
			await page.evaluate(
				(value) => document.documentElement.setAttribute('data-appearance', value),
				theme
			);
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
				true
			);
			await page.evaluate(() => window.scrollTo(0, 0));
			await page.screenshot({
				path: test.info().outputPath(`incident-messages-${theme}.png`),
				fullPage: true,
				animations: 'disabled'
			});
		}
		let lost = false;
		await page.route(`**/api/incidents/${id}/messages`, async (route) => {
			if (route.request().method() === 'POST' && !lost) {
				lost = true;
				const saved = await route.fetch();
				expect(saved.ok()).toBe(true);
				await route.abort('failed');
			} else await route.continue();
		});
		await chat.getByLabel('Message', { exact: true }).fill('I am waiting by the window.');
		await chat.getByRole('button', { name: 'Send message' }).click();
		await expect(chat.getByRole('alert')).toBeVisible();
		await expect(chat.getByLabel('Message', { exact: true })).toHaveValue(
			'I am waiting by the window.'
		);
		await chat.getByRole('button', { name: 'Send message' }).click();
		await expect(chat.getByLabel('Message', { exact: true })).toHaveValue('');
		const result = await (await page.request.get(`/api/incidents/${id}/messages`)).json();
		expect(
			result.messages.filter(
				(message: { text: string }) => message.text === 'I am waiting by the window.'
			)
		).toHaveLength(1);
		await expect(page).toHaveURL(`/user/call?incident=${id}`);
		await expect(staff.getByRole('button').filter({ hasText: reference })).toContainText(
			'caller message'
		);
	} finally {
		await context.close();
	}
});
