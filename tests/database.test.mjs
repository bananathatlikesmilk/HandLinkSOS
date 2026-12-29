import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { eq } from 'drizzle-orm';
import { expireLocationSessions } from '../src/lib/server/location-expiry.ts';
import { profile, medicalProfile, user } from '../src/lib/server/db/schema.ts';
import {
	profileInput,
	incidentInput,
	confirmationInput,
	locationSessionInput,
	otpInput,
	locationPointInput
} from '../src/lib/server/validation.ts';

function database() {
	const client = new Database(':memory:');
	client.pragma('foreign_keys = ON');
	const db = drizzle(client);
	migrate(db, { migrationsFolder: './drizzle' });
	return { client, db };
}
function seed(client) {
	for (const id of ['owner', 'requester', 'dispatcher'])
		client
			.prepare('INSERT INTO user (id,name,email,updated_at) VALUES (?,?,?,?)')
			.run(id, id, `${id}@example.com`, Date.now());
	for (const [id, owner] of [
		['profile-owner', 'owner'],
		['profile-requester', 'requester']
	])
		client
			.prepare(
				'INSERT INTO user_profile (id,user_id,first_name,last_name,birthday,sex,phone,updated_at) VALUES (?,?,?,?,?,?,?,?)'
			)
			.run(id, owner, 'First', 'Last', '2000-01-01', 'Female', '+639171234567', Date.now());
}

