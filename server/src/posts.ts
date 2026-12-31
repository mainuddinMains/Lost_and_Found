import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { requireUser, type User } from "./auth.js";
import { requireNotBanned } from "./bans.js";
import { transaction, type Db } from "./db.js";
import { AppError } from "./errors.js";
import { colour, id, idParams, itemType, latitude, location, longitude } from "./input.js";
import { BEST_MATCH_FIRST, COULD_MATCH, notifyAboutFound } from "./matching.js";
import { blurChoices, type PhotoStore } from "./photos.js";

const PAGE_SIZE = 30;
const MAX_MATCHES = 20;

/** Rough points sit on a grid of about 280 metres, so a post never reveals the exact spot. */
const ROUGH_GRID_DEGREES = 0.0025;
const rough = (degrees: number) => Number((Math.round(degrees / ROUGH_GRID_DEGREES) * ROUGH_GRID_DEGREES).toFixed(4));

const common = {
  itemType,
  title: z.string().trim().min(3).max(100),
  description: z.string().trim().min(1).max(2000),
  colour: colour.optional(),
  // One day of slack, because "today" depends on the person's time zone.
  happenedOn: z.iso.date().refine((day) => Date.parse(day) <= Date.now() + 86_400_000, "The date can't be in the future"),
  anonymous: z.boolean().default(false),
  location: location.optional(),
  photo: z.strictObject({ id: z.uuid(), ...blurChoices }).optional(),
};

const createBody = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("lost"), ...common }),
  z.strictObject({
    kind: z.literal("found"),
    ...common,
    heldAt: z.enum(["drop_off_point", "finder", "place", "person"]),
    holdingDetails: z.string().trim().min(1).max(500).optional(),
  }),
]);

const listQuery = z
  .strictObject({
    kind: z.enum(["lost", "found"]).optional(),
    itemType: itemType.optional(),
    latitude: z.coerce.number().pipe(latitude).optional(),
    longitude: z.coerce.number().pipe(longitude).optional(),
    radiusMetres: z.coerce.number().min(100).max(100_000).default(1000),
    before: id.optional(),
    mine: z.literal("true").optional(),
  })
  .refine((q) => (q.latitude === undefined) === (q.longitude === undefined), "Send latitude and longitude together");

interface PostRow {
  id: number;
  author_id: number;
  author_name: string | null;
  group_id: number | null;
  kind: "lost" | "found";
  item_type: string;
  title: string;
  description: string;
  colour: string | null;
  happened_on: string;
  anonymous: boolean;
  held_at: string | null;
  holding_details: string | null;
  status: "open" | "claimed" | "returned" | "archived";
  viewer_accepted: boolean;
  hidden_at: Date | null;
  reported: boolean;
  photo_file: string | null;
  created_at: Date;
  exact_lat: number | null;
  exact_lng: number | null;
  rough_lat: number | null;
  rough_lng: number | null;
}

// $1 is always the person looking.
const SELECT_POST = `
  SELECT p.*, u.display_name AS author_name, ph.file AS photo_file,
    ST_Y(p.exact_location::geometry) AS exact_lat, ST_X(p.exact_location::geometry) AS exact_lng,
    ST_Y(p.rough_location::geometry) AS rough_lat, ST_X(p.rough_location::geometry) AS rough_lng,
    EXISTS (SELECT 1 FROM claims c WHERE c.post_id = p.id AND c.claimant_id = $1 AND c.status IN ('accepted', 'returned')) AS viewer_accepted,
    EXISTS (SELECT 1 FROM reports r WHERE r.post_id = p.id) AS reported
  FROM posts p JOIN users u ON u.id = p.author_id LEFT JOIN photos ph ON ph.post_id = p.id`;

/** The only place a database row becomes a reply, so private fields are decided here. */
function present(row: PostRow, viewer: User) {
  const mine = row.author_id === viewer.id;
  // The exact spot is shared once a claim is accepted. So is the address or contact
  // in communities, while schools and offices tell everyone which desk has the item.
  const trusted = mine || row.viewer_accepted;
  const showHolding = trusted || row.group_id !== null;
  return {
    id: row.id,
    kind: row.kind,
    itemType: row.item_type,
    title: row.title,
    description: row.description,
    colour: row.colour,
    happenedOn: row.happened_on,
    // Posts reach only their own group, so an admin here is always that group's admin.
    postedBy: row.anonymous && !viewer.is_admin ? null : row.author_name,
    anonymous: row.anonymous,
    mine,
    status: row.status,
    // In communities everyone sees a warning. Elsewhere the report goes to the admin.
    reported: row.reported && (row.group_id === null || viewer.is_admin),
    hidden: row.hidden_at !== null,
    photo: row.photo_file ? `/posts/${row.id}/photo` : null,
    roughLocation: row.rough_lat === null ? null : { latitude: row.rough_lat, longitude: row.rough_lng },
    exactLocation: trusted && row.exact_lat !== null ? { latitude: row.exact_lat, longitude: row.exact_lng } : null,
    heldAt: row.held_at,
    holdingDetails: showHolding ? row.holding_details : null,
    createdAt: row.created_at.toISOString(),
  };
}

