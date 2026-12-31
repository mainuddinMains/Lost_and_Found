import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { requireUser, type User } from "./auth.js";
import { recordFalseClaim, requireNotBanned } from "./bans.js";
import { transaction, type Db } from "./db.js";
import { AppError } from "./errors.js";
import { id, idParams } from "./input.js";

const PAGE_SIZE = 50;

const text = (max: number) => z.string().trim().min(1).max(max);
const claimBody = z.strictObject({ details: text(1000) });
const rejectBody = z.strictObject({ reason: z.enum(["honest_mistake", "scam"]) });
const messageBody = z.strictObject({ body: text(2000) });
const thankYouBody = z.strictObject({ note: text(500) });
const sharePhoneBody = z.strictObject({ share: z.boolean() });
const listQuery = z.strictObject({ postId: id.optional(), before: id.optional() });
const messagesQuery = z.strictObject({ after: id.optional() });

type Status = "pending" | "accepted" | "rejected" | "cancelled" | "returned" | "closed";

interface ClaimRow {
  id: number;
  post_id: number;
  claimant_id: number;
  details: string;
  status: Status;
  author_confirmed: boolean;
  claimant_confirmed: boolean;
  author_shares_phone: boolean;
  claimant_shares_phone: boolean;
  thank_you: string | null;
  created_at: Date;
  post_title: string;
  post_kind: "lost" | "found";
  post_anonymous: boolean;
  post_hidden: boolean;
  author_id: number;
  author_name: string | null;
  author_phone: string | null;
  claimant_name: string | null;
  claimant_phone: string | null;
  bans_apply: boolean;
}

// Communities (no group) always use the ban steps.
const SELECT_CLAIM = `
  SELECT c.*, p.title AS post_title, p.kind AS post_kind, p.anonymous AS post_anonymous, p.hidden_at IS NOT NULL AS post_hidden, p.author_id,
    a.display_name AS author_name, a.phone AS author_phone,
    u.display_name AS claimant_name, u.phone AS claimant_phone,
    COALESCE(g.bans_enabled, true) AS bans_apply
  FROM claims c
  JOIN posts p ON p.id = c.post_id
  JOIN users a ON a.id = p.author_id
  JOIN users u ON u.id = c.claimant_id
  LEFT JOIN groups g ON g.id = p.group_id`;

const isAuthor = (claim: ClaimRow, user: User) => claim.author_id === user.id;

function present(claim: ClaimRow, viewer: User) {
  const author = isAuthor(claim, viewer);
  const bothShare = claim.author_shares_phone && claim.claimant_shares_phone;
  return {
    id: claim.id,
    postId: claim.post_id,
    postTitle: claim.post_title,
    postKind: claim.post_kind,
    role: author ? "author" : "claimant",
    status: claim.status,
    details: claim.details,
    otherPerson: {
      // An anonymous poster stays anonymous here too.
      name: author ? claim.claimant_name : claim.post_anonymous ? null : claim.author_name,
      phone: bothShare ? (author ? claim.claimant_phone : claim.author_phone) : null,
      confirmedReturn: author ? claim.claimant_confirmed : claim.author_confirmed,
    },
    you: {
      sharePhone: author ? claim.author_shares_phone : claim.claimant_shares_phone,
      confirmedReturn: author ? claim.author_confirmed : claim.claimant_confirmed,
    },
    thankYou: claim.thank_you,
    createdAt: claim.created_at.toISOString(),
  };
}

/** Finds a claim only if this person is one of its two sides. */
async function findClaim(db: Pick<Db, "query">, claimId: number, user: User): Promise<ClaimRow> {
  const { rows } = await db.query<ClaimRow>(`${SELECT_CLAIM} WHERE c.id = $1 AND $2 IN (c.claimant_id, p.author_id)`, [claimId, user.id]);
  if (!rows[0]) throw new AppError(404, "claim_not_found", "That claim doesn't exist.");
  return rows[0];
}

const notAllowed = (message: string) => new AppError(403, "not_allowed", message);

function requireStatus(claim: ClaimRow, status: Status, message: string): void {
  if (claim.status !== status) throw new AppError(409, "wrong_status", message);
}