test('incident message migration preserves cases and adds private append-only media constraints', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 23))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client.exec(
			"INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key) VALUES ('case','profile-owner','owner','Synthetic caller',14,121,'existing'); INSERT INTO incident_event (id,incident_id,actor_user_id,type,notes) VALUES ('note','case','owner','note','Synthetic note');"
		);
		const cases = client.prepare('SELECT * FROM incident').all();
		const notes = client.prepare('SELECT * FROM incident_event').all();
		const apply = () => {
			for (const statement of migrations[23].sql) client.exec(statement);
		};
		assert.throws(
			client.transaction(() => {
				apply();
				throw new Error('isolated message rollback');
			}),
			/isolated message rollback/
		);
		assert.equal(
			client.prepare("SELECT count(*) n FROM sqlite_master WHERE name='incident_message'").get().n,
			0
		);
		apply();
		assert.deepEqual(client.prepare('SELECT * FROM incident').all(), cases);
		assert.deepEqual(client.prepare('SELECT * FROM incident_event').all(), notes);
		client.exec(
			"INSERT INTO incident_message (id,incident_id,sender_user_id,sender_kind,sender_name,text) VALUES ('message','case','owner','caller','Synthetic caller','Need help');"
		);
		assert.throws(
			() =>
				client.exec(
					"INSERT INTO incident_message (id,incident_id,sender_user_id,sender_kind,sender_name,text) VALUES ('message','case','owner','caller','Synthetic caller','Duplicate');"
				),
			/UNIQUE/
		);
		assert.throws(
			() =>
				client.exec(
					"INSERT INTO incident_message (id,incident_id,sender_user_id,sender_kind,sender_name,text) VALUES ('empty','case','owner','caller','Synthetic caller','');"
				),
			/CHECK/
		);
		assert.throws(
			() =>
				client.exec(
					"INSERT INTO incident_message (id,incident_id,sender_user_id,sender_kind,sender_name,text) VALUES ('unknown','missing','owner','caller','Synthetic caller','Need help');"
				),
			/FOREIGN KEY/
		);
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('media capacity migration preserves messages, blobs and sequence with atomic rollback', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 24))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client.exec(
			"INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key) VALUES ('case','profile-owner','owner','Synthetic caller',14,121,'capacity');"
		);
		const insert = client.prepare(
			"INSERT INTO incident_message (id,incident_id,sender_user_id,sender_kind,sender_name,text,media,media_type,media_name,media_bytes,created_at) VALUES (?,'case','owner','caller','Synthetic caller','',?,'video/mp4','test.mp4',?,12345)"
		);
		insert.run('saved', Buffer.from('synthetic media'), 15);
		insert.run('deleted', Buffer.from('x'), 1);
		client.exec("DELETE FROM incident_message WHERE id='deleted'");
		const before = client.prepare('SELECT * FROM incident_message').all();
		const apply = () => {
			for (const statement of migrations[24].sql) client.exec(statement);
		};
		assert.throws(
			client.transaction(() => {
				apply();
				throw new Error('capacity rollback');
			}),
			/capacity rollback/
		);
		assert.deepEqual(client.prepare('SELECT * FROM incident_message').all(), before);
		client.transaction(apply)();
		assert.deepEqual(client.prepare('SELECT * FROM incident_message').all(), before);
		insert.run('larger', Buffer.alloc(25 * 1024 * 1024), 25 * 1024 * 1024);
		assert.equal(
			client.prepare("SELECT sequence FROM incident_message WHERE id='larger'").get().sequence,
			3
		);
		assert.throws(
			() => insert.run('oversize', Buffer.alloc(25 * 1024 * 1024 + 1), 25 * 1024 * 1024 + 1),
			/CHECK/
		);
		assert.throws(() => insert.run('saved', Buffer.from('x'), 1), /UNIQUE/);
		assert.throws(() => client.exec("DELETE FROM incident WHERE id='case'"), /FOREIGN KEY/);
		assert.equal(
			client
				.prepare(
					"SELECT count(*) n FROM sqlite_master WHERE type='index' AND name IN ('incident_message_case_idx','incident_message_sender_time_idx')"
				)
				.get().n,
			2
		);
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('location view migration preserves notification and push history with rollback safety', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 22))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client.exec(
			"INSERT INTO notification (id,user_id,type,delivery_key,created_at,read_at,delivered_at) VALUES ('notice','owner','trusted_request','notice',1000,2000,3000); INSERT INTO device (id,user_id,platform,push_token) VALUES ('device','owner','android','synthetic-token'); INSERT INTO push_delivery (id,notification_id,device_id,state,attempts,next_attempt_at,lease_until,accepted_at,created_at) VALUES ('delivery','notice','device','sent',2,1000,2000,3000,500);"
		);
		const before = client.prepare('SELECT * FROM notification').all();
		const deliveries = client.prepare('SELECT * FROM push_delivery').all();
		const apply = () => {
			for (const statement of migrations[22].sql) client.exec(statement);
		};
		assert.throws(
			client.transaction(() => {
				apply();
				throw new Error('isolated view rollback');
			}),
			/isolated view rollback/
		);
		assert.deepEqual(client.prepare('SELECT * FROM notification').all(), before);
		assert.deepEqual(client.prepare('SELECT * FROM push_delivery').all(), deliveries);
		apply();
		const after = client.prepare('SELECT * FROM notification').all();
		assert.deepEqual(
			after.map((row) => Object.fromEntries(Object.keys(before[0]).map((key) => [key, row[key]]))),
			before
		);
		assert.equal(after[0].actor_user_id, null);
		assert.equal(after[0].actor_name, '');
		assert.deepEqual(client.prepare('SELECT * FROM push_delivery').all(), deliveries);
		assert.throws(
			() =>
				client.exec(
					"INSERT INTO notification (id,user_id,type,delivery_key) VALUES ('invalid','owner','location_viewed','invalid')"
				),
			/CHECK/
		);
		assert.throws(
			() =>
				client.exec(
					"INSERT INTO notification (id,user_id,type,delivery_key) VALUES ('duplicate','owner','sos','notice')"
				),
			/UNIQUE/
		);
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('view presence migration preserves named receipts and push delivery history with rollback safety', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 25))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client.exec(
			"INSERT INTO location_session (id,owner_profile_id,created_at,expires_at) VALUES ('share','profile-owner',1000,61000); INSERT INTO notification (id,user_id,type,location_session_id,delivery_key,created_at,read_at,delivered_at,actor_user_id,actor_name) VALUES ('notice','owner','location_viewed','share','receipt',1000,2000,3000,'requester','Synthetic viewer'); INSERT INTO device (id,user_id,platform,push_token) VALUES ('device','owner','android','synthetic'); INSERT INTO push_delivery (id,notification_id,device_id,state,attempts,next_attempt_at,lease_until,accepted_at,created_at) VALUES ('push','notice','device','sent',2,1000,2000,3000,500);"
		);
		const before = client.prepare('SELECT * FROM notification').all();
		const deliveries = client.prepare('SELECT * FROM push_delivery').all();
		const apply = () => {
			for (const statement of migrations[25].sql) client.exec(statement);
		};
		assert.throws(
			client.transaction(() => {
				apply();
				throw new Error('presence rollback');
			}),
			/presence rollback/
		);
		assert.deepEqual(client.prepare('SELECT * FROM notification').all(), before);
		assert.deepEqual(client.prepare('SELECT * FROM push_delivery').all(), deliveries);
		client.transaction(apply)();
		assert.deepEqual(client.prepare('SELECT * FROM notification').all(), before);
		assert.deepEqual(client.prepare('SELECT * FROM push_delivery').all(), deliveries);
		for (const type of ['location_view_stopped', 'location_view_returned']) {
			assert.throws(
				() =>
					client
						.prepare('INSERT INTO notification (id,user_id,type,delivery_key) VALUES (?,?,?,?)')
						.run(type, 'owner', type, type),
				/CHECK/
			);
			client
				.prepare(
					"INSERT INTO notification (id,user_id,type,location_session_id,actor_user_id,actor_name,delivery_key) VALUES (?,'owner',?,'share','requester','Synthetic viewer',?)"
				)
				.run(type, type, type);
		}
		client.exec(
			"INSERT INTO location_view (id,session_id,viewer_user_id,episode_id,started_at,last_seen_at) VALUES ('watch','share','requester','episode',1000,1001)"
		);
		assert.throws(
			() => client.exec("UPDATE location_view SET ended_at=999 WHERE id='watch'"),
			/CHECK/
		);
		assert.throws(
			() => client.exec("UPDATE location_view SET viewer_user_id='missing' WHERE id='watch'"),
			/FOREIGN KEY/
		);
		assert.throws(
			() =>
				client.exec(
					"UPDATE notification SET delivery_key='receipt' WHERE id='location_view_stopped'"
				),
			/UNIQUE/
		);
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('tutorial migration preserves existing accounts and supports transaction rollback', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 21))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		const before = client.prepare('SELECT * FROM user ORDER BY id').all();
		const apply = () => {
			for (const statement of migrations[21].sql) client.exec(statement);
		};
		assert.throws(
			client.transaction(() => {
				apply();
				throw new Error('isolated tutorial rollback');
			}),
			/isolated tutorial rollback/
		);
		assert.equal(
			client.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='user_tutorial'").get().n,
			0
		);
		apply();
		assert.deepEqual(client.prepare('SELECT * FROM user ORDER BY id').all(), before);
		assert.equal(client.prepare('SELECT count(*) AS n FROM user_tutorial').get().n, 0);
		client
			.prepare('INSERT INTO user_tutorial (user_id,dismissed_at) VALUES (?,?)')
			.run('owner', Date.now());
		assert.throws(
			() =>
				client
					.prepare('INSERT INTO user_tutorial (user_id,dismissed_at) VALUES (?,?)')
					.run('missing', Date.now()),
			/FOREIGN KEY/
		);
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('stranger migration preserves incident children and immutable references with atomic rollback', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 19))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client.exec(
			"INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key) VALUES ('existing','profile-owner','owner','Owner',14,121,'old'); INSERT INTO incident_event (id,incident_id,actor_user_id,type,notes) VALUES ('note','existing','owner','note','Synthetic note'); INSERT INTO incident_lgu (incident_id,lgu_id,reason) VALUES ('existing','legacy','legacy'); INSERT INTO incident_intake (incident_id,suggestion_reason) VALUES ('existing','no_match'); INSERT INTO incident_person_location VALUES ('existing',15,122,10,1000);"
		);
		const tables = [
			'incident',
			'incident_event',
			'incident_reference',
			'incident_lgu',
			'incident_intake',
			'incident_person_location'
		];
		const before = tables.map((table) => client.prepare(`SELECT * FROM ${table}`).all());
		const apply = () => {
			for (const statement of migrations[19].sql) client.exec(statement);
		};
		assert.throws(() =>
			client.transaction(() => {
				apply();
				throw new Error('rollback proof');
			})()
		);
		assert.deepEqual(
			tables.map((table) => client.prepare(`SELECT * FROM ${table}`).all()),
			before
		);
		client.transaction(apply)();
		const migrated = client.prepare('SELECT * FROM incident WHERE id=?').get('existing');
		const { stranger_name, emergency_description, location_source, ...original } = migrated;
		assert.deepEqual(original, before[0][0]);
		assert.equal(stranger_name, '');
		assert.equal(emergency_description, '');
		assert.equal(location_source, 'device');
		assert.deepEqual(
			tables.slice(1).map((table) => client.prepare(`SELECT * FROM ${table}`).all()),
			before.slice(1)
		);
		client.exec(
			"INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key,emergency_description,location_source,location_label) VALUES ('stranger',NULL,'owner','Owner',NULL,NULL,'new','Person fell','reported','Example barangay');"
		);
		assert.ok(
			client.prepare("SELECT number FROM incident_reference WHERE incident_id='stranger'").get()
		);
		assert.throws(() =>
			client.exec("UPDATE incident SET emergency_description='' WHERE id='stranger'")
		);
		assert.throws(() =>
			client.exec("UPDATE incident SET location_source='device' WHERE id='stranger'")
		);
		assert.throws(() => client.exec("UPDATE incident SET latitude=NULL WHERE id='existing'"));
		assert.throws(() =>
			client.exec("UPDATE incident SET stranger_name='Wrong person' WHERE id='existing'")
		);
		assert.throws(() =>
			client.exec("UPDATE incident_reference SET number=999 WHERE incident_id='existing'")
		);
		assert.throws(() => client.exec("DELETE FROM incident_reference WHERE incident_id='existing'"));
		assert.throws(() => client.exec("DELETE FROM incident WHERE id='existing'"));
		const beforeOptional = tables.map((table) => client.prepare(`SELECT * FROM ${table}`).all());
		const optional = () => {
			for (const statement of migrations[20].sql) client.exec(statement);
		};
		assert.throws(() =>
			client.transaction(() => {
				optional();
				throw new Error('optional rollback proof');
			})()
		);
		assert.deepEqual(
			tables.map((table) => client.prepare(`SELECT * FROM ${table}`).all()),
			beforeOptional
		);
		client.transaction(optional)();
		assert.deepEqual(
			tables.map((table) => client.prepare(`SELECT * FROM ${table}`).all()),
			beforeOptional
		);
		client.exec(
			"INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key) VALUES ('quick',NULL,'owner','Owner',14,121,'quick-retry')"
		);
		assert.equal(
			client.prepare("SELECT emergency_description FROM incident WHERE id='quick'").get()
				.emergency_description,
			''
		);
		assert.ok(
			client.prepare("SELECT number FROM incident_reference WHERE incident_id='quick'").get()
		);
		assert.throws(() =>
			client.exec("UPDATE incident SET emergency_description='' WHERE id='stranger'")
		);
		assert.throws(() =>
			client.exec("UPDATE incident SET latitude=NULL,longitude=NULL WHERE id='quick'")
		);
		assert.throws(() =>
			client.exec(
				"UPDATE incident SET emergency_description='Wrong beneficiary information' WHERE id='existing'"
			)
		);
		assert.equal(client.pragma('foreign_keys', { simple: true }), 1);
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('SOS number migration preserves incidents and validates the singleton setting', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 18))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client
			.prepare(
				"INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key) VALUES ('old','profile-owner','owner','Owner',14,121,'retry')"
			)
			.run();
		const before = client.prepare('SELECT * FROM incident').all();
		for (const statement of migrations[18].sql) client.exec(statement);
		assert.deepEqual(client.prepare('SELECT * FROM incident').all(), before);
		assert.deepEqual(client.prepare('SELECT * FROM emergency_phone_setting').all(), []);
		const insert = client.prepare(
			'INSERT INTO emergency_phone_setting (id,number,updated_by_user_id,updated_at) VALUES (?,?,?,?)'
		);
		for (const number of ['911#Intent;end', '*123#', '+12', '12', '1234567890123456'])
			assert.throws(() => insert.run('sos', number, 'owner', Date.now()));
		assert.throws(() => insert.run('other', '911', 'owner', Date.now()));
		assert.throws(() => insert.run('sos', '911', 'missing', Date.now()));
		insert.run('sos', '+639171234567', 'owner', Date.now());
		assert.equal(
			client.prepare('SELECT number FROM emergency_phone_setting').get().number,
			'+639171234567'
		);
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('24-hour sharing migration preserves sessions and dependencies with rollback safety', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 16))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client.exec(
			"INSERT INTO location_session (id,owner_profile_id,created_at,expires_at,cancelled_at,expiry_notified_at) VALUES ('active','profile-owner',1000000,2800000,NULL,NULL),('ended','profile-owner',2000000,2600000,2200000,2600000)"
		);
		client.exec(
			"INSERT INTO location_recipient (id,session_id,user_id,revoked_at) VALUES ('viewer','active','requester',NULL),('revoked','ended','requester',2200000)"
		);
		client.exec(
			"INSERT INTO location_point (id,session_id,latitude,longitude,accuracy,recorded_at) VALUES ('point','active',14,121,12,1000010),('old-point','ended',15,122,15,2000010)"
		);
		client.exec(
			"INSERT INTO notification (id,user_id,location_session_id,type,delivery_key,created_at,delivered_at,read_at) VALUES ('notice','requester','active','location_shared','duration-test',1000010,1000020,1000030)"
		);
		const tables = [
			'user',
			'location_session',
			'location_recipient',
			'location_point',
			'notification'
		];
		const snapshot = () =>
			tables.map((table) => client.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
		const before = snapshot();
		const apply = () => {
			for (const statement of migrations[16].sql) client.exec(statement);
		};
		assert.throws(
			client.transaction(() => {
				apply();
				throw new Error('isolated rollback');
			}),
			/isolated rollback/
		);
		assert.deepEqual(snapshot(), before);
		const insert = client.prepare(
			'INSERT INTO location_session (id,owner_profile_id,created_at,expires_at) VALUES (?, ?, ?, ?)'
		);
		assert.throws(() =>
			insert.run('too-long-before', 'profile-owner', 3000000, 3000000 + 86400000)
		);
		client.transaction(apply)();
		assert.deepEqual(snapshot(), before);
		assert.deepEqual(client.pragma('foreign_key_check'), []);
		insert.run('full-day', 'profile-owner', 3000000, 3000000 + 86400000);
		assert.throws(() => insert.run('over-day', 'profile-owner', 3000000, 3000000 + 86400001));
		assert.throws(() => insert.run('under-minute', 'profile-owner', 3000000, 3000000 + 59999));
		assert.throws(() =>
			client.exec(
				"INSERT INTO location_recipient (id,session_id,user_id) VALUES ('bad','missing','requester')"
			)
		);
		assert.throws(() =>
			client.exec(
				"INSERT INTO location_recipient (id,session_id,user_id) VALUES ('duplicate','active','requester')"
			)
		);
		assert.equal(client.pragma('foreign_keys', { simple: true }), 1);
	} finally {
		client.close();
	}
});

