import { expect, test } from '@playwright/test';
import { installNativeBridge, type NativeTestState } from './native-fixture';
import {
	stageMunicipalIntake,
	database,
	headers,
	login,
	origin,
	privateMedical,
	provision,
	sos
} from './incident-fixture';

test('full SOS history reaches alerts older than fifty and stays private', async ({
	page,
	playwright
}) => {
	const caller = await provision();
	const other = await provision();
	const handler = await provision('dispatcher');
	const ids: string[] = [];
	const db = database();
	try {
		const insert = db.prepare(
			'INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,idempotency_key,created_at,status,ended_at,latitude,longitude,dispatcher_user_id,confirmed_at) VALUES (?,?,?,?,?,?,?,?,14,121,?,?)'
		);
		for (let index = 0; index < 55; index++) {
			const id = crypto.randomUUID();
			ids.push(id);
			const started = Date.now() - (index + 1) * 60000;
			insert.run(
				id,
				caller.profileId,
				caller.id,
				'Synthetic caller',
				crypto.randomUUID(),
				started,
				index === 54 ? 'Resolved' : 'Not assigned',
				index === 54 ? started + 1000 : null,
				index === 54 ? handler.id : null,
				index === 54 ? started : null
			);
			db.prepare(
				"INSERT INTO incident_lgu (incident_id,lgu_id,reason) VALUES (?,'provincial-intake','provincial_intake')"
			).run(id);
		}
		insert.run(
			crypto.randomUUID(),
			other.profileId,
			other.id,
			'Other synthetic caller',
			crypto.randomUUID(),
			Date.now(),
			'Not assigned',
			null,
			null,
			null
		);
	} finally {
		db.close();
	}
	const anonymous = await playwright.request.newContext({ baseURL: origin });
	try {
		expect((await anonymous.get('/api/incidents?page=1')).status()).toBe(401);
	} finally {
		await anonymous.dispose();
	}
	await login(page.request, caller);
	const recent = await (await page.request.get('/api/incidents')).json();
	expect(recent.incidents).toHaveLength(50);
	expect(recent.total).toBe(55);
	const allIds: string[] = [];
	for (let number = 1; number <= 3; number++) {
		const response = await page.request.get(`/api/incidents?page=${number}`);
		expect(response.headers()['cache-control']).toContain('no-store');
		const result = await response.json();
		expect(result).toMatchObject({ total: 55, page: number, pageSize: 20 });
		allIds.push(...result.incidents.map((entry: { id: string }) => entry.id));
	}
	expect(allIds).toEqual(ids);
	expect((await (await page.request.get('/api/incidents?page=999')).json()).page).toBe(3);
	for (const value of ['0', '-1', '1.5', 'wrong']) {
		expect((await page.request.get(`/api/incidents?page=${value}`)).status()).toBe(422);
	}
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/user/dashboard');
	const recentPanel = page.getByRole('region', { name: 'Your recent SOS alerts' });
	await expect(recentPanel.locator('article')).toHaveCount(5);
	await expect(recentPanel).toContainText('Received');
	await recentPanel.getByRole('link', { name: 'View full history' }).click();
	const history = page.getByRole('region', { name: 'SOS history', exact: true });
	await expect(history.locator('article')).toHaveCount(20);
	await expect(page.getByText('Page 1 of 3')).toBeVisible();
	await expect(page.getByRole('link', { name: 'Newer alerts' })).toHaveCount(0);
	await page.getByRole('link', { name: 'Older alerts' }).click();
	await expect(page.getByText('Page 2 of 3')).toBeVisible();
	await page.getByRole('link', { name: 'Older alerts' }).click();
	await expect(page.getByText('Page 3 of 3')).toBeVisible();
	await expect(history.locator('article')).toHaveCount(15);
	await expect(history.locator('article').last()).toContainText('Resolved');
	await expect(history.locator('article').last()).toContainText('Closed:');
	await expect(page.getByRole('link', { name: 'Older alerts' })).toHaveCount(0);
	for (const appearance of ['light', 'dark']) {
		await page.evaluate(
			(value) => document.documentElement.setAttribute('data-appearance', value),
			appearance
		);
		const badge = history.locator('.history-status').first();
		expect(
			await badge.evaluate(
				(node) => node.clientWidth >= node.scrollWidth && node.clientHeight >= node.scrollHeight
			)
		).toBe(true);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true
		);
		await page.locator('.history-screen').screenshot({
			path: test.info().outputPath(`sos-history-${appearance}.png`),
			animations: 'disabled'
		});
	}
	await page.reload();
	await expect(page.getByText('Page 3 of 3')).toBeVisible();
	await page.getByRole('link', { name: 'Newer alerts' }).click();
	await expect(page.getByText('Page 2 of 3')).toBeVisible();
	await login(page.request, other);
	const otherHistory = await (await page.request.get('/api/incidents?page=1')).json();
	expect(otherHistory.total).toBe(1);
	expect(allIds).not.toContain(otherHistory.incidents[0].id);
});