export function postRoutes(app: FastifyInstance, db: Db, photos: PhotoStore): void {
  async function findRow(id: number, viewer: User): Promise<PostRow> {
    // IS NOT DISTINCT FROM also matches NULL with NULL, which is the community space.
    const { rows } = await db.query<PostRow>(`${SELECT_POST} WHERE p.id = $2 AND p.group_id IS NOT DISTINCT FROM $3`, [viewer.id, id, viewer.group_id]);
    const post = rows[0];
    // A hidden post stays visible to its author, the admin, and someone already collecting the item.
    if (!post || (post.hidden_at && post.author_id !== viewer.id && !post.viewer_accepted && !viewer.is_admin)) throw new AppError(404, "post_not_found", "That post doesn't exist.");
    return post;
  }

  const findPost = async (id: number, viewer: User) => present(await findRow(id, viewer), viewer);

  app.post("/posts", async (request, reply) => {
    const user = await requireUser(db, request);
    const post = createBody.parse(request.body);
    await requireNotBanned(db, user.id);
    const inCommunity = user.group_id === null;

    if (!post.anonymous && !user.display_name) {
      throw new AppError(409, "name_needed", "Add your name first, or post anonymously.");
    }
    if (inCommunity && !post.location) {
      throw new AppError(400, "location_needed", "Community posts need a location.");
    }
    if (post.kind === "found") {
      if (inCommunity === (post.heldAt === "drop_off_point")) {
        throw new AppError(400, "wrong_holder", inCommunity
          ? "In a community, say whether you have the item, left it at a place, or gave it to a person."
          : "In a school or office, take the item to a drop-off point and say which one.");
      }
      if (post.heldAt !== "finder" && !post.holdingDetails) {
        throw new AppError(400, "holding_details_needed", "Say which place or person has the item.");
      }
    }

    const { latitude: lat = null, longitude: lng = null } = post.location ?? {};
    const createPost = async (client: pg.PoolClient) => {
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO posts (author_id, group_id, kind, item_type, title, description, colour, happened_on, anonymous,
           held_at, holding_details, exact_location, rough_location)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
           ST_MakePoint($12, $13)::geography, ST_MakePoint($14, $15)::geography)
         RETURNING id`,
        [
          user.id, user.group_id, post.kind, post.itemType, post.title, post.description, post.colour ?? null, post.happenedOn, post.anonymous,
          post.kind === "found" ? post.heldAt : null,
          post.kind === "found" ? (post.holdingDetails ?? null) : null,
          lng, lat, lng === null ? null : rough(lng), lat === null ? null : rough(lat),
        ],
      );
      if (post.kind === "found") await notifyAboutFound(client, rows[0]!.id);
      return rows[0]!.id;
    };
    const { photo } = post;
    const postId = photo
      ? await photos.publish(user.id, photo.id, { itemType: post.itemType, ...photo }, createPost)
      : await transaction(db, createPost);
    return reply.status(201).send(await findPost(postId, user));
  });

  app.get("/posts", async (request) => {
    const user = await requireUser(db, request);
    const query = listQuery.parse(request.query);
    if (user.group_id === null && query.latitude === undefined && !query.mine) {
      throw new AppError(400, "location_needed", "Send latitude and longitude to see community posts near you.");
    }

    const values: unknown[] = [user.id, user.group_id];
    const where = ["p.group_id IS NOT DISTINCT FROM $2"];
    const add = (condition: (placeholder: string) => string, value: unknown) => {
      values.push(value);
      where.push(condition(`$${values.length}`));
    };
    // Your own list keeps returned and archived items. Everyone else only needs the ones still out there.
    where.push(query.mine ? "p.author_id = $1" : "p.status IN ('open', 'claimed') AND p.hidden_at IS NULL");
    if (query.kind) add((p) => `p.kind = ${p}`, query.kind);
    if (query.itemType) add((p) => `p.item_type = ${p}`, query.itemType);
    if (query.before) add((p) => `p.id < ${p}`, query.before);
    if (query.latitude !== undefined) {
      values.push(query.longitude, query.latitude, query.radiusMetres);
      const n = values.length;
      where.push(`ST_DWithin(p.rough_location, ST_MakePoint($${n - 2}, $${n - 1})::geography, $${n})`);
    }

    // One extra row tells us whether there is another page.
    const { rows } = await db.query<PostRow>(
      `${SELECT_POST} WHERE ${where.join(" AND ")} ORDER BY p.id DESC LIMIT ${PAGE_SIZE + 1}`,
      values,
    );
    const page = rows.slice(0, PAGE_SIZE);
    return {
      posts: page.map((row) => present(row, user)),
      nextBefore: rows.length > PAGE_SIZE ? page.at(-1)!.id : null,
    };
  });

  app.get("/posts/:id", async (request) => {
    const user = await requireUser(db, request);
    return findPost(idParams.parse(request.params).id, user);
  });

  app.get("/posts/:id/photo", async (request, reply) => {
    const user = await requireUser(db, request);
    const { photo_file } = await findRow(idParams.parse(request.params).id, user);
    if (!photo_file) throw new AppError(404, "photo_not_found", "This post has no photo.");
    return reply.type("image/jpeg").header("cache-control", "private, max-age=3600").send(await photos.read(photo_file));
  });

  /** Possible matches for your own post, best first: found items for a lost post, and the reverse. */
  app.get("/posts/:id/matches", async (request) => {
    const user = await requireUser(db, request);
    const post = await findPost(idParams.parse(request.params).id, user);
    if (!post.mine) throw new AppError(403, "not_allowed", "You can only see matches for your own posts.");
    const [own, other] = post.kind === "lost" ? ["l", "f"] : ["f", "l"];
    const { rows } = await db.query<PostRow>(
      `${SELECT_POST}
       JOIN (SELECT ${other}.id, row_number() OVER (ORDER BY ${BEST_MATCH_FIRST}) AS rank
             FROM posts l JOIN posts f ON ${COULD_MATCH} WHERE ${own}.id = $2) m ON m.id = p.id
       ORDER BY m.rank LIMIT ${MAX_MATCHES}`,
      [user.id, post.id],
    );
    return { posts: rows.map((row) => present(row, user)) };
  });
}