test('provincial intake migration preserves existing ownership, notes and references without moving historical cases', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 17))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client.prepare("UPDATE user SET role='dispatcher' WHERE id='dispatcher'").run();
		client.prepare("INSERT INTO staff_lgu (user_id,lgu_id) VALUES ('dispatcher','legacy')").run();
		client
			.prepare(
				"INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key,dispatcher_user_id,status,confirmed_at) VALUES ('historical','profile-owner','owner','Owner',14,121,'retry','dispatcher','In progress',?)"
			)
			.run(Date.now());
		client
			.prepare(
				"INSERT INTO incident_lgu (incident_id,lgu_id,reason) VALUES ('historical','legacy','legacy')"
			)
			.run();
		client
			.prepare(
				"INSERT INTO incident_event (id,incident_id,actor_user_id,type,notes) VALUES ('saved-note','historical','dispatcher','note','Synthetic saved note')"
			)
			.run();
		const tables = [
			'user',
			'staff_lgu',
			'incident',
			'incident_lgu',
			'incident_event',
			'incident_reference'
		];
		const before = tables.map((table) => client.prepare(`SELECT * FROM ${table}`).all());
		const apply = client.transaction(() => {
			for (const statement of migrations[17].sql) client.exec(statement);
		});
		apply();
		tables.forEach((table, index) =>
			assert.deepEqual(client.prepare(`SELECT * FROM ${table}`).all(), before[index])
		);
		assert.deepEqual(client.prepare('SELECT * FROM incident_intake').all(), []);
		assert.equal(
			client.prepare("SELECT active FROM lgu WHERE id='provincial-intake'").get().active,
			1
		);
		assert.throws(() =>
			client
				.prepare("INSERT INTO incident_intake VALUES ('missing',NULL,'outside_boundaries')")
				.run()
		);
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('multi-LGU migration preserves identities and incidents and scopes legacy dispatchers', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 15))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client.prepare("UPDATE user SET role='admin' WHERE id='owner'").run();
		client.prepare("UPDATE user SET role='dispatcher' WHERE id='dispatcher'").run();
		client
			.prepare(
				"INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key) VALUES ('existing','profile-owner','owner','Owner',14,121,'retry')"
			)
			.run();
		const accounts = client.prepare('SELECT * FROM user ORDER BY id').all();
		const incidents = client.prepare('SELECT * FROM incident').all();
		for (const statement of migrations[15].sql) client.exec(statement);
		assert.deepEqual(client.prepare('SELECT * FROM user ORDER BY id').all(), accounts);
		assert.deepEqual(client.prepare('SELECT * FROM incident').all(), incidents);
		assert.deepEqual(client.prepare('SELECT * FROM staff_lgu').all(), [
			{ user_id: 'dispatcher', lgu_id: 'legacy' }
		]);
		assert.deepEqual(client.prepare('SELECT * FROM incident_lgu').all(), [
			{ incident_id: 'existing', lgu_id: 'legacy', reason: 'legacy' }
		]);
		assert.throws(() =>
			client.prepare("INSERT INTO staff_lgu (user_id,lgu_id) VALUES ('owner','missing')").run()
		);
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('beneficiary location migration preserves incidents and rejects invalid snapshots', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 14))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client
			.prepare(
				"INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key) VALUES ('existing','profile-owner','owner','Owner',14,121,'retry')"
			)
			.run();
		const before = client.prepare('SELECT * FROM incident').get();
		for (const statement of migrations[14].sql) client.exec(statement);
		assert.deepEqual(client.prepare('SELECT * FROM incident').get(), before);
		assert.equal(client.prepare('SELECT count(*) AS n FROM incident_person_location').get().n, 0);
		const insert = client.prepare(
			'INSERT INTO incident_person_location (incident_id,latitude,longitude,accuracy,recorded_at) VALUES (?,?,?,?,?)'
		);
		assert.throws(() => insert.run('existing', 91, 121, 10, 1000));
		assert.throws(() => insert.run('existing', 14, 181, 10, 1000));
		assert.throws(() => insert.run('existing', 14, 121, -1, 1000));
		assert.throws(() => insert.run('missing', 14, 121, 10, 1000));
		insert.run('existing', 14, 121, 10, 1000);
		assert.throws(() => insert.run('existing', 14, 121, 10, 1000));
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('SOS favorites migration preserves trusted connections and defaults existing rows to unfavorited', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 13))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client
			.prepare(
				"INSERT INTO trusted_connection (id,owner_profile_id,requester_profile_id,relationship,status,approved_at) VALUES ('connection','profile-owner','profile-requester','Sibling','approved',?)"
			)
			.run(Date.now());
		const before = client.prepare('SELECT * FROM trusted_connection').get();
		for (const statement of migrations[13].sql) client.exec(statement);
		assert.deepEqual(client.prepare('SELECT * FROM trusted_connection').get(), {
			...before,
			requester_favorite: 0
		});
		client.prepare('UPDATE trusted_connection SET requester_favorite=1').run();
		assert.equal(
			client.prepare('SELECT requester_favorite FROM trusted_connection').get().requester_favorite,
			1
		);
		assert.throws(() => client.prepare('UPDATE trusted_connection SET requester_favorite=2').run());
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('short incident references preserve old records, backfill in order, and remain unique and immutable', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 8))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		const insert = client.prepare(
			"INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key,created_at) VALUES (?,'profile-owner','owner','Owner',14,121,?,?)"
		);
		insert.run('newer', 'retry-newer', 2000);
		insert.run('older', 'retry-older', 1000);
		const before = client.prepare('SELECT * FROM incident ORDER BY id').all();
		client.transaction(() => {
			for (const statement of migrations[8].sql) client.exec(statement);
		})();
		assert.deepEqual(client.prepare('SELECT * FROM incident ORDER BY id').all(), before);
		const refs = () =>
			client
				.prepare(
					"SELECT incident_id,'HL-'||printf('%07d',number) AS reference FROM incident_reference ORDER BY number"
				)
				.all();
		assert.deepEqual(refs(), [
			{ incident_id: 'older', reference: 'HL-0000001' },
			{ incident_id: 'newer', reference: 'HL-0000002' }
		]);
		insert.run('next', 'retry-next', 3000);
		assert.deepEqual(refs().at(-1), { incident_id: 'next', reference: 'HL-0000003' });
		assert.throws(() =>
			client.prepare('UPDATE incident_reference SET number=100 WHERE number=1').run()
		);
		assert.throws(() =>
			client.prepare("UPDATE incident_reference SET incident_id='next' WHERE number=1").run()
		);
		assert.throws(() => client.prepare('DELETE FROM incident_reference WHERE number=3').run());
		assert.throws(() =>
			client.prepare("INSERT INTO incident_reference (incident_id) VALUES ('older')").run()
		);
		assert.throws(() =>
			client.prepare("INSERT INTO incident_reference (incident_id) VALUES ('missing')").run()
		);
		assert.throws(() =>
			client.transaction(() => {
				insert.run('rolled-back', 'retry-rollback', 4000);
				throw new Error('Isolated rollback');
			})()
		);
		assert.equal(
			client
				.prepare("SELECT count(*) n FROM incident_reference WHERE incident_id='rolled-back'")
				.get().n,
			0
		);
		assert.equal(refs().length, 3);
		assert.equal(client.pragma('integrity_check', { simple: true }), 'ok');
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('location warning migration preserves notifications and keeps database checks', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 7))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		const insert = client.prepare(
			'INSERT INTO notification (id,user_id,type,delivery_key,created_at,delivered_at,read_at) VALUES (?,?,?,?,?,?,?)'
		);
		for (const type of ['sos', 'location_shared', 'location_expired', 'trusted_request'])
			insert.run(type, 'owner', type, `existing:${type}`, 1000, 2000, 3000);
		const before = client.prepare('SELECT * FROM notification ORDER BY id').all();
		client.transaction(() => {
			for (const statement of migrations[7].sql) client.exec(statement);
		})();
		assert.deepEqual(client.prepare('SELECT * FROM notification ORDER BY id').all(), before);
		insert.run('warning', 'owner', 'location_expiring', 'warning', 1000, null, null);
		assert.throws(() => insert.run('bad-type', 'owner', 'invalid', 'bad', 1000, null, null));
		assert.throws(() =>
			insert.run('bad-user', 'missing', 'location_expiring', 'bad', 1000, null, null)
		);
		assert.throws(() =>
			insert.run('duplicate', 'owner', 'location_expiring', 'warning', 1000, null, null)
		);
		assert.equal(client.pragma('foreign_keys', { simple: true }), 1);
		assert.deepEqual(client.pragma('foreign_key_check'), []);
		assert.equal(client.pragma('integrity_check', { simple: true }), 'ok');
	} finally {
		client.close();
	}
});