test('recent SOS history distinguishes failed loading from empty history and survives profile errors', async ({
	page
}) => {
	const caller = await provision();
	await login(page.request, caller);
	await page.route('**/api/incidents', (route) =>
		route.fulfill({
			status: 503,
			contentType: 'application/json',
			body: JSON.stringify({ message: 'History temporarily unavailable.' })
		})
	);
	await page.goto('/user/dashboard');
	const recentPanel = page.getByRole('region', { name: 'Your recent SOS alerts' });
	await expect(recentPanel.getByRole('alert')).toContainText('History temporarily unavailable.');
	await expect(recentPanel.getByText('No SOS alerts sent yet.')).toHaveCount(0);
	await page.unroute('**/api/incidents');
	await page.route('**/api/incidents/targets', (route) =>
		route.fulfill({
			status: 503,
			contentType: 'application/json',
			body: JSON.stringify({ message: 'Profiles temporarily unavailable.' })
		})
	);
	await recentPanel.getByRole('button', { name: 'Retry history' }).click();
	await expect(recentPanel.getByText('No SOS alerts sent yet.')).toBeVisible();
	await expect(recentPanel.getByRole('alert')).toHaveCount(0);
	await recentPanel.getByRole('link', { name: 'View full history' }).click();
	await expect(page.getByRole('region', { name: 'SOS history', exact: true })).toContainText(
		'No SOS alerts sent yet.'
	);
	await expect(page.getByRole('navigation', { name: 'SOS history pages' })).toHaveCount(0);
});

test('SOS profiles can be searched and account favorites stay first after reload', async ({
	page
}) => {
	const caller = await provision();
	const ana = await provision();
	const zoe = await provision();
	const db = database();
	try {
		for (const [person, firstName] of [
			[ana, 'Ana'],
			[zoe, 'Zoe']
		] as const) {
			db.prepare('UPDATE user_profile SET first_name=? WHERE id=?').run(
				firstName,
				person.profileId
			);
			db.prepare(
				"INSERT INTO trusted_connection (id,owner_profile_id,requester_profile_id,relationship,status,approved_at) VALUES (?,?,?,'Friend','approved',?)"
			).run(crypto.randomUUID(), person.profileId, caller.profileId, Date.now());
		}
	} finally {
		db.close();
	}
	await login(page.request, caller);
	let sentAlerts = 0;
	page.on('request', (outgoing) => {
		if (outgoing.method() === 'POST' && outgoing.url().endsWith('/api/incidents')) sentAlerts++;
	});
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/user/dashboard');
	const list = page.locator('.trusted-buttons');
	await expect(
		list.getByRole('button', { name: 'Start SOS for Ana Reyes', exact: true })
	).toBeVisible();
	await expect(list.locator('.trusted-person').first()).toContainText('Ana Reyes');
	const favoriteUrl = `**/api/incidents/targets/${zoe.profileId}/favorite`;
	await page.route(favoriteUrl, (route) =>
		route.fulfill({
			status: 503,
			contentType: 'application/json',
			body: JSON.stringify({ message: 'Favorite temporarily unavailable.' })
		})
	);
	await page.getByRole('button', { name: 'Add Zoe Reyes to favorites', exact: true }).click();
	await expect(page.getByRole('alert')).toBeVisible();
	await expect(list.locator('.trusted-person').first()).toContainText('Ana Reyes');
	await expect(
		page.getByRole('button', { name: 'Add Zoe Reyes to favorites', exact: true })
	).toHaveAttribute('aria-pressed', 'false');
	await page.unroute(favoriteUrl);
	await page.getByRole('button', { name: 'Add Zoe Reyes to favorites', exact: true }).click();
	await expect(
		page.getByRole('button', { name: 'Remove Zoe Reyes from favorites', exact: true })
	).toHaveAttribute('aria-pressed', 'true');
	await expect(list.locator('.trusted-person').first()).toContainText('Zoe Reyes');
	const search = page.getByRole('searchbox', { name: 'Search SOS profiles', exact: true });
	await search.fill(' aNa ');
	await expect(list.locator('.trusted-person')).toHaveCount(1);
	await expect(list).toContainText('Ana Reyes');
	await search.fill('nobody-matches');
	await expect(list).toContainText('No matching profiles.');
	await search.fill('');
	await page.reload();
	await expect(list.locator('.trusted-person').first()).toContainText('Zoe Reyes');
	await expect(
		page.getByRole('button', { name: 'Remove Zoe Reyes from favorites', exact: true })
	).toHaveAttribute('aria-pressed', 'true');
	for (const appearance of ['light', 'dark']) {
		await page.evaluate(
			(value) => document.documentElement.setAttribute('data-appearance', value),
			appearance
		);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true
		);
		await page.locator('.trusted-section').screenshot({
			path: test.info().outputPath(`sos-favorites-${appearance}.png`),
			animations: 'disabled'
		});
	}
	await page.getByRole('button', { name: 'Remove Zoe Reyes from favorites', exact: true }).click();
	await expect(list.locator('.trusted-person').first()).toContainText('Ana Reyes');
	await expect(page).toHaveURL('/user/dashboard');
	expect(sentAlerts).toBe(0);
});

