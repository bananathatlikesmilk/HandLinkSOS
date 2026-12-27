-- Preserve the AUTOINCREMENT high-water mark, including previously deleted messages.
CREATE TEMP TABLE incident_message_sequence_backup AS SELECT seq FROM sqlite_sequence WHERE name = 'incident_message';
--> statement-breakpoint
CREATE TABLE incident_message_expanded (
  sequence integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  id text NOT NULL UNIQUE,
  incident_id text NOT NULL REFERENCES incident(id) ON DELETE RESTRICT,
  sender_user_id text NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  sender_kind text NOT NULL CHECK (sender_kind IN ('caller','dispatcher')),
  sender_name text NOT NULL,
  text text DEFAULT '' NOT NULL CHECK (length(text) <= 2000 AND (length(trim(text)) > 0 OR media IS NOT NULL)),
  media blob,
  media_type text,
  media_name text,
  media_bytes integer DEFAULT 0 NOT NULL,
  created_at integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
  CONSTRAINT incident_message_media CHECK (
    (media IS NULL AND media_bytes = 0 AND media_type IS NULL AND media_name IS NULL) OR
    (media IS NOT NULL AND media_bytes = length(media) AND media_bytes BETWEEN 1 AND 26214400 AND media_type IN ('image/jpeg','image/png','image/webp','video/mp4','video/webm') AND media_name IS NOT NULL)
  )
);
--> statement-breakpoint
INSERT INTO incident_message_expanded SELECT * FROM incident_message;
--> statement-breakpoint
DROP TABLE incident_message;
--> statement-breakpoint
ALTER TABLE incident_message_expanded RENAME TO incident_message;
--> statement-breakpoint
UPDATE sqlite_sequence SET seq = max(seq, coalesce((SELECT max(seq) FROM incident_message_sequence_backup), 0)) WHERE name = 'incident_message';
--> statement-breakpoint
DROP TABLE incident_message_sequence_backup;
--> statement-breakpoint
CREATE INDEX incident_message_case_idx ON incident_message(incident_id,sequence);
--> statement-breakpoint
CREATE INDEX incident_message_sender_time_idx ON incident_message(sender_user_id,created_at);