test('one-minute location warning is once per selected trusted recipient, never early or after stopping', () => {
	const { client, db } = database();
	try {
		seed(client);
		client.prepare('UPDATE user SET email_verified=1').run();
		const now = 1_000_000;
		const end = now + 120000;
		client
			.prepare(
				'INSERT INTO location_session (id,owner_profile_id,created_at,expires_at) VALUES (?,?,?,?)'
			)
			.run('warning-share', 'profile-owner', now, end);
		client
			.prepare('INSERT INTO location_recipient (id,session_id,user_id) VALUES (?,?,?)')
			.run('viewer', 'warning-share', 'requester');
		client
			.prepare(
				"INSERT INTO trusted_connection (id,owner_profile_id,requester_profile_id,relationship,status,approved_at) VALUES ('trusted','profile-owner','profile-requester','Friend','approved',?)"
			)
			.run(now);
		const notices = () =>
			client.prepare("SELECT * FROM notification WHERE type='location_expiring'").all();
		expireLocationSessions(db, new Date(end - 60001));
		assert.equal(notices().length, 0);
		expireLocationSessions(db, new Date(end - 60000));
		assert.deepEqual(
			notices()
				.map((row) => row.user_id)
				.sort(),
			['owner', 'requester']
		);
		client
			.prepare("UPDATE notification SET read_at=? WHERE type='location_expiring'")
			.run(end - 59000);
		expireLocationSessions(db, new Date(end - 30000));
		assert.equal(notices().length, 2);
		const insert = client.prepare(
			'INSERT INTO location_session (id,owner_profile_id,created_at,expires_at,cancelled_at) VALUES (?,?,?,?,?)'
		);
		insert.run('cancelled', 'profile-owner', now, end, now + 1);
		expireLocationSessions(db, new Date(end));
		assert.equal(notices().length, 2);
		insert.run('inactive', 'profile-owner', now, end + 60000, null);
		client.prepare("UPDATE user_profile SET deactivated_at=? WHERE id='profile-owner'").run(now);
		expireLocationSessions(db, new Date(end + 1000));
		assert.equal(notices().length, 2);
	} finally {
		client.close();
	}
});

