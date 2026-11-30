export const SYNC_CLEANUP_KEY = "sync_queue_cleanup";
export const NOTIFICATION_CLEANUP_KEY = "notification_cleanup";

/** A negative result only skips this tick. Include paused jobs, active parent
 * actions (even without live children), and missing/expired cleanup markers.
 * Positive hints never confer ownership: the normal recovery/CAS still runs. */
export function maintenanceHints(db: D1Database, at: number) {
  return db.prepare(`SELECT
    (EXISTS(SELECT 1 FROM sync_work WHERE status IN ('queued','running','paused'))
      OR EXISTS(SELECT 1 FROM actions WHERE type='sync' AND status IN ('queued','running','paused'))
      OR NOT EXISTS(SELECT 1 FROM cache WHERE key=? AND expires_at>?)) AS sync,
    (EXISTS(SELECT 1 FROM notification_outbox WHERE status IN ('queued','running'))
      OR NOT EXISTS(SELECT 1 FROM cache WHERE key=? AND expires_at>?)) AS delivery`)
    .bind(SYNC_CLEANUP_KEY, at, NOTIFICATION_CLEANUP_KEY, at).first<{ sync: number; delivery: number }>();
}
