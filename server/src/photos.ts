import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import sharp from "sharp";
import { z } from "zod";
import { requireUser } from "./auth.js";
import { transaction, type Db } from "./db.js";
import { AppError } from "./errors.js";
import { itemType } from "./input.js";
import { blurPhoto, MAX_CLEAR_SHARE, shareOf, type BlurOptions } from "./photo-blur.js";
import { stopTextFinder } from "./text-finder.js";

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_SIDE = 1600;

const fraction = z.number().min(0).max(1);
export const blurChoices = {
  softBlur: z.boolean().optional(),
  // No digits, so this can't be used to uncover an ID number.
  nameOnCard: z.string().trim().min(2).max(100).regex(/^\D+$/, "A name can't contain numbers").optional(),
  clearAreas: z
    .array(z.strictObject({ x: fraction, y: fraction, width: fraction, height: fraction }))
    .max(8)
    .refine((areas) => shareOf(areas) <= MAX_CLEAR_SHARE, "The clear areas cover too much of the card")
    .optional(),
};
const previewBody = z.strictObject({ itemType, ...blurChoices });
const photoParams = z.object({ id: z.uuid() });

const notFound = () => new AppError(404, "photo_not_found", "That photo doesn't exist. Please add it again.");

/** Keeps the photo files. The database only knows their names. */
export class PhotoStore {
  constructor(
    private readonly db: Db,
    private readonly directory: string,
  ) {}

  private file(name: string) {
    return path.join(this.directory, name);
  }

  async remove(name: string): Promise<void> {
    await rm(this.file(name), { force: true });
  }

  read(name: string): Promise<Buffer> {
    return readFile(this.file(name));
  }

  private async save(image: Buffer): Promise<string> {
    await mkdir(this.directory, { recursive: true });
    const name = `${randomUUID()}.jpg`;
    await writeFile(this.file(name), image, { mode: 0o600 });
    return name;
  }

  /** Saves an upload as this person's draft, in place of any earlier one. */
  async addDraft(ownerId: number, upload: Buffer): Promise<string> {
    let image: Buffer;
    try {
      // Turns it the right way up, and drops hidden data such as the GPS position.
      image = await sharp(upload, { limitInputPixels: 50_000_000 })
        .rotate()
        .resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: "white" })
        .jpeg({ quality: 90 })
        .toBuffer();
    } catch {
      throw new AppError(400, "bad_photo", "That photo can't be read. Please use a JPEG, PNG or WebP picture.");
    }
    const file = await this.save(image);
    const { id, old } = await transaction(this.db, async (client) => {
      const { rows: old } = await client.query<{ file: string }>("DELETE FROM photos WHERE owner_id = $1 AND post_id IS NULL RETURNING file", [ownerId]);
      const { rows } = await client.query<{ id: string }>("INSERT INTO photos (owner_id, file) VALUES ($1, $2) RETURNING id", [ownerId, file]);
      return { id: rows[0]!.id, old };
    });
    await Promise.all(old.map((row) => this.remove(row.file)));
    return id;
  }

  /** Blurs a draft without posting it. */
  async render(ownerId: number, photoId: string, options: BlurOptions) {
    const { rows } = await this.db.query<{ file: string }>("SELECT file FROM photos WHERE id = $1 AND owner_id = $2 AND post_id IS NULL", [photoId, ownerId]);
    if (!rows[0]) throw notFound();
    return blurPhoto(await this.read(rows[0].file), options);
  }

  /**
   * Adds a draft to a post while `createPost` runs, then deletes the unblurred
   * original. If anything fails, the draft stays and no finished photo is left.
   */
  async publish(ownerId: number, photoId: string, options: BlurOptions, createPost: (client: pg.PoolClient) => Promise<number>): Promise<number> {
    const file = await this.save((await this.render(ownerId, photoId, options)).image);
    try {
      const { postId, original } = await transaction(this.db, async (client) => {
        const { rows } = await client.query<{ file: string }>("SELECT file FROM photos WHERE id = $1 AND owner_id = $2 AND post_id IS NULL FOR UPDATE", [photoId, ownerId]);
        if (!rows[0]) throw notFound();
        const postId = await createPost(client);
        await client.query("UPDATE photos SET post_id = $1, file = $2, posted_at = now() WHERE id = $3", [postId, file, photoId]);
        return { postId, original: rows[0].file };
      });
      await this.remove(original);
      return postId;
    } catch (error) {
      await this.remove(file);
      throw error;
    }
  }
}

export function photoRoutes(app: FastifyInstance, db: Db, photos: PhotoStore): void {
  app.addContentTypeParser(["image/jpeg", "image/png", "image/webp"], { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  app.addHook("onClose", stopTextFinder);

  app.post(
    "/photos",
    {
      bodyLimit: MAX_BYTES,
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      // Checked before the upload is read.
      onRequest: async (request) => void (await requireUser(db, request)),
    },
    async (request, reply) => {
      const user = await requireUser(db, request);
      if (!Buffer.isBuffer(request.body)) throw new AppError(400, "bad_photo", "Send the picture itself, as JPEG, PNG or WebP.");
      return reply.status(201).send({ id: await photos.addDraft(user.id, request.body) });
    },
  );

  /** Shows the poster exactly what others will see. Send `clearAreas` back, changed or not, when posting. */
  app.post("/photos/:id/preview", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request) => {
    const user = await requireUser(db, request);
    const { image, clearAreas } = await photos.render(user.id, photoParams.parse(request.params).id, previewBody.parse(request.body));
    return { image: `data:image/jpeg;base64,${image.toString("base64")}`, clearAreas };
  });
}