test('advance warning excludes unselected, revoked, inactive and emergency-contact-only recipients', () => {
	const { client, db } = database();
	try {
		seed(client);
		client.prepare('UPDATE user SET email_verified=1').run();
		const now = 1000000;
		client
			.prepare(
				'INSERT INTO location_session (id,owner_profile_id,created_at,expires_at) VALUES (?,?,?,?)'
			)
			.run('share', 'profile-owner', now, now + 120000);
		for (const id of ['unselected', 'revoked', 'inactive', 'contact', 'both']) {
			client
				.prepare('INSERT INTO user (id,name,email,email_verified,updated_at) VALUES (?,?,?,1,?)')
				.run(id, id, `${id}@example.com`, now);
			client
				.prepare(
					'INSERT INTO user_profile (id,user_id,first_name,last_name,birthday,sex,phone,updated_at) VALUES (?,?,?,?,?,?,?,?)'
				)
				.run(`profile-${id}`, id, id, 'Recipient', '2000-01-01', 'Female', '+639171234567', now);
			if (id !== 'contact')
				client
					.prepare(
						"INSERT INTO trusted_connection (id,owner_profile_id,requester_profile_id,relationship,status,approved_at) VALUES (?, 'profile-owner', ?, 'Friend', 'approved', ?)"
					)
					.run(id, `profile-${id}`, now);
			if (id !== 'unselected')
				client
					.prepare(
						'INSERT INTO location_recipient (id,session_id,user_id,revoked_at) VALUES (?,?,?,?)'
					)
					.run(id, 'share', id, id === 'revoked' ? now : null);
			if (id === 'contact' || id === 'both')
				client
					.prepare(
						'INSERT INTO emergency_contact (id,profile_id,linked_user_id,first_name,last_name,phone,email,relationship) VALUES (?,?,?,?,?,?,?,?)'
					)
					.run(
						id,
						'profile-owner',
						id,
						id,
						'Recipient',
						'+639171234567',
						`${id}@example.com`,
						'Friend'
					);
		}
		client.prepare("UPDATE user SET banned=1 WHERE id='inactive'").run();
		expireLocationSessions(db, new Date(now + 60000));
		expireLocationSessions(db, new Date(now + 90000));
		assert.deepEqual(
			client
				.prepare("SELECT user_id FROM notification WHERE type='location_expiring' ORDER BY user_id")
				.all()
				.map((row) => row.user_id),
			['both', 'owner']
		);
	} finally {
		client.close();
	}
});

