import type { Db } from "./db.js";
import { AppError } from "./errors.js";

type Queryable = Pick<Db, "query">;

/** What each false claim leads to, in order. Any after the last step repeat it. No ban is permanent. */
const STEPS: (string | null)[] = [null, "15 days", "1 month", "2 months", "3 months"];

/** Older false claims are forgotten, so the steps start again at a warning. */
const REMEMBERED_FOR = "2 years";

const lockUser = (db: Queryable, userId: number) => db.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);

/** Sets each false claim's ban from how many the person already had in the two years before it. */
async function applySteps(db: Queryable, userId: number): Promise<void> {
  await db.query(
    `UPDATE false_claims f
     SET banned_until = f.created_at + (($2::text[])[LEAST(e.earlier, $3 - 1) + 1])::interval
     FROM (SELECT a.id, count(b.id)::int AS earlier
           FROM false_claims a
           LEFT JOIN false_claims b ON b.user_id = a.user_id AND b.id < a.id AND b.created_at > a.created_at - $4::interval
           WHERE a.user_id = $1 GROUP BY a.id) e
     WHERE f.id = e.id`,
    [userId, STEPS, STEPS.length, REMEMBERED_FOR],
  );
}

/** Records a false claim and applies the next step. Run it inside a transaction. */
export async function recordFalseClaim(db: Queryable, userId: number, claimId: number): Promise<void> {
  // Two claims rejected at once must count as two steps, not the same step twice.
  await lockUser(db, userId);
  await db.query("INSERT INTO false_claims (user_id, claim_id) VALUES ($1, $2)", [userId, claimId]);
  await applySteps(db, userId);
}

/** Removes a mistaken false claim. Later ones move down a step, so their bans get shorter too. Run it inside a transaction. */
export async function undoFalseClaim(db: Queryable, userId: number, falseClaimId: number): Promise<void> {
  await lockUser(db, userId);
  await db.query("DELETE FROM false_claims WHERE id = $1", [falseClaimId]);
  await applySteps(db, userId);
}

export async function banStatus(db: Queryable, userId: number): Promise<{ falseClaims: number; bannedUntil: string | null }> {
  const { rows } = await db.query<{ count: number; until: Date | null }>(
    `SELECT count(*) FILTER (WHERE created_at > now() - $2::interval) AS count,
       max(banned_until) FILTER (WHERE banned_until > now()) AS until
     FROM false_claims WHERE user_id = $1`,
    [userId, REMEMBERED_FOR],
  );
  return { falseClaims: rows[0]!.count, bannedUntil: rows[0]!.until?.toISOString() ?? null };
}

/** A ban stops new posts and claims. Reading, and finishing a return already agreed, still work. */
export async function requireNotBanned(db: Queryable, userId: number): Promise<void> {
  const { bannedUntil } = await banStatus(db, userId);
  if (bannedUntil) {
    throw new AppError(403, "banned", `You can't post or claim until ${bannedUntil.slice(0, 10)}, because of false claims.`);
  }
}