test('SOS for someone else keeps caller, beneficiary and relationship visible after confirmation', async ({
	page,
	request
}) => {
	test.setTimeout(60000);
	const caller = await provision();
	const person = await provision();
	const db = database();
	try {
		// Identical names must not make an SOS for another account look like a self SOS.
		db.prepare(
			"INSERT INTO trusted_connection (id,owner_profile_id,requester_profile_id,relationship,status,approved_at) VALUES (?,?,?,'Sibling','approved',?)"
		).run(crypto.randomUUID(), person.profileId, caller.profileId, Date.now());
	} finally {
		db.close();
	}
	await login(request, caller);
	const created = await request.post('/api/incidents', { headers, data: sos(person.profileId) });
	expect(created.status()).toBe(201);
	const { id } = (await created.json()).incident;
	stageMunicipalIntake(id);
	await login(page.request, await provision('dispatcher'));
	await page.goto('/dispatch');
	const banner = page.getByLabel('SOS for someone else', { exact: true });
	const relationship = page
		.getByRole('row')
		.filter({ has: page.getByRole('rowheader', { name: 'Relationship', exact: true }) });
	await expect(banner).toBeVisible();
	await expect(banner).toContainText('Casey Reyes sent this SOS for Casey Reyes.');
	await expect(relationship).toContainText('Sibling');
	await page.getByRole('checkbox', { name: /I verbally confirmed/ }).check();
	await page.getByRole('button', { name: 'Accept and confirm incident', exact: true }).click();
	await expect(
		page.getByRole('button', { name: 'Accept and confirm incident', exact: true })
	).toHaveCount(0);
	await expect(banner).toBeVisible();
	await expect(relationship).toContainText('Sibling');
	await expect(page.getByRole('rowheader', { name: 'Caller name', exact: true })).toBeVisible();
	await expect(
		page.getByRole('rowheader', { name: 'Caller phone number', exact: true })
	).toBeVisible();
	const detail = await (await page.request.get(`/api/staff/incidents/${id}`)).json();
	expect(detail.incident).toMatchObject({ isForSomeoneElse: true, callerRelationship: 'Sibling' });
	await page.reload();
	await expect(banner).toBeVisible();
	await expect(relationship).toContainText('Sibling');
	const self = await request.post('/api/incidents', { headers, data: sos(caller.profileId) });
	expect(self.status()).toBe(201);
	expect((await self.json()).incident).toMatchObject({
		isForSomeoneElse: false,
		callerRelationship: ''
	});
});