test('failed location warning transaction retries without a duplicate or lost warning', () => {
	const { client, db } = database();
	try {
		seed(client);
		client.prepare('UPDATE user SET email_verified=1').run();
		client
			.prepare(
				'INSERT INTO location_session (id,owner_profile_id,created_at,expires_at) VALUES (?,?,?,?)'
			)
			.run('warning-share', 'profile-owner', 1000000, 1120000);
		client
			.prepare('INSERT INTO location_recipient (id,session_id,user_id) VALUES (?,?,?)')
			.run('viewer', 'warning-share', 'requester');
		client
			.prepare(
				"INSERT INTO trusted_connection (id,owner_profile_id,requester_profile_id,relationship,status,approved_at) VALUES ('trusted','profile-owner','profile-requester','Friend','approved',1000000)"
			)
			.run();
		client.exec(
			"CREATE TRIGGER fail_warning BEFORE INSERT ON notification WHEN NEW.type='location_expiring' AND NEW.user_id='requester' BEGIN SELECT RAISE(ABORT,'isolated warning failure'); END;"
		);
		assert.throws(() => expireLocationSessions(db, new Date(1060000)));
		assert.equal(client.prepare('SELECT count(*) n FROM notification').get().n, 0);
		client.exec('DROP TRIGGER fail_warning');
		expireLocationSessions(db, new Date(1060000));
		expireLocationSessions(db, new Date(1060000));
		assert.equal(client.prepare('SELECT count(*) n FROM notification').get().n, 2);
	} finally {
		client.close();
	}
});

test('additive migration preserves existing auth data and can run again', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys = ON');
	const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
	for (const statement of migrations[0].sql) client.exec(statement);
	client
		.prepare('INSERT INTO user (id,name,email,updated_at) VALUES (?,?,?,?)')
		.run('existing', 'Existing', 'existing@example.com', 1000);
	client
		.prepare('INSERT INTO task (id,title,priority) VALUES (?,?,?)')
		.run('old-task', 'Preserved', 1);
	// Execute the new migration against the pre-existing schema, without recreating auth tables.
	for (const statement of migrations[1].sql) client.exec(statement);
	assert.equal(client.prepare('SELECT count(*) AS count FROM user').get().count, 1);
	assert.equal(client.prepare('SELECT title FROM task').get().title, 'Preserved');
	assert.equal(client.pragma('foreign_key_check').length, 0);
	client.close();
	const fresh = database();
	migrate(fresh.db, { migrationsFolder: './drizzle' });
	assert.equal(
		fresh.client.prepare('SELECT count(*) AS count FROM __drizzle_migrations').get().count,
		migrations.length
	);
	fresh.client.close();
});

test('Drizzle stores profile and medical records; failed transactions roll back', () => {
	const { client, db } = database();
	db.insert(user)
		.values({ id: 'owner', name: 'Owner', email: 'owner@example.com', updatedAt: new Date() })
		.run();
	db.transaction((tx) => {
		tx.insert(profile)
			.values({
				id: 'profile',
				userId: 'owner',
				firstName: 'Casey',
				lastName: 'Reyes',
				birthday: '2000-01-01',
				sex: 'Female',
				phone: '+639171234567',
				updatedAt: new Date()
			})
			.run();
		tx.insert(medicalProfile).values({ profileId: 'profile', bloodType: 'O+' }).run();
	});
	assert.equal(
		db.select().from(profile).where(eq(profile.userId, 'owner')).get().firstName,
		'Casey'
	);
	assert.throws(() =>
		db.transaction((tx) => {
			tx.update(profile)
				.set({ firstName: 'Should roll back' })
				.where(eq(profile.id, 'profile'))
				.run();
			tx.insert(medicalProfile).values({ profileId: 'missing' }).run();
		})
	);
	assert.equal(db.select().from(profile).get().firstName, 'Casey');
	assert.throws(() => db.delete(user).where(eq(user.id, 'owner')).run());
	client.close();
});

test('account management migration preserves data and enforces email uniqueness and audit references', () => {
	const client = new Database(':memory:');
	try {
		client.pragma('foreign_keys = ON');
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 2))
			for (const statement of migration.sql) client.exec(statement);
		client
			.prepare('INSERT INTO user (id,name,email,updated_at) VALUES (?,?,?,?)')
			.run('preserved', 'Preserved', 'Existing@example.com', 1000);
		for (const statement of migrations[2].sql) client.exec(statement);
		assert.equal(
			client.prepare('SELECT email FROM user WHERE id=?').get('preserved').email,
			'Existing@example.com'
		);
		assert.throws(() =>
			client
				.prepare('INSERT INTO user (id,name,email,updated_at) VALUES (?,?,?,?)')
				.run('duplicate', 'Duplicate', 'existing@EXAMPLE.com', 1000)
		);
		const audit = client.prepare(
			'INSERT INTO account_audit (id,actor_user_id,target_user_id,action) VALUES (?,?,?,?)'
		);
		assert.throws(() => audit.run('bad-target', 'preserved', 'missing', 'deactivated'));
		assert.throws(() => audit.run('bad-action', 'preserved', 'preserved', 'delete'));
		audit.run('history', 'preserved', 'preserved', 'dispatcher_created');
		assert.throws(() => client.prepare('DELETE FROM user WHERE id=?').run('preserved'));
		assert.equal(client.pragma('foreign_key_check').length, 0);
	} finally {
		client.close();
	}
});

test('admin creation migration preserves audit history and rejects unsupported actions', () => {
	const client = new Database(':memory:');
	try {
		client.pragma('foreign_keys = ON');
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 4))
			for (const statement of migration.sql) client.exec(statement);
		client
			.prepare('INSERT INTO user (id,name,email,updated_at) VALUES (?,?,?,?)')
			.run('admin', 'Admin', 'admin@example.com', 1000);
		client
			.prepare(
				'INSERT INTO account_audit (id,actor_user_id,target_user_id,action,created_at) VALUES (?,?,?,?,?)'
			)
			.run('old-audit', 'admin', 'admin', 'dispatcher_created', 1000);
		const before = client.prepare('SELECT * FROM account_audit').all();
		for (const statement of migrations[4].sql) client.exec(statement);
		assert.deepEqual(client.prepare('SELECT * FROM account_audit').all(), before);
		const insert = client.prepare(
			'INSERT INTO account_audit (id,actor_user_id,target_user_id,action) VALUES (?,?,?,?)'
		);
		insert.run('new-audit', 'admin', 'admin', 'admin_created');
		assert.throws(() => insert.run('bad-action', 'admin', 'admin', 'delete'));
		assert.throws(() => insert.run('bad-reference', 'admin', 'missing', 'admin_created'));
		assert.equal(client.pragma('foreign_key_check').length, 0);
		assert.equal(client.pragma('integrity_check', { simple: true }), 'ok');
	} finally {
		client.close();
	}
});

