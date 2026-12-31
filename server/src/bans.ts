import type { Db } from "./db.js";
import { AppError } from "./errors.js";

type Queryable = Pick<Db, "query">;

/** What each false claim leads to, in order. Any after the last step repeat it. No ban is permanent. */
const STEPS: (string | null)[] = [null, "15 days", "1 month", "2 months", "3 months"];

/** Older false claims are forgotten, so the steps start again at a warning. */
const REMEMBERED_FOR = "2 years";

/** Records a false claim and applies the next step. Run it inside a transaction. */
export async function recordFalseClaim(db: Queryable, userId: number, claimId: number): Promise<void> {
  // Two claims rejected at once must count as two steps, not the same step twice.
  await db.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
  const { rows } = await db.query<{ count: number }>(
    "SELECT count(*) FROM false_claims WHERE user_id = $1 AND created_at > now() - $2::interval",
    [userId, REMEMBERED_FOR],
  );
  const step = STEPS[Math.min(rows[0]!.count, STEPS.length - 1)];
  await db.query("INSERT INTO false_claims (user_id, claim_id, banned_until) VALUES ($1, $2, now() + $3::interval)", [userId, claimId, step]);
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