test('another dispatcher sees no report while admin can read it without status controls', async ({
	page,
	request,
	playwright
}) => {
	test.setTimeout(90000);
	const caller = await provision();
	await login(request, caller);
	const response = await request.post('/api/incidents', { headers, data: sos(caller.profileId) });
	const { id, reference } = (await response.json()).incident;
	stageMunicipalIntake(id);
	const owner = await provision('dispatcher');
	const ownerContext = await playwright.request.newContext({ baseURL: origin });
	try {
		await login(ownerContext, owner);
		expect(
			(
				await ownerContext.post(`/api/staff/incidents/${id}/confirm`, {
					headers,
					data: { verballyConfirmed: true }
				})
			).status()
		).toBe(200);
		const other = await provision('dispatcher');
		await login(page.request, other);
		await page.goto('/dispatch/reports');
		await page.waitForLoadState('networkidle');
		await expect(
			page.getByRole('heading', { name: 'Incident reports', exact: true })
		).toBeVisible();
		await expect(page.getByText(id, { exact: false })).toHaveCount(0);
		await expect(page.getByText(reference, { exact: false })).toHaveCount(0);
		await expect(page.getByRole('button', { name: 'Mark on route', exact: true })).toHaveCount(0);
		expect((await page.request.get(`/api/staff/reports/${id}`)).status()).toBe(404);
		const admin = await provision('admin');
		await login(page.request, admin);
		await page.goto('/admin/reports');
		await page.waitForLoadState('networkidle');
		await expect(page.getByRole('button').filter({ hasText: reference })).toBeVisible();
		await page.getByRole('button').filter({ hasText: reference }).click();
		await expect(page.getByText(id, { exact: false })).toHaveCount(0);
		await expect(page.getByText('Casey Reyes', { exact: true }).first()).toBeVisible();
		await expect(page.getByRole('button', { name: 'Mark on route', exact: true })).toHaveCount(0);
		await expect(page.getByRole('button', { name: 'Mark resolved', exact: true })).toHaveCount(0);
	} finally {
		await ownerContext.dispose();
	}
});