test('MFA migration preserves old sessions without granting them MFA proof', () => {
	const client = new Database(':memory:');
	try {
		client.pragma('foreign_keys = ON');
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 3))
			for (const statement of migration.sql) client.exec(statement);
		client
			.prepare('INSERT INTO user (id,name,email,role,updated_at) VALUES (?,?,?,?,?)')
			.run('staff', 'Staff', 'staff@example.com', 'admin', 1000);
		client
			.prepare('INSERT INTO session (id,token,user_id,expires_at,updated_at) VALUES (?,?,?,?,?)')
			.run('old-session', 'old-token', 'staff', Date.now() + 3600000, 1000);
		for (const statement of migrations[3].sql) client.exec(statement);
		const old = client.prepare('SELECT * FROM session WHERE id=?').get('old-session');
		assert.equal(old.token, 'old-token');
		assert.equal(old.mfa_verified_at, null);
		assert.equal(client.pragma('foreign_key_check').length, 0);
	} finally {
		client.close();
	}
});

test('cancellation migration preserves incidents, events and notifications and enforces review constraints', () => {
	const client = new Database(':memory:');
	try {
		client.pragma('foreign_keys=ON');
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 5))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client
			.prepare(
				'INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key) VALUES (?,?,?,?,?,?,?)'
			)
			.run('incident', 'profile-owner', 'requester', 'Requester', 14, 121, 'retry');
		client
			.prepare(
				'INSERT INTO incident_event (id,incident_id,actor_user_id,type,notes) VALUES (?,?,?,?,?)'
			)
			.run('event', 'incident', 'requester', 'created', 'Preserved event');
		client
			.prepare(
				'INSERT INTO notification (id,user_id,incident_id,type,delivery_key) VALUES (?,?,?,?,?)'
			)
			.run('notice', 'owner', 'incident', 'sos', 'sos:incident:owner');
		const names = ['incident', 'incident_event', 'notification', 'user_profile'];
		const before = names.map((name) => client.prepare(`SELECT * FROM ${name} ORDER BY id`).all());
		for (const statement of migrations[5].sql) client.exec(statement);
		assert.deepEqual(
			names.map((name) => client.prepare(`SELECT * FROM ${name} ORDER BY id`).all()),
			before
		);
		const add = client.prepare(
			'INSERT INTO incident_cancellation (id,incident_id,requester_user_id,reason) VALUES (?,?,?,?)'
		);
		assert.throws(() => add.run('blank', 'incident', 'owner', ' '));
		assert.throws(() => add.run('missing', 'missing', 'owner', 'Wrong incident'));
		add.run('request', 'incident', 'owner', 'I am safe.');
		assert.throws(() => add.run('duplicate', 'incident', 'owner', 'Duplicate'));
		assert.throws(() =>
			client
				.prepare("UPDATE incident_cancellation SET decision='approved' WHERE id='request'")
				.run()
		);
		assert.throws(() =>
			client
				.prepare(
					"UPDATE incident_cancellation SET decision='approved',reviewed_at=0,reviewed_by_user_id='dispatcher' WHERE id='request'"
				)
				.run()
		);
		client
			.prepare(
				"UPDATE incident_cancellation SET decision='approved',reviewed_at=?,reviewed_by_user_id='dispatcher' WHERE id='request'"
			)
			.run(Date.now() + 1000);
		assert.equal(client.pragma('foreign_key_check').length, 0);
		assert.equal(client.pragma('integrity_check', { simple: true }), 'ok');
	} finally {
		client.close();
	}
});

test('AI summary migration preserves reports and enforces generation/review consistency', () => {
	const client = new Database(':memory:');
	client.pragma('foreign_keys=ON');
	try {
		const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
		for (const migration of migrations.slice(0, 6))
			for (const statement of migration.sql) client.exec(statement);
		seed(client);
		client
			.prepare(
				"INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key) VALUES ('incident','profile-owner','owner','Caller',14,120,'retry')"
			)
			.run();
		client
			.prepare(
				"INSERT INTO incident_event (id,incident_id,actor_user_id,type,notes) VALUES ('note','incident','dispatcher','note','Caller reports chest pain.')"
			)
			.run();
		client
			.prepare(
				"INSERT INTO report (id,incident_id,summary) VALUES ('report','incident','Existing human summary.')"
			)
			.run();
		const before = client.prepare('SELECT * FROM report').get();
		for (const statement of migrations[6].sql) client.exec(statement);
		const after = client.prepare('SELECT * FROM report').get();
		assert.deepEqual(
			Object.fromEntries(Object.keys(before).map((key) => [key, after[key]])),
			before
		);
		assert.equal(after.summary_request_id, null);
		const insert = client.prepare(
			'INSERT INTO ai_summary_request (id,incident_id,requested_by_user_id,source_note_id,input_hash,model) VALUES (?,?,?,?,?,?)'
		);
		assert.throws(() => insert.run('bad', 'incident', 'dispatcher', 'note', 'bad', 'gpt-4.1-mini'));
		assert.throws(() =>
			insert.run('missing', 'missing', 'dispatcher', 'note', 'a'.repeat(64), 'gpt-4.1-mini')
		);
		insert.run('request', 'incident', 'dispatcher', 'note', 'a'.repeat(64), 'gpt-4.1-mini');
		assert.throws(() =>
			insert.run('duplicate', 'incident', 'dispatcher', 'note', 'b'.repeat(64), 'gpt-4.1-mini')
		);
		assert.throws(() =>
			client.prepare("UPDATE ai_summary_request SET status='completed' WHERE id='request'").run()
		);
		client
			.prepare(
				"UPDATE ai_summary_request SET status='completed',summary='Caller reports chest pain.',finished_at=max(created_at,?) WHERE id='request'"
			)
			.run(Date.now());
		assert.throws(() =>
			client
				.prepare("UPDATE ai_summary_request SET reviewed_at=? WHERE id='request'")
				.run(Date.now())
		);
		client
			.prepare(
				"UPDATE ai_summary_request SET reviewed_at=?,reviewed_by_user_id='dispatcher' WHERE id='request'"
			)
			.run(Date.now());
		client.prepare("UPDATE report SET summary_request_id='request' WHERE id='report'").run();
		assert.equal(client.pragma('integrity_check', { simple: true }), 'ok');
		assert.deepEqual(client.pragma('foreign_key_check'), []);
	} finally {
		client.close();
	}
});

