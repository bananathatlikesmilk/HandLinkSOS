-- Preserve delivery history before replacing notification's type constraint.
-- The migrator runs this transaction with foreign keys enabled.
CREATE TABLE __new_notification (
  id text PRIMARY KEY NOT NULL,
  user_id text NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  incident_id text REFERENCES incident(id) ON DELETE RESTRICT,
  location_session_id text REFERENCES location_session(id) ON DELETE RESTRICT,
  type text NOT NULL CHECK (type IN ('sos','location_shared','location_expiring','location_expired','trusted_request','location_viewed','location_view_stopped','location_view_returned')),
  delivery_key text NOT NULL,
  created_at integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
  delivered_at integer,
  read_at integer,
  actor_user_id text REFERENCES user(id) ON DELETE RESTRICT,
  actor_name text DEFAULT '' NOT NULL,
  CONSTRAINT notification_viewer CHECK (type NOT IN ('location_viewed','location_view_stopped','location_view_returned') OR (location_session_id IS NOT NULL AND actor_user_id IS NOT NULL AND length(trim(actor_name)) > 0))
);
--> statement-breakpoint
INSERT INTO __new_notification (id,user_id,incident_id,location_session_id,type,delivery_key,created_at,delivered_at,read_at,actor_user_id,actor_name)
SELECT id,user_id,incident_id,location_session_id,type,delivery_key,created_at,delivered_at,read_at,actor_user_id,actor_name FROM notification;
--> statement-breakpoint
CREATE TEMP TABLE __location_view_push_backup AS SELECT * FROM push_delivery;
--> statement-breakpoint
DROP TABLE notification;
--> statement-breakpoint
ALTER TABLE __new_notification RENAME TO notification;
--> statement-breakpoint
CREATE UNIQUE INDEX notification_delivery_key_unique ON notification(delivery_key);
--> statement-breakpoint
CREATE INDEX notification_user_time_idx ON notification(user_id,created_at);
--> statement-breakpoint
INSERT INTO push_delivery SELECT * FROM __location_view_push_backup;
--> statement-breakpoint
DROP TABLE __location_view_push_backup;

--> statement-breakpoint
CREATE TABLE location_view (
 id text PRIMARY KEY NOT NULL,
 session_id text NOT NULL REFERENCES location_session(id) ON DELETE CASCADE,
 viewer_user_id text NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
 episode_id text NOT NULL,
 started_at integer NOT NULL,
 last_seen_at integer NOT NULL,
 ended_at integer,
 CONSTRAINT location_view_times CHECK (last_seen_at >= started_at AND (ended_at IS NULL OR ended_at >= last_seen_at))
);
--> statement-breakpoint
CREATE INDEX location_view_person_idx ON location_view(session_id,viewer_user_id,ended_at);
--> statement-breakpoint
CREATE INDEX location_view_expiry_idx ON location_view(ended_at,last_seen_at);
--> statement-breakpoint
CREATE INDEX location_view_rate_idx ON location_view(viewer_user_id,started_at);