export function claimRoutes(app: FastifyInstance, db: Db): void {
  /**
   * Changes a claim while holding its post's lock, so two changes to the same
   * post (such as accepting two claims) happen one after the other.
   */
  async function change(claimId: number, user: User, work: (client: pg.PoolClient, claim: ClaimRow) => Promise<void>) {
    return transaction(db, async (client) => {
      const { post_id } = await findClaim(client, claimId, user);
      await client.query("SELECT 1 FROM posts WHERE id = $1 FOR UPDATE", [post_id]);
      await work(client, await findClaim(client, claimId, user));
      return present(await findClaim(client, claimId, user), user);
    });
  }

  app.post("/posts/:id/claims", async (request, reply) => {
    const user = await requireUser(db, request);
    const postId = idParams.parse(request.params).id;
    const { details } = claimBody.parse(request.body);
    await requireNotBanned(db, user.id);

    const claim = await transaction(db, async (client) => {
      const { rows: posts } = await client.query<{ author_id: number; status: string }>(
        "SELECT author_id, status FROM posts WHERE id = $1 AND group_id IS NOT DISTINCT FROM $2 AND hidden_at IS NULL FOR UPDATE",
        [postId, user.group_id],
      );
      const post = posts[0];
      if (!post) throw new AppError(404, "post_not_found", "That post doesn't exist.");
      if (post.author_id === user.id) throw notAllowed("This is your own post.");
      if (post.status === "archived") throw new AppError(409, "post_archived", "This post is archived, so it can't be claimed any more.");
      if (post.status !== "open") throw new AppError(409, "already_claimed", "This item has already been claimed.");
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO claims (post_id, claimant_id, details) VALUES ($1, $2, $3)
         ON CONFLICT (post_id, claimant_id) WHERE status <> 'cancelled' DO NOTHING RETURNING id`,
        [postId, user.id, details],
      );
      if (!rows[0]) throw new AppError(409, "already_tried", "You have already answered this post.");
      return present(await findClaim(client, rows[0].id, user), user);
    });
    return reply.status(201).send(claim);
  });

  /** Claims this person made, and claims on this person's posts. */
  app.get("/claims", async (request) => {
    const user = await requireUser(db, request);
    const query = listQuery.parse(request.query);
    const { rows } = await db.query<ClaimRow>(
      `${SELECT_CLAIM} WHERE $1 IN (c.claimant_id, p.author_id)
         AND ($2::bigint IS NULL OR c.post_id = $2) AND ($3::bigint IS NULL OR c.id < $3)
       ORDER BY c.id DESC LIMIT ${PAGE_SIZE + 1}`,
      [user.id, query.postId ?? null, query.before ?? null],
    );
    const page = rows.slice(0, PAGE_SIZE);
    return { claims: page.map((row) => present(row, user)), nextBefore: rows.length > PAGE_SIZE ? page.at(-1)!.id : null };
  });

  app.get("/claims/:id", async (request) => {
    const user = await requireUser(db, request);
    return present(await findClaim(db, idParams.parse(request.params).id, user), user);
  });

  app.post("/claims/:id/accept", async (request) => {
    const user = await requireUser(db, request);
    return change(idParams.parse(request.params).id, user, async (client, claim) => {
      if (!isAuthor(claim, user)) throw notAllowed("Only the person who made the post can accept a claim.");
      requireStatus(claim, "pending", "This claim isn't waiting for an answer.");
      if (claim.post_hidden) throw new AppError(409, "post_hidden", "This post was hidden, so claims on it can't be accepted.");
      // Someone who answered before the post was archived can still get the item back.
      const post = await client.query("UPDATE posts SET status = 'claimed' WHERE id = $1 AND status IN ('open', 'archived')", [claim.post_id]);
      if (post.rowCount === 0) throw new AppError(409, "already_claimed", "You have already accepted another claim.");
      await client.query("UPDATE claims SET status = 'accepted' WHERE id = $1", [claim.id]);
    });
  });

  /** The poster says whether it was an honest mistake or a scam. Only a scam counts as a false claim. */
  app.post("/claims/:id/reject", async (request) => {
    const user = await requireUser(db, request);
    const { reason } = rejectBody.parse(request.body);
    return change(idParams.parse(request.params).id, user, async (client, claim) => {
      if (!isAuthor(claim, user)) throw notAllowed("Only the person who made the post can reject a claim.");
      requireStatus(claim, "pending", "This claim isn't waiting for an answer.");
      await client.query("UPDATE claims SET status = 'rejected' WHERE id = $1", [claim.id]);
      if (reason === "scam" && claim.bans_apply) await recordFalseClaim(client, claim.claimant_id, claim.id);
    });
  });

  /** Withdraws a waiting claim, or calls off an accepted one so the item can be claimed again. */
  app.post("/claims/:id/cancel", async (request) => {
    const user = await requireUser(db, request);
    return change(idParams.parse(request.params).id, user, async (client, claim) => {
      if (claim.status === "pending" && isAuthor(claim, user)) throw notAllowed("Accept or reject this claim instead.");
      if (claim.status !== "pending") requireStatus(claim, "accepted", "This claim is already finished.");
      if (claim.status === "accepted") await client.query("UPDATE posts SET status = 'open' WHERE id = $1", [claim.post_id]);
      await client.query("UPDATE claims SET status = 'cancelled' WHERE id = $1", [claim.id]);
    });
  });

  /** Each side confirms the handover. The second confirmation marks the item returned. */
  app.post("/claims/:id/confirm-return", async (request) => {
    const user = await requireUser(db, request);
    return change(idParams.parse(request.params).id, user, async (client, claim) => {
      requireStatus(claim, "accepted", "Only an accepted claim can be confirmed as returned.");
      const column = isAuthor(claim, user) ? "author_confirmed" : "claimant_confirmed";
      await client.query(`UPDATE claims SET ${column} = true WHERE id = $1`, [claim.id]);
      const other = isAuthor(claim, user) ? claim.claimant_confirmed : claim.author_confirmed;
      if (!other) return;
      await client.query("UPDATE claims SET status = 'returned' WHERE id = $1", [claim.id]);
      await client.query("UPDATE claims SET status = 'closed' WHERE post_id = $1 AND status = 'pending'", [claim.post_id]);
      await client.query("UPDATE posts SET status = 'returned' WHERE id = $1", [claim.post_id]);
    });
  });

  app.put("/claims/:id/thank-you", async (request) => {
    const user = await requireUser(db, request);
    const { note } = thankYouBody.parse(request.body);
    return change(idParams.parse(request.params).id, user, async (client, claim) => {
      const owner = claim.post_kind === "found" ? claim.claimant_id : claim.author_id;
      if (owner !== user.id) throw notAllowed("Only the owner of the item can leave a thank-you note.");
      requireStatus(claim, "returned", "You can say thank you once the item is back.");
      await client.query("UPDATE claims SET thank_you = $1 WHERE id = $2", [note, claim.id]);
    });
  });

  /** For the WhatsApp button: numbers show only while both people agree. */
  app.put("/claims/:id/share-phone", async (request) => {
    const user = await requireUser(db, request);
    const { share } = sharePhoneBody.parse(request.body);
    if (share && !user.phone) throw new AppError(409, "no_phone", "Your account has no phone number to share.");
    return change(idParams.parse(request.params).id, user, async (client, claim) => {
      if (share) requireStatus(claim, "accepted", "You can share numbers once the claim is accepted.");
      const column = isAuthor(claim, user) ? "author_shares_phone" : "claimant_shares_phone";
      await client.query(`UPDATE claims SET ${column} = $1 WHERE id = $2`, [share, claim.id]);
    });
  });

  app.post("/claims/:id/messages", async (request, reply) => {
    const user = await requireUser(db, request);
    const { body } = messageBody.parse(request.body);
    const claim = await findClaim(db, idParams.parse(request.params).id, user);
    requireStatus(claim, "accepted", "You can chat while a claim is accepted and the item isn't back yet.");
    const { rows } = await db.query<{ id: number; created_at: Date }>(
      "INSERT INTO messages (claim_id, sender_id, body) VALUES ($1, $2, $3) RETURNING id, created_at",
      [claim.id, user.id, body],
    );
    return reply.status(201).send({ id: rows[0]!.id, mine: true, body, createdAt: rows[0]!.created_at.toISOString() });
  });

  /** Oldest first. The app asks again with `after` to get only newer messages. */
  app.get("/claims/:id/messages", async (request) => {
    const user = await requireUser(db, request);
    const { after } = messagesQuery.parse(request.query);
    const claim = await findClaim(db, idParams.parse(request.params).id, user);
    const { rows } = await db.query<{ id: number; sender_id: number; body: string; created_at: Date }>(
      `SELECT id, sender_id, body, created_at FROM messages WHERE claim_id = $1 AND id > $2 ORDER BY id LIMIT ${PAGE_SIZE + 1}`,
      [claim.id, after ?? 0],
    );
    return {
      messages: rows.slice(0, PAGE_SIZE).map((m) => ({ id: m.id, mine: m.sender_id === user.id, body: m.body, createdAt: m.created_at.toISOString() })),
      more: rows.length > PAGE_SIZE,
    };
  });
}