test('cancel sends nothing; a real SOS reaches dispatcher confirmation and resolution', async ({
	page,
	browser
}) => {
	test.setTimeout(120000);
	const caller = await provision();
	const handler = await provision('dispatcher');
	await login(page.request, caller);
	await page.context().grantPermissions(['geolocation']);
	await page.context().setGeolocation({ latitude: 14.5995, longitude: 120.9842 });
	await page.setViewportSize({ width: 390, height: 844 });
	const staffContext = await browser.newContext({ baseURL: origin });
	const staff = await staffContext.newPage();
	try {
		await login(staffContext.request, handler);
		await staff.goto('/dispatch');
		await expect(
			staff.getByRole('heading', { name: 'SOS alerts', exact: true }).first()
		).toBeVisible();
		await page.goto('/user/dashboard');
		const start = page.getByRole('button', { name: 'Start SOS for Casey Reyes', exact: true });
		await expect(start).toBeEnabled();
		await start.click();
		await expect(page.getByRole('timer')).toBeVisible();
		await page.getByRole('button', { name: 'Cancel SOS', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'SOS cancelled', exact: true })).toBeVisible();
		await expect(page).toHaveURL(/\/user\/sos\?/);
		// Wait beyond the original deadline to prove cancellation stops submission.
		await page.waitForTimeout(5500);
		const db = database();
		try {
			expect(
				db.prepare('SELECT count(*) AS n FROM incident WHERE caller_user_id=?').get(caller.id)
			).toMatchObject({ n: 0 });
		} finally {
			db.close();
		}
		await page.getByRole('link', { name: 'Back to dashboard', exact: true }).click();
		await expect(start).toBeEnabled();
		await start.click();
		await expect(page).toHaveURL(/\/user\/call\?incident=/, {
			timeout: 15000
		});
		await expect(page.getByRole('heading', { name: 'SOS sent', exact: true })).toBeVisible();
		await expect(
			page.getByRole('link', { name: 'Open phone dialer', exact: true })
		).toHaveAttribute('href', 'intent:911#Intent;scheme=tel;action=android.intent.action.DIAL;end');
		const own = await (await page.request.get('/api/incidents')).json();
		expect(own.incidents).toHaveLength(1);
		const { id, reference } = own.incidents[0];
		stageMunicipalIntake(id);
		await expect(page).toHaveURL(`/user/call?incident=${id}`);
		expect(reference).toMatch(/^HL-\d{7,}$/);
		await expect(page.getByText(reference, { exact: false }).first()).toBeVisible();
		await expect(page.getByText(id, { exact: false })).toHaveCount(0);
		// The open staff queue must receive the new row without manual reload.
		const alert = staff.getByRole('button').filter({ hasText: reference });
		await expect(alert).toBeVisible({ timeout: 12000 });
		await staff.getByRole('textbox', { name: 'Search incidents', exact: true }).fill(reference);
		const searched = staff.waitForResponse(
			(response) =>
				response.url().includes('/api/staff/incidents?') &&
				new URL(response.url()).searchParams.get('search') === reference
		);
		await staff.getByRole('button', { name: 'Search alerts', exact: true }).click();
		expect((await searched).ok()).toBe(true);
		await expect(alert).toBeVisible();
		await alert.click();
		const confirm = staff.getByRole('button', { name: 'Accept and confirm incident', exact: true });
		await expect(confirm).toBeDisabled();
		await expect(staff.getByText(privateMedical, { exact: true })).toHaveCount(0);
		await staff.getByRole('checkbox', { name: /I verbally confirmed/ }).check();
		const checkboxBounds = await staff
			.getByRole('checkbox', { name: /I verbally confirmed/ })
			.boundingBox();
		const confirmBounds = await confirm.boundingBox();
		expect(confirmBounds!.y).toBeGreaterThan(checkboxBounds!.y);
		await confirm.click();
		await staff.getByRole('button', { name: 'Medical information', exact: true }).click();
		await expect(staff.getByText(privateMedical, { exact: true })).toBeVisible();
		await staff.getByRole('button', { name: 'Additional information', exact: true }).click();
		await staff
			.getByRole('textbox', { name: 'Additional information', exact: true })
			.fill('Caller reports chest pain.');
		await expect(staff.getByText('Notes saved', { exact: true })).toBeVisible();
		await staff.goto('/dispatch/reports');
		await expect(
			staff.getByRole('heading', { name: 'Incident reports', exact: true })
		).toBeVisible();
		await staff.getByRole('button').filter({ hasText: reference }).click();
		await expect(staff.getByText('Caller reports chest pain.', { exact: true })).toBeVisible();
		staff.once('dialog', (dialog) => dialog.dismiss());
		await expect(staff.getByRole('button', { name: 'Mark resolved', exact: true })).toHaveCount(0);
		await staff.getByRole('button', { name: 'Mark on route', exact: true }).click();
		expect(
			(await (await staff.request.get(`/api/staff/incidents/${id}`)).json()).incident.status
		).toBe('In progress');
		staff.once('dialog', (dialog) => dialog.accept());
		await staff.getByRole('button', { name: 'Mark on route', exact: true }).click();
		await expect(staff.getByRole('button', { name: 'Mark resolved', exact: true })).toBeEnabled();
		staff.once('dialog', (dialog) => dialog.dismiss());
		await staff.getByRole('button', { name: 'Mark resolved', exact: true }).click();
		expect(
			(await (await staff.request.get(`/api/staff/incidents/${id}`)).json()).incident.status
		).toBe('On route');
		staff.once('dialog', (dialog) => dialog.accept());
		await staff.getByRole('button', { name: 'Mark resolved', exact: true }).click();
		await expect(staff.getByText('Incident marked resolved.', { exact: true })).toBeVisible();
		await expect(staff.locator('.report-document')).toHaveCount(0);
		await staff.reload();
		await expect(staff.locator('.report-document')).toHaveCount(0);
		await staff.getByRole('button').filter({ hasText: reference }).click();
		await expect(staff.getByText('Caller reports chest pain.', { exact: true })).toBeVisible();
		await expect(staff.getByRole('button', { name: 'Mark on route', exact: true })).toBeDisabled();
		await expect(staff.getByRole('button', { name: 'Mark resolved', exact: true })).toHaveCount(0);
		await staff
			.getByRole('textbox', { name: 'Addendum', exact: false })
			.fill('Caller confirmed safe after follow-up.');
		let lostAddendumResponse = false;
		await staff.route(`**/api/staff/reports/${id}/addenda`, async (route) => {
			if (!lostAddendumResponse) {
				lostAddendumResponse = true;
				const saved = await route.fetch();
				expect(saved.ok()).toBe(true);
				await route.abort('failed');
			} else await route.continue();
		});
		await staff.getByRole('button', { name: 'Save addendum', exact: true }).click();
		await expect(staff.getByRole('alert')).toBeVisible();
		await expect(staff.getByRole('textbox', { name: 'Addendum', exact: false })).toHaveValue(
			'Caller confirmed safe after follow-up.'
		);
		await staff.getByRole('button', { name: 'Save addendum', exact: true }).click();
		await expect(
			staff.getByText('Addendum saved. Original notes kept.', { exact: true })
		).toBeVisible();
		await expect(
			staff.getByText('Caller confirmed safe after follow-up.', { exact: true })
		).toHaveCount(1);
		await expect(staff.getByText('Caller reports chest pain.', { exact: true })).toBeVisible();
		const report = await (await staff.request.get(`/api/staff/reports/${id}`)).json();
		expect(report.addenda).toHaveLength(1);
		expect(report.notes).toBe('Caller reports chest pain.');
		await page.goto('/user/dashboard');
		await expect(page.getByText('Resolved', { exact: true })).toBeVisible();
		await page.reload();
		await expect(page.getByText(reference, { exact: false })).toBeVisible();
		await expect(page.getByText(id, { exact: false })).toHaveCount(0);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true
		);
	} finally {
		await staffContext.close();
	}
});