test('foreign keys, duplicates, self-trust, approval, and OTP limits are enforced', () => {
	const { client } = database();
	seed(client);
	const connect = client.prepare(
		'INSERT INTO trusted_connection (id,owner_profile_id,requester_profile_id,relationship,status,approved_at) VALUES (?,?,?,?,?,?)'
	);
	assert.throws(() =>
		connect.run('self', 'profile-owner', 'profile-owner', 'Self', 'pending', null)
	);
	assert.throws(() =>
		connect.run('missing', 'profile-owner', 'missing', 'Friend', 'pending', null)
	);
	assert.throws(() =>
		connect.run('bad-approval', 'profile-owner', 'profile-requester', 'Friend', 'approved', null)
	);
	connect.run('trusted', 'profile-owner', 'profile-requester', 'Friend', 'pending', null);
	assert.throws(() =>
		connect.run('duplicate', 'profile-owner', 'profile-requester', 'Friend', 'pending', null)
	);
	const otp = client.prepare(
		'INSERT INTO verification_request (id,user_id,purpose,code_hash,created_at,expires_at,attempts) VALUES (?,?,?,?,?,?,?)'
	);
	assert.throws(() => otp.run('plain', 'owner', 'email', '123456', 1000, 2000, 0));
	assert.throws(() => otp.run('expired', 'owner', 'email', 'a'.repeat(64), 2000, 1000, 0));
	assert.throws(() => otp.run('attempts', 'owner', 'email', 'a'.repeat(64), 1000, 2000, 6));
	assert.throws(() =>
		otp.run('unbound', 'owner', 'trusted_approval', 'a'.repeat(64), 1000, 2000, 0)
	);
	client.close();
});

test('incidents reject invalid coordinates, assignment and resolution; retries are unique', () => {
	const { client } = database();
	seed(client);
	const add = client.prepare(
		'INSERT INTO incident (id,person_profile_id,caller_user_id,caller_name,latitude,longitude,idempotency_key,created_at) VALUES (?,?,?,?,?,?,?,?)'
	);
	assert.throws(() => add.run('bad', 'profile-owner', 'owner', 'Owner', 91, 121, 'retry', 1000));
	add.run('incident', 'profile-owner', 'owner', 'Owner', 14, 121, 'retry', 1000);
	assert.throws(() =>
		add.run('duplicate', 'profile-owner', 'owner', 'Owner', 14, 121, 'retry', 1000)
	);
	assert.throws(() =>
		client.prepare("UPDATE incident SET status='In progress' WHERE id='incident'").run()
	);
	client
		.prepare(
			"UPDATE incident SET status='In progress', dispatcher_user_id='dispatcher',confirmed_at=1500 WHERE id='incident'"
		)
		.run();
	assert.throws(() =>
		client.prepare("UPDATE incident SET status='Resolved' WHERE id='incident'").run()
	);
	assert.throws(() =>
		client.prepare("UPDATE incident SET status='Resolved',ended_at=500 WHERE id='incident'").run()
	);
	client.prepare("UPDATE incident SET status='Resolved',ended_at=2000 WHERE id='incident'").run();
	assert.equal(
		client.prepare("SELECT ended_at FROM incident WHERE id='incident'").get().ended_at,
		2000
	);
	client.close();
});

test('location durations, coordinates, and recipient duplicates are rejected', () => {
	const { client } = database();
	seed(client);
	const add = client.prepare(
		'INSERT INTO location_session (id,owner_profile_id,created_at,expires_at) VALUES (?,?,?,?)'
	);
	assert.throws(() => add.run('too-short', 'profile-owner', 1000, 1001));
	assert.throws(() => add.run('too-long', 'profile-owner', 1000, 86401001));
	add.run('share', 'profile-owner', 1000, 61000);
	const recipient = client.prepare(
		'INSERT INTO location_recipient (id,session_id,user_id) VALUES (?,?,?)'
	);
	recipient.run('r1', 'share', 'requester');
	assert.throws(() => recipient.run('r2', 'share', 'requester'));
	assert.throws(() =>
		client
			.prepare(
				'INSERT INTO location_point (id,session_id,latitude,longitude,accuracy,recorded_at) VALUES (?,?,?,?,?,?)'
			)
			.run('bad', 'share', 14, 181, 0, 1000)
	);
	client.close();
});

const valid = {
	firstName: 'Casey',
	lastName: 'Reyes',
	birthday: '2000-01-01',
	sex: 'Female',
	phone: '+63 917 123 4567',
	medical: {
		bloodType: 'O+',
		chronicCondition: '',
		allergies: '',
		currentMedications: '',
		additionalInformation: ''
	},
	emergencyContacts: [
		{
			firstName: 'Robin',
			lastName: 'Reyes',
			phone: '+639171234567',
			email: 'robin@example.com',
			relationship: 'Sibling'
		}
	]
};
test('Zod rejects privileged fields, invalid dates, oversized text, and malformed payloads', () => {
	assert.equal(profileInput.parse(valid).phone, '+639171234567');
	for (const input of [
		{ ...valid, role: 'admin' },
		{ ...valid, userId: 'other' },
		{ ...valid, birthday: '2001-02-29' },
		{ ...valid, birthday: '2999-01-01' },
		{ ...valid, emergencyContacts: [] },
		{ ...valid, medical: { ...valid.medical, additionalInformation: 'a'.repeat(2001) } },
		{ ...valid, emergencyContacts: [{ ...valid.emergencyContacts[0], linkedUserId: 'other' }] }
	])
		assert.equal(profileInput.safeParse(input).success, false);
	assert.equal(confirmationInput.safeParse({ verballyConfirmed: false }).success, false);
	assert.equal(otpInput.safeParse({ requestId: crypto.randomUUID(), code: '123' }).success, false);
	assert.equal(
		incidentInput.safeParse({
			personProfileId: crypto.randomUUID(),
			latitude: 14,
			longitude: 121,
			locationLabel: '',
			idempotencyKey: crypto.randomUUID(),
			dispatcherUserId: 'attacker'
		}).success,
		false
	);
	assert.equal(
		locationSessionInput.safeParse({ durationMinutes: 1441, recipientUserIds: ['recipient'] })
			.success,
		false
	);
	assert.equal(
		locationPointInput.safeParse({
			latitude: 14,
			longitude: 121,
			accuracy: 2,
			recordedAt: '2000-01-01T00:00:00Z'
		}).success,
		false
	);
});
