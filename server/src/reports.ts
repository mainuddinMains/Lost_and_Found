import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireUser, type User } from "./auth.js";
import { undoFalseClaim } from "./bans.js";
import { transaction, type Db } from "./db.js";
import { AppError } from "./errors.js";
import { id, idParams } from "./input.js";

/** In communities, a post is hidden once this many different people report it. */
const REPORTS_TO_HIDE = 3;
const PAGE_SIZE = 100;

const reportBody = z.strictObject({ reason: z.string().trim().min(1).max(500) });
const listQuery = z.strictObject({ before: id.optional() });
const days = (min: number) => z.number().int().min(min).max(3650).optional();
const groupBody = z
  .strictObject({ bansEnabled: z.boolean().optional(), archiveAfterDays: days(7), keepPhotosDays: days(7), keepPostsDays: days(30) })
  .refine((body) => Object.values(body).some((value) => value !== undefined), "Send at least one setting");
const GROUP_SETTINGS = `bans_enabled AS "bansEnabled", archive_after_days AS "archiveAfterDays", keep_photos_days AS "keepPhotosDays", keep_posts_days AS "keepPostsDays"`;

type Admin = User & { group_id: number };

async function requireAdmin(db: Db, request: FastifyRequest): Promise<Admin> {
  const user = await requireUser(db, request);
  if (!user.is_admin || user.group_id === null) throw new AppError(403, "not_admin", "Only an admin can do this.");
  return user as Admin;
}

export function reportRoutes(app: FastifyInstance, db: Db): void {
  app.post("/posts/:id/reports", async (request, reply) => {
    const user = await requireUser(db, request);
    const postId = idParams.parse(request.params).id;
    const { reason } = reportBody.parse(request.body);
    await transaction(db, async (client) => {
      // The lock makes reports on one post count one after the other.
      const { rows } = await client.query<{ author_id: number }>(
        "SELECT author_id FROM posts WHERE id = $1 AND group_id IS NOT DISTINCT FROM $2 AND hidden_at IS NULL FOR UPDATE",
        [postId, user.group_id],
      );
      if (!rows[0]) throw new AppError(404, "post_not_found", "That post doesn't exist.");
      if (rows[0].author_id === user.id) throw new AppError(403, "not_allowed", "This is your own post.");
      await client.query("INSERT INTO reports (post_id, reporter_id, reason) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [postId, user.id, reason]);
      if (user.group_id === null) {
        await client.query("UPDATE posts SET hidden_at = now() WHERE id = $1 AND (SELECT count(*) FROM reports WHERE post_id = $1) >= $2", [
          postId, REPORTS_TO_HIDE,
        ]);
      }
    });
    return reply.status(204).send();
  });

  /** Reported posts waiting for the admin, most recently reported first. Reporters are not named. */
  app.get("/admin/reports", async (request) => {
    const admin = await requireAdmin(db, request);
    const { rows } = await db.query<{ id: number; title: string; reasons: string[] }>(
      `SELECT p.id, p.title, array_agg(r.reason ORDER BY r.created_at) AS reasons
       FROM reports r JOIN posts p ON p.id = r.post_id
       WHERE p.group_id = $1 AND p.hidden_at IS NULL
       GROUP BY p.id ORDER BY max(r.created_at) DESC LIMIT 100`,
      [admin.group_id],
    );
    return { posts: rows.map((row) => ({ postId: row.id, title: row.title, reasons: row.reasons })) };
  });

  app.post("/admin/posts/:id/remove", async (request, reply) => {
    const admin = await requireAdmin(db, request);
    const { rowCount } = await db.query("UPDATE posts SET hidden_at = COALESCE(hidden_at, now()) WHERE id = $1 AND group_id = $2", [
      idParams.parse(request.params).id, admin.group_id,
    ]);
    if (rowCount === 0) throw new AppError(404, "post_not_found", "That post doesn't exist.");
    return reply.status(204).send();
  });

  /** The post is fine: clears its reports, which also clears its warning. */
  app.post("/admin/posts/:id/dismiss-reports", async (request, reply) => {
    const admin = await requireAdmin(db, request);
    await db.query("DELETE FROM reports r USING posts p WHERE p.id = r.post_id AND p.id = $1 AND p.group_id = $2", [
      idParams.parse(request.params).id, admin.group_id,
    ]);
    return reply.status(204).send();
  });

  app.get("/admin/group", async (request) => {
    const admin = await requireAdmin(db, request);
    const { rows } = await db.query(`SELECT ${GROUP_SETTINGS} FROM groups WHERE id = $1`, [admin.group_id]);
    return rows[0];
  });

  /** Changes only the settings that are sent. Shorter limits take effect at the next clean-up. */
  app.patch("/admin/group", async (request) => {
    const admin = await requireAdmin(db, request);
    const body = groupBody.parse(request.body);
    const { rows } = await db.query(
      `UPDATE groups SET bans_enabled = COALESCE($1, bans_enabled), archive_after_days = COALESCE($2, archive_after_days),
         keep_photos_days = COALESCE($3, keep_photos_days), keep_posts_days = COALESCE($4, keep_posts_days)
       WHERE id = $5 AND (kind = 'school' OR $1 IS NOT TRUE) RETURNING ${GROUP_SETTINGS}`,
      [body.bansEnabled ?? null, body.archiveAfterDays ?? null, body.keepPhotosDays ?? null, body.keepPostsDays ?? null, admin.group_id],
    );
    if (!rows[0]) throw new AppError(409, "no_bans_in_offices", "Offices don't use bans.");
    return rows[0];
  });

  /** So a school's admin can see the false claims behind bans, and undo a mistaken one. */
  app.get("/admin/false-claims", async (request) => {
    const admin = await requireAdmin(db, request);
    const { before } = listQuery.parse(request.query);
    const { rows } = await db.query<{ id: number; name: string | null; email: string; banned_until: Date | null; created_at: Date }>(
      `SELECT f.id, u.display_name AS name, u.email, f.banned_until, f.created_at
       FROM false_claims f JOIN users u ON u.id = f.user_id WHERE u.group_id = $1 AND ($2::bigint IS NULL OR f.id < $2)
       ORDER BY f.id DESC LIMIT ${PAGE_SIZE + 1}`,
      [admin.group_id, before ?? null],
    );
    const page = rows.slice(0, PAGE_SIZE);
    return {
      falseClaims: page.map((row) => ({
        id: row.id, name: row.name, email: row.email,
        bannedUntil: row.banned_until?.toISOString() ?? null,
        createdAt: row.created_at.toISOString(),
      })),
      nextBefore: rows.length > PAGE_SIZE ? page.at(-1)!.id : null,
    };
  });

  app.delete("/admin/false-claims/:id", async (request, reply) => {
    const admin = await requireAdmin(db, request);
    const falseClaimId = idParams.parse(request.params).id;
    await transaction(db, async (client) => {
      const { rows } = await client.query<{ user_id: number }>(
        "SELECT f.user_id FROM false_claims f JOIN users u ON u.id = f.user_id WHERE f.id = $1 AND u.group_id = $2",
        [falseClaimId, admin.group_id],
      );
      if (!rows[0]) throw new AppError(404, "false_claim_not_found", "That record doesn't exist.");
      await undoFalseClaim(client, rows[0].user_id, falseClaimId);
    });
    return reply.status(204).send();
  });
}
