-- Failed notification deliveries stored before the terminal-failure anchor
-- existed carry no clear_after, so the scheduled clearance sweep never
-- selected them. Their writer stamped only `status = 'failed'` and
-- `updated_at`, which on a row that is still failed is the terminal-failure
-- time: copy it as the anchor.
--
-- Only the exact `toISOString()` spelling is accepted. The GLOB match pins
-- the shape and the 24-character length; the strftime round trip rejects
-- values that are not real instants, because SQLite's date parser accepts
-- impossible dates such as 2023-02-29 or 24:00:00 and rolls them forward.
-- Any other spelling (the space-separated datetime('now') form, a malformed
-- value, literal default text) keeps its NULL anchor. No instant is
-- synthesized and no grace window is added. Existing anchors, other
-- statuses, and every other column stay untouched.
UPDATE `notification_deliveries`
SET `clear_after` = `updated_at`
WHERE `status` = 'failed'
  AND `clear_after` IS NULL
  AND `updated_at` GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
  AND strftime('%Y-%m-%dT%H:%M:%fZ', `updated_at`) = `updated_at`;
