import { createHash, randomBytes, randomInt } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { banStatus } from "./bans.js";
import type { CodeSender } from "./code-sender.js";
import { transaction, type Db } from "./db.js";
import { AppError } from "./errors.js";

const CODE_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const MAX_CODES_PER_HOUR = 5;
const SESSION_DAYS = 90;

export interface User {
  id: number;
  display_name: string | null;
  email: string | null;
  phone: string | null;
  group_id: number | null;
  group_name: string | null;
  is_admin: boolean;
}

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const phone = z
  .string()
  .transform((value) => value.replace(/[\s().-]/g, ""))
  .pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, "Use the full number with country code, such as +1 555 010 1234"));

const contactBody = z.union([z.strictObject({ email }), z.strictObject({ phone })]);
const verifyBody = z.union([
  z.strictObject({ email, code: z.string().trim() }),
  z.strictObject({ phone, code: z.string().trim() }),
]);
const profileBody = z.strictObject({ displayName: z.string().trim().min(1).max(60) });

const sha256 = (value: string) => createHash("sha256").update(value).digest();
const hashCode = (contact: string, code: string) => sha256(`${contact}:${code}`);

async function findGroupId(db: Pick<Db, "query">, address: string): Promise<number> {
  const domain = address.slice(address.lastIndexOf("@") + 1);
  const { rows } = await db.query<{ group_id: number }>("SELECT group_id FROM group_domains WHERE domain = $1", [domain]);
  if (!rows[0]) {
    throw new AppError(403, "unknown_domain", `No school or office is set up for ${domain}. To join a community, use your phone number.`);
  }
  return rows[0].group_id;
}

function readToken(request: FastifyRequest): string | undefined {
  return /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
}

/** Returns the signed-in person, or stops the request with a 401. */
export async function requireUser(db: Db, request: FastifyRequest): Promise<User> {
  const token = readToken(request);
  if (token) {
    const { rows } = await db.query<User>(
      `SELECT u.id, u.display_name, u.email, u.phone, u.group_id, u.is_admin, g.name AS group_name
       FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN groups g ON g.id = u.group_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [sha256(token)],
    );
    if (rows[0]) return rows[0];
  }
  throw new AppError(401, "not_signed_in", "Please sign in first.");
}

const profile = (user: User) => ({
  displayName: user.display_name,
  email: user.email,
  phone: user.phone,
  group: user.group_name,
  isAdmin: user.is_admin,
});

export function authRoutes(app: FastifyInstance, db: Db, sender: CodeSender): void {
  const limit = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

  app.post("/auth/request-code", limit, async (request, reply) => {
    const body = contactBody.parse(request.body);
    const channel = "email" in body ? "email" : "phone";
    const contact = "email" in body ? body.email : body.phone;
    if (channel === "email") await findGroupId(db, contact);

    const code = randomInt(1_000_000).toString().padStart(6, "0");
    await transaction(db, async (client) => {
      // One request at a time per contact, so the hourly limit can't be raced.
      await client.query("SELECT pg_advisory_xact_lock(727002, hashtext($1))", [contact]);
      await client.query("DELETE FROM sign_in_codes WHERE created_at < now() - interval '1 day'");
      const { rows } = await client.query<{ count: number }>(
        "SELECT count(*) FROM sign_in_codes WHERE contact = $1 AND created_at > now() - interval '1 hour'",
        [contact],
      );
      if (rows[0]!.count >= MAX_CODES_PER_HOUR) {
        throw new AppError(429, "too_many_codes", "Too many codes requested. Please try again in an hour.");
      }
      await client.query(
        "INSERT INTO sign_in_codes (contact, code_hash, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))",
        [contact, hashCode(contact, code), CODE_MINUTES],
      );
    });
    await sender.send({ channel, address: contact }, code);
    return reply.status(202).send({ expiresInMinutes: CODE_MINUTES });
  });

  // Signs in, creating the account the first time.
  app.post("/auth/verify", limit, async (request) => {
    const body = verifyBody.parse(request.body);
    const contact = "email" in body ? body.email : body.phone;

    // Every try counts, and only the newest code works. Counting and reading in
    // one statement means parallel guesses can't get extra attempts.
    const { rows: codes } = await db.query<{ id: number; code_hash: Buffer }>(
      `UPDATE sign_in_codes SET attempts = attempts + 1
       WHERE id = (SELECT id FROM sign_in_codes WHERE contact = $1 ORDER BY id DESC LIMIT 1)
         AND used_at IS NULL AND expires_at > now() AND attempts < $2
       RETURNING id, code_hash`,
      [contact, MAX_ATTEMPTS],
    );
    const wrong = new AppError(401, "wrong_code", "That code is wrong or has expired.");
    if (!codes[0]?.code_hash.equals(hashCode(contact, body.code))) throw wrong;
    const codeId = codes[0].id;

    const token = randomBytes(32).toString("base64url");
    const isNewUser = await transaction(db, async (client) => {
      const used = await client.query("UPDATE sign_in_codes SET used_at = now() WHERE id = $1 AND used_at IS NULL", [codeId]);
      if (used.rowCount === 0) throw wrong;

      const column = "email" in body ? "email" : "phone";
      const groupId = "email" in body ? await findGroupId(client, contact) : null;
      const created = await client.query(
        `INSERT INTO users (${column}, group_id) VALUES ($1, $2) ON CONFLICT (${column}) DO NOTHING`,
        [contact, groupId],
      );
      await client.query(
        `INSERT INTO sessions (token_hash, user_id, expires_at)
         SELECT $1, id, now() + make_interval(days => $2) FROM users WHERE ${column} = $3`,
        [sha256(token), SESSION_DAYS, contact],
      );
      return created.rowCount === 1;
    });
    return { token, isNewUser };
  });

  app.post("/auth/sign-out", async (request, reply) => {
    await requireUser(db, request);
    await db.query("DELETE FROM sessions WHERE token_hash = $1", [sha256(readToken(request)!)]);
    return reply.status(204).send();
  });

  app.get("/me", async (request) => {
    const user = await requireUser(db, request);
    return { ...profile(user), ...(await banStatus(db, user.id)) };
  });

  app.patch("/me", async (request) => {
    const user = await requireUser(db, request);
    const { displayName } = profileBody.parse(request.body);
    await db.query("UPDATE users SET display_name = $1 WHERE id = $2", [displayName, user.id]);
    return { ...profile({ ...user, display_name: displayName }), ...(await banStatus(db, user.id)) };
  });
}