test('dispatcher autosave preserves newer typing, rejects stale edits and flushes before navigation', async ({
	page,
	request
}) => {
	test.setTimeout(60000);
	const caller = await provision();
	await login(request, caller);
	const created = await request.post('/api/incidents', { headers, data: sos(caller.profileId) });
	const { id, reference } = (await created.json()).incident;
	stageMunicipalIntake(id);
	await login(page.request, await provision('dispatcher'));
	expect(
		(
			await page.request.post(`/api/staff/incidents/${id}/confirm`, {
				headers,
				data: { verballyConfirmed: true }
			})
		).ok()
	).toBe(true);
	await page.goto('/dispatch');
	await page.getByRole('button').filter({ hasText: reference }).click();
	await page.getByRole('button', { name: 'Additional information', exact: true }).click();
	const notes = page.getByRole('textbox', { name: 'Additional information', exact: true });
	let releaseSave!: () => void;
	const saveGate = new Promise<void>((resolve) => {
		releaseSave = resolve;
	});
	let delayed = false;
	await page.route(`**/api/staff/incidents/${id}/notes`, async (route) => {
		if (!delayed) {
			delayed = true;
			const response = await route.fetch();
			await saveGate;
			await route.fulfill({ response });
		} else await route.continue();
	});
	await notes.fill('First note.');
	await expect(page.getByText('Saving notes...', { exact: true })).toBeVisible();
	await notes.fill('Newer note typed while saving.');
	await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
	await expect(notes).toHaveValue('Newer note typed while saving.');
	await expect(page.getByRole('button', { name: 'Mark on route', exact: true })).toBeDisabled();
	releaseSave();
	await expect(page.getByText('Notes saved', { exact: true })).toBeVisible();
	await expect(notes).toHaveValue('Newer note typed while saving.');
	expect((await (await page.request.get(`/api/staff/incidents/${id}`)).json()).notes).toBe(
		'Newer note typed while saving.'
	);
	await notes.fill('Unsaved local draft.');
	expect(
		(
			await page.request.post(`/api/staff/incidents/${id}/notes`, {
				headers,
				data: { notes: 'Other tab saved this.' }
			})
		).ok()
	).toBe(true);
	await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
	await expect(notes).toHaveValue('Unsaved local draft.');
	await expect(
		page.getByRole('alert').filter({ hasText: 'Notes changed elsewhere' })
	).toBeVisible();
	await expect(notes).toHaveValue('Unsaved local draft.');
	await expect(page.getByRole('button', { name: 'Mark on route', exact: true })).toBeDisabled();
	page.once('dialog', (dialog) => dialog.accept());
	await page.getByRole('button', { name: 'Reload saved notes', exact: true }).click();
	await expect(notes).toHaveValue('Other tab saved this.');
	await notes.fill('Final note before navigating.');
	await page.getByRole('link', { name: 'Incident reports', exact: true }).click();
	await expect(page).toHaveURL('/dispatch/reports');
	await page.locator('.report-choice').first().click();
	await expect(page.getByText('Final note before navigating.', { exact: true })).toBeVisible();
});

test('lost SOS response can retry after reload without a duplicate incident', async ({ page }) => {
	test.setTimeout(90000);
	const caller = await provision();
	await login(page.request, caller);
	await page.context().grantPermissions(['geolocation']);
	await page.context().setGeolocation({ latitude: 14.5995, longitude: 120.9842 });
	let intercepted = false;
	await page.route('**/api/incidents', async (route) => {
		if (route.request().method() === 'POST' && !intercepted) {
			intercepted = true;
			const accepted = await route.fetch();
			expect(accepted.status()).toBe(201);
			await route.abort('failed');
		} else await route.continue();
	});
	await page.goto(`/user/sos?profile=${caller.profileId}`);
	await expect(
		page.getByRole('button', { name: 'Retry saved SOS request', exact: true })
	).toBeVisible({ timeout: 15000 });
	await page.reload();
	await page.getByRole('button', { name: 'Retry saved SOS request', exact: true }).click();
	await expect(page).toHaveURL(/\/user\/call\?incident=/);
	await expect(page.getByRole('heading', { name: 'SOS sent', exact: true })).toBeVisible();
	await expect(page.getByRole('link', { name: 'Open phone dialer', exact: true })).toHaveAttribute(
		'href',
		'intent:911#Intent;scheme=tel;action=android.intent.action.DIAL;end'
	);
	const db = database();
	try {
		expect(
			db.prepare('SELECT count(*) AS n FROM incident WHERE caller_user_id=?').get(caller.id)
		).toMatchObject({ n: 1 });
		expect(
			db
				.prepare(
					"SELECT count(*) AS n FROM incident_event WHERE actor_user_id=? AND type='created'"
				)
				.get(caller.id)
		).toMatchObject({ n: 1 });
	} finally {
		db.close();
	}
});

