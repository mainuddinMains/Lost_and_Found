import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "./auth.js";
import type { Db } from "./db.js";
import { AppError } from "./errors.js";
import { colour, id, idParams, itemType, location } from "./input.js";

const MAX_ALERTS = 20;
const PAGE_SIZE = 50;

/** In communities, lost and found posts further apart than this are not matched. */
export const MATCH_METRES = 5000;

/** True unless both colours are given and neither contains the other, so "dark blue" fits "blue". */
const coloursFit = (a: string, b: string) => `(${a} IS NULL OR ${b} IS NULL OR strpos(${a}, ${b}) > 0 OR strpos(${b}, ${a}) > 0)`;

/** SQL for "lost post l and found post f could be the same item". */
export const COULD_MATCH = `
  l.kind = 'lost' AND f.kind = 'found'
  AND l.group_id IS NOT DISTINCT FROM f.group_id
  AND l.item_type = f.item_type
  AND l.author_id <> f.author_id
  AND l.status = 'open' AND f.status = 'open' AND l.hidden_at IS NULL AND f.hidden_at IS NULL
  -- One day of slack, because people misremember when they lost something.
  AND f.happened_on >= l.happened_on - 1
  AND (l.group_id IS NOT NULL OR ST_DWithin(l.rough_location, f.rough_location, ${MATCH_METRES}))`;

/** SQL order for suggestions: a fitting colour first, then the nearest, then the closest date. */
export const BEST_MATCH_FIRST = `
  ${coloursFit("l.colour", "f.colour")} DESC,
  ST_Distance(l.rough_location, f.rough_location) NULLS LAST,
  f.happened_on - l.happened_on, f.id DESC`;

/** Tells owners of matching lost posts, and people with a fitting alert, about a new found post. */
export async function notifyAboutFound(db: Pick<Db, "query">, foundPostId: number): Promise<void> {
  // Matches go in first, so someone with both a lost post and an alert hears about their lost post.
  await db.query(
    `INSERT INTO notifications (user_id, post_id, lost_post_id)
     SELECT DISTINCT ON (l.author_id) l.author_id, f.id, l.id
     FROM posts f JOIN posts l ON ${COULD_MATCH}
     WHERE f.id = $1 AND ${coloursFit("l.colour", "f.colour")}
     ORDER BY l.author_id, ST_Distance(l.rough_location, f.rough_location) NULLS LAST, l.id DESC
     ON CONFLICT DO NOTHING`,
    [foundPostId],
  );
  await db.query(
    `INSERT INTO notifications (user_id, post_id)
     SELECT DISTINCT a.user_id, f.id
     FROM posts f
     JOIN alerts a ON a.item_type = f.item_type AND ${coloursFit("a.colour", "f.colour")}
     JOIN users u ON u.id = a.user_id AND u.group_id IS NOT DISTINCT FROM f.group_id
     WHERE f.id = $1 AND f.kind = 'found' AND u.id <> f.author_id
       AND (a.location IS NULL OR f.rough_location IS NULL OR ST_DWithin(a.location, f.rough_location, a.radius_metres))
     ON CONFLICT DO NOTHING`,
    [foundPostId],
  );
}

const alertBody = z.strictObject({
  itemType,
  colour: colour.optional(),
  near: z.strictObject({ ...location.shape, radiusMetres: z.number().int().min(100).max(100_000) }).optional(),
});
const listQuery = z.strictObject({ before: id.optional() });
const readBody = z.strictObject({ upTo: z.number().int().positive() });

export function matchingRoutes(app: FastifyInstance, db: Db): void {
  app.post("/alerts", async (request, reply) => {
    const user = await requireUser(db, request);
    const alert = alertBody.parse(request.body);
    if (user.group_id === null && !alert.near) throw new AppError(400, "location_needed", "Community alerts need a place and a distance.");
    const { rows } = await db.query<{ id: number }>(
      `INSERT INTO alerts (user_id, item_type, colour, location, radius_metres)
       SELECT $1, $2, $3, ST_MakePoint($4, $5)::geography, $6
       WHERE (SELECT count(*) FROM alerts WHERE user_id = $1) < $7 RETURNING id`,
      [user.id, alert.itemType, alert.colour ?? null, alert.near?.longitude ?? null, alert.near?.latitude ?? null, alert.near?.radiusMetres ?? null, MAX_ALERTS],
    );
    if (!rows[0]) throw new AppError(409, "too_many_alerts", `You can have up to ${MAX_ALERTS} alerts. Delete one first.`);
    return reply.status(201).send({ id: rows[0].id, ...alert });
  });

  app.get("/alerts", async (request) => {
    const user = await requireUser(db, request);
    const { rows } = await db.query<{ id: number; item_type: string; colour: string | null; lat: number | null; lng: number | null; radius_metres: number | null }>(
      `SELECT id, item_type, colour, radius_metres, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng
       FROM alerts WHERE user_id = $1 ORDER BY id DESC`,
      [user.id],
    );
    return {
      alerts: rows.map((row) => ({
        id: row.id,
        itemType: row.item_type,
        colour: row.colour,
        near: row.lat === null ? null : { latitude: row.lat, longitude: row.lng, radiusMetres: row.radius_metres },
      })),
    };
  });

  app.delete("/alerts/:id", async (request, reply) => {
    const user = await requireUser(db, request);
    const { rowCount } = await db.query("DELETE FROM alerts WHERE id = $1 AND user_id = $2", [idParams.parse(request.params).id, user.id]);
    if (rowCount === 0) throw new AppError(404, "alert_not_found", "That alert doesn't exist.");
    return reply.status(204).send();
  });

  app.get("/notifications", async (request) => {
    const user = await requireUser(db, request);
    const { before } = listQuery.parse(request.query);
    const { rows } = await db.query<{ id: number; post_id: number; title: string; lost_post_id: number | null; read: boolean; created_at: Date }>(
      `SELECT n.id, n.post_id, p.title, n.lost_post_id, n.read_at IS NOT NULL AS read, n.created_at
       FROM notifications n JOIN posts p ON p.id = n.post_id
       WHERE n.user_id = $1 AND p.hidden_at IS NULL AND ($2::bigint IS NULL OR n.id < $2)
       ORDER BY n.id DESC LIMIT ${PAGE_SIZE + 1}`,
      [user.id, before ?? null],
    );
    const page = rows.slice(0, PAGE_SIZE);
    return {
      notifications: page.map((row) => ({
        id: row.id,
        reason: row.lost_post_id === null ? "alert" : "match",
        postId: row.post_id,
        postTitle: row.title,
        lostPostId: row.lost_post_id,
        read: row.read,
        createdAt: row.created_at.toISOString(),
      })),
      nextBefore: rows.length > PAGE_SIZE ? page.at(-1)!.id : null,
    };
  });

  app.post("/notifications/read", async (request, reply) => {
    const user = await requireUser(db, request);
    const { upTo } = readBody.parse(request.body);
    await db.query("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND id <= $2 AND read_at IS NULL", [user.id, upTo]);
    return reply.status(204).send();
  });
}
