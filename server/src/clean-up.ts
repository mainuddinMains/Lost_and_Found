import { forgetOldFalseClaims } from "./bans.js";
import { transaction, type Db } from "./db.js";
import type { PhotoStore } from "./photos.js";

/** The limits in communities. Schools and offices start with the same ones, set in 006_clean_up.sql. */
const ARCHIVE_AFTER_DAYS = 30;
const KEEP_PHOTOS_DAYS = 30;
const KEEP_POSTS_DAYS = 365;

const EVERY = 60 * 60 * 1000;

/** SQL for "post p is older than its group's limit". */
const olderThan = (column: string, communityDays: number) =>
  `p.created_at < now() - make_interval(days => COALESCE((SELECT g.${column} FROM groups g WHERE g.id = p.group_id), ${communityDays}))`;
const POST_EXPIRED = olderThan("keep_posts_days", KEEP_POSTS_DAYS);

/** Archives unclaimed posts, and deletes what is past its limit. Running it twice is harmless. */
export async function cleanUp(db: Db, photos: PhotoStore): Promise<void> {
  await db.query(`UPDATE posts p SET status = 'archived' WHERE p.status = 'open' AND ${olderThan("archive_after_days", ARCHIVE_AFTER_DAYS)}`);
  await forgetOldFalseClaims(db);
  await db.query("DELETE FROM sessions WHERE expires_at < now()");

  await transaction(db, async (client) => {
    const { rows } = await client.query<{ file: string }>(
      `DELETE FROM photos ph
       WHERE (ph.post_id IS NULL AND ph.created_at < now() - interval '1 day')
         OR ph.post_id IN (SELECT p.id FROM posts p WHERE ${olderThan("keep_photos_days", KEEP_PHOTOS_DAYS)} OR ${POST_EXPIRED})
       RETURNING ph.file`,
    );
    // Before the commit, so if a file can't be deleted, its row stays and the next run tries again.
    for (const { file } of rows) await photos.remove(file);
  });

  // Claims, chat messages, reports and notifications go with their post. False claims stay.
  await db.query(`DELETE FROM posts p WHERE ${POST_EXPIRED} AND NOT EXISTS (SELECT 1 FROM photos ph WHERE ph.post_id = p.id)`);
}

/** Cleans up now and then every hour. Returns a function that stops it. */
export function startCleanUp(db: Db, photos: PhotoStore, onError: (error: unknown) => void): () => void {
  const run = () => void cleanUp(db, photos).catch(onError);
  run();
  const timer = setInterval(run, EVERY);
  return () => clearInterval(timer);
}
