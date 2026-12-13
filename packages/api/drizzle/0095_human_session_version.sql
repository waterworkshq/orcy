CREATE TABLE `human_session_versions` (
  `user_id` text PRIMARY KEY NOT NULL,
  `version` integer NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER `users_revoke_sessions_after_password_update`
AFTER UPDATE OF `password_hash` ON `users`
WHEN OLD.password_hash IS NOT NEW.password_hash
BEGIN
  INSERT INTO human_session_versions (user_id, version) VALUES (NEW.id, 1)
  ON CONFLICT(user_id) DO UPDATE SET version = version + 1;
END;
--> statement-breakpoint
CREATE TRIGGER `users_revoke_sessions_after_delete`
AFTER DELETE ON `users`
BEGIN
  INSERT INTO human_session_versions (user_id, version) VALUES (OLD.id, 1)
  ON CONFLICT(user_id) DO UPDATE SET version = version + 1;
END;
