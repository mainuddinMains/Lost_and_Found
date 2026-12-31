import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { buildApp } from "../src/app.js";
import { connect, migrate, type Db } from "../src/db.js";

// Tests make and drop their own database, so they never touch real data.
const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://lostfound:lostfound@localhost:5432/postgres";
const name = `lostfound_test_${randomBytes(4).toString("hex")}`;
let admin: Db;
export let db: Db;
export let app: FastifyInstance;
export let photoDirectory: string;
export const sent = new Map<string, string>();

beforeAll(async () => {
  photoDirectory = await mkdtemp(path.join(tmpdir(), "lostfound-photos-"));
  admin = connect(adminUrl);
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  db = connect(url.href);
  await migrate(db);
  await migrate(db); // running it again must change nothing
});

beforeEach(async () => {
  await db.query("TRUNCATE photos, reports, notifications, alerts, false_claims, messages, claims, groups, group_domains, users, sign_in_codes, sessions, posts RESTART IDENTITY CASCADE");
  await db.query("INSERT INTO groups (name, kind, bans_enabled) VALUES ('Uni', 'school', true), ('Acme', 'office', false)");
  await db.query("INSERT INTO group_domains VALUES ('uni.edu', 1), ('acme.com', 2)");
  sent.clear();
  await app?.close();
  app = await buildApp({ db, photoDirectory, sender: { send: async (to, code) => void sent.set(to.address, code) } });
});

afterAll(async () => {
  await app?.close();
  await db?.end();
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.end();
  await rm(photoDirectory, { recursive: true, force: true });
});

export async function call(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, token?: string, payload?: object) {
  const response = await app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: response.statusCode, body: response.body ? response.json() : null };
}

export async function signIn(contact: { email: string } | { phone: string }, displayName?: string): Promise<string> {
  await call("POST", "/auth/request-code", undefined, contact);
  const code = sent.get(Object.values(contact)[0]!);
  const { body } = await call("POST", "/auth/verify", undefined, { ...contact, code });
  if (displayName) await call("PATCH", "/me", body.token, { displayName });
  return body.token;
}

export const lost = { kind: "lost", itemType: "bag", title: "Blue backpack", description: "Has a red zip", happenedOn: "2026-01-02" };
export const here = { latitude: 40.712776, longitude: -74.005974 };