test('phone help without a confirmed incident never claims SOS was sent', async ({ page }) => {
	await login(page.request, await provision());
	await page.goto('/user/call');
	await expect(
		page.getByRole('heading', { name: 'Call through your phone', exact: true })
	).toBeVisible();
	await expect(page.getByRole('heading', { name: 'SOS sent', exact: true })).toHaveCount(0);
	await expect(page.getByRole('link', { name: 'Open phone dialer', exact: true })).toHaveAttribute(
		'href',
		'intent:911#Intent;scheme=tel;action=android.intent.action.DIAL;end'
	);
	await expect(page.getByText(/Incident reference:/)).toHaveCount(0);
});

test('denied location never starts a countdown or submits SOS', async ({ page }) => {
	const caller = await provision();
	await login(page.request, caller);
	await page.context().clearPermissions();
	await page.goto(`/user/sos?profile=${caller.profileId}`);
	await expect(page.getByRole('heading', { name: 'SOS needs attention', exact: true })).toBeVisible(
		{ timeout: 20000 }
	);
	await expect(page.getByRole('button', { name: 'Retry location', exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Send SOS now', exact: true })).toHaveCount(0);
	const db = database();
	try {
		expect(
			db.prepare('SELECT count(*) AS n FROM incident WHERE caller_user_id=?').get(caller.id)
		).toMatchObject({ n: 0 });
	} finally {
		db.close();
	}
});

test('true emergency option sends before countdown expires and repeated taps create one SOS', async ({
	page
}) => {
	const caller = await provision();
	await login(page.request, caller);
	await page.context().grantPermissions(['geolocation']);
	await page.context().setGeolocation({ latitude: 14.5995, longitude: 120.9842, accuracy: 10 });
	await page.addInitScript(() => {
		localStorage.setItem('handlink:initial-device-permissions:v1', 'attempted');
		// Hold the countdown at five seconds: only the explicit bypass can submit this alert.
		const fixed = Date.now();
		Date.now = () => fixed;
	});
	let sends = 0;
	await page.route('**/api/incidents', async (route) => {
		if (route.request().method() === 'POST') sends++;
		await route.continue();
	});
	await page.goto(`/user/sos?profile=${caller.profileId}`);
	await expect(page.getByRole('timer')).toHaveAttribute('aria-label', '5 seconds remaining');
	await expect(page.getByRole('button', { name: 'Cancel SOS', exact: true })).toBeVisible();
	expect(sends).toBe(0);
	await page.getByRole('button', { name: 'Send SOS now', exact: true }).evaluate((element) => {
		(element as HTMLButtonElement).click();
		(element as HTMLButtonElement).click();
	});
	await expect(page).toHaveURL(/\/user\/call\?incident=/);
	expect(sends).toBe(1);
	expect((await (await page.request.get('/api/incidents')).json()).incidents).toHaveLength(1);
});

test('Android opens the 911 dialer only after saved SOS; cancellation and refresh never launch it', async ({
	page
}) => {
	test.setTimeout(60000);
	const caller = await provision();
	await login(page.request, caller);
	await installNativeBridge(page);
	const attempts = () =>
		page.evaluate(
			() =>
				(globalThis as unknown as { __handlinkNativeTest: NativeTestState }).__handlinkNativeTest
					.dialerAttempts
		);
	await page.goto(`/user/sos?profile=${caller.profileId}`);
	await page.getByRole('button', { name: 'Cancel SOS', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'SOS cancelled', exact: true })).toBeVisible();
	expect(await attempts()).toBe(0);
	await page.getByRole('link', { name: 'Back to dashboard', exact: true }).click();
	await page.getByRole('button', { name: 'Start SOS for Casey Reyes', exact: true }).click();
	await expect(page).toHaveURL(/\/user\/call\?incident=/, { timeout: 15000 });
	await expect.poll(attempts).toBe(1);
	const own = (await (await page.request.get('/api/incidents')).json()).incidents;
	expect(own).toHaveLength(1);
	await expect(
		page.getByText(`For ${own[0].personName} · ${own[0].reference}`, { exact: true })
	).toBeVisible();
	await page.reload();
	await expect(page.getByRole('button', { name: 'Open phone dialer', exact: true })).toBeVisible();
	expect(await attempts()).toBe(0);
	await page.getByRole('button', { name: 'Open phone dialer', exact: true }).click();
	await expect.poll(attempts).toBe(1);
});

test('web never opens phone links automatically and offers only an explicit Android dial action', async ({
	page
}) => {
	await page.context().grantPermissions(['geolocation']);
	await page.context().setGeolocation({ latitude: 14.5995, longitude: 120.9842, accuracy: 10 });
	const caller = await provision();
	await login(page.request, caller);
	await page.addInitScript(() => {
		const state = globalThis as unknown as { __dialerRequests: string[] };
		state.__dialerRequests = [];
		const originalClick = HTMLAnchorElement.prototype.click;
		HTMLAnchorElement.prototype.click = function () {
			// Intercept external phone links: tests must never launch a real emergency call.
			if (this.protocol === 'tel:' || this.protocol === 'intent:') {
				state.__dialerRequests.push(this.href);
				return;
			}
			originalClick.call(this);
		};
	});
	const attempts = () =>
		page.evaluate(() => (globalThis as unknown as { __dialerRequests: string[] }).__dialerRequests);
	await page.goto(`/user/sos?profile=${caller.profileId}`);
	await page.getByRole('button', { name: 'Cancel SOS', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'SOS cancelled', exact: true })).toBeVisible();
	expect(await attempts()).toEqual([]);
	await page.getByRole('link', { name: 'Back to dashboard', exact: true }).click();
	await page.getByRole('button', { name: 'Start SOS for Casey Reyes', exact: true }).click();
	await expect(page).toHaveURL(/\/user\/call\?incident=/, { timeout: 15000 });
	expect(await attempts()).toEqual([]);
	await expect(page.getByRole('main').getByRole('status')).toHaveCount(0);
	await expect(page.getByRole('link', { name: 'Open phone dialer', exact: true })).toHaveAttribute(
		'href',
		'intent:911#Intent;scheme=tel;action=android.intent.action.DIAL;end'
	);
	expect((await (await page.request.get('/api/incidents')).json()).incidents).toHaveLength(1);
	await page.reload();
	await expect(page.getByRole('heading', { name: 'SOS sent', exact: true })).toBeVisible();
	expect(await attempts()).toEqual([]);
});

test('native dialer failure keeps SOS saved and allows a manual retry', async ({ page }) => {
	test.setTimeout(45000);
	const caller = await provision();
	await login(page.request, caller);
	await installNativeBridge(page);
	await page.goto(`/user/sos?profile=${caller.profileId}`);
	await expect(page.getByRole('timer')).toBeVisible();
	await page.evaluate(() => {
		(
			globalThis as unknown as { __handlinkNativeTest: NativeTestState }
		).__handlinkNativeTest.denyDialer = true;
	});
	await expect(page.getByRole('heading', { name: 'SOS sent', exact: true })).toBeVisible({
		timeout: 15000
	});
	await expect(page.getByRole('alert')).toContainText('Your SOS remains saved.');
	expect((await (await page.request.get('/api/incidents')).json()).incidents).toHaveLength(1);
	await page.evaluate(() => {
		(
			globalThis as unknown as { __handlinkNativeTest: NativeTestState }
		).__handlinkNativeTest.denyDialer = false;
	});
	await page.getByRole('button', { name: 'Open phone dialer', exact: true }).click();
	await expect(page.getByRole('status')).toContainText('Phone dialer opened with 911 filled in.');
	await expect(page.getByRole('alert')).toHaveCount(0);
});

test('call handoff loader validates IDs and hides another caller incident', async ({ page }) => {
	const caller = await provision();
	await login(page.request, caller);
	const created = await page.request.post('/api/incidents', {
		headers,
		data: sos(caller.profileId)
	});
	expect(created.status()).toBe(201);
	const { id } = (await created.json()).incident;
	stageMunicipalIntake(id);
	expect((await page.goto(`/user/call?incident=${id}`))?.status()).toBe(200);
	expect((await page.goto('/user/call?incident=bad-id'))?.status()).toBe(400);
	await login(page.request, await provision());
	expect((await page.goto(`/user/call?incident=${id}`))?.status()).toBe(404);
	await expect(page.getByRole('heading', { name: 'SOS sent', exact: true })).toHaveCount(0);
});
