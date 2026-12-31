import { readdir } from "node:fs/promises";
import sharp from "sharp";
import { expect, test } from "vitest";
import { cleanUp } from "../src/clean-up.js";
import { PhotoStore } from "../src/photos.js";
import { app, call, db, here, lost, photoDirectory, signIn } from "./helpers.js";

const clean = () => cleanUp(db, new PhotoStore(db, photoDirectory));
const age = (table: string, days: number, id?: number) =>
  db.query(`UPDATE ${table} SET created_at = now() - make_interval(days => $1) WHERE $2::bigint IS NULL OR id::text = $2::text`, [days, id ?? null]);
const count = async (table: string) => (await db.query(`SELECT 1 FROM ${table}`)).rowCount;
const nearby = async (token: string) => (await call("GET", `/posts?latitude=${here.latitude}&longitude=${here.longitude}`, token)).body.posts;
const found = { ...lost, kind: "found", heldAt: "finder", location: here };

async function upload(token: string): Promise<string> {
  const payload = await sharp({ create: { width: 40, height: 40, channels: 3, background: "red" } }).jpeg().toBuffer();
  return (await app.inject({ method: "POST", url: "/photos", payload, headers: { authorization: `Bearer ${token}`, "content-type": "image/jpeg" } })).json().id;
}
const make = async (token: string, extra: object = {}) => (await call("POST", "/posts", token, { ...found, ...extra })).body.id as number;
const claim = async (token: string, postId: number) => (await call("POST", `/posts/${postId}/claims`, token, { details: "Mine" })).body.id as number;
const community = async () => ({ finder: await signIn({ phone: "+15550100001" }, "Dee"), owner: await signIn({ phone: "+15550100002" }, "Ed") });

async function school() {
  const admin = await signIn({ email: "boss@uni.edu" }, "Boss");
  await db.query("UPDATE users SET is_admin = true WHERE email = 'boss@uni.edu'");
  return { admin, student: await signIn({ email: "ben@uni.edu" }, "Ben") };
}

test("an unclaimed post is archived after 30 days, and only its author still lists it", async () => {
  const { finder, owner } = await community();
  const [old, recent] = [await make(finder), await make(finder)];
  await age("posts", 31, old);
  await age("posts", 29, recent);
  await clean();
  expect((await nearby(owner)).map((p: any) => p.id)).toEqual([recent]);
  expect((await call("GET", "/posts?mine=true", finder)).body.posts.map((p: any) => p.status)).toEqual(["open", "archived"]);
  expect((await call("POST", `/posts/${old}/claims`, owner, { details: "Mine" })).body.error).toBe("post_archived");
});

test("claims made in time survive archiving, and agreed handovers are left alone", async () => {
  const { finder, owner } = await community();
  const [waiting, agreed] = [await make(finder), await make(finder)];
  const [first, second] = [await claim(owner, waiting), await claim(owner, agreed)];
  await call("POST", `/claims/${second}/accept`, finder);
  await age("posts", 31);
  await clean();
  expect((await call("GET", `/posts/${agreed}`, finder)).body.status).toBe("claimed");
  expect((await call("GET", `/posts/${waiting}`, finder)).body.status).toBe("archived");
  expect((await call("POST", `/claims/${first}/accept`, finder)).body.status).toBe("accepted");
});

test("photos go after 30 days, file and all, and forgotten drafts after a day", async () => {
  const { finder, owner } = await community();
  const old = await make(finder, { photo: { id: await upload(finder) } });
  const recent = await make(finder, { photo: { id: await upload(finder) } });
  await upload(finder);
  await upload(owner);
  await age("posts", 31, old);
  await db.query("UPDATE photos SET created_at = now() - interval '2 days' WHERE post_id IS NULL AND owner_id = 1");
  await clean();
  expect((await call("GET", `/posts/${old}`, finder)).body).toMatchObject({ photo: null, description: "Has a red zip" });
  expect((await call("GET", `/posts/${recent}`, finder)).body.photo).not.toBeNull();
  expect(await count("photos")).toBe(2); // the recent post's, and the other person's new draft
  const { rows } = await db.query("SELECT file FROM photos");
  const files = await readdir(photoDirectory);
  for (const { file } of rows) expect(files).toContain(file);
  expect(files).toHaveLength(2);
});

test("posts and chats go after a year, but false claims are remembered for two", async () => {
  const { finder, owner } = await community();
  const [old, recent] = [await make(finder, { photo: { id: await upload(finder) } }), await make(finder)];
  const accepted = await claim(owner, old);
  await call("POST", `/claims/${accepted}/accept`, finder);
  await call("POST", `/claims/${accepted}/messages`, owner, { body: "Hello" });
  const scammer = await signIn({ phone: "+15550100003" });
  const post = await make(finder);
  await call("POST", `/claims/${await claim(scammer, post)}/reject`, finder, { reason: "scam" });

  await age("posts", 364);
  await clean();
  expect([await count("posts"), await count("messages")]).toEqual([3, 1]);

  await age("posts", 366, old);
  await age("posts", 366, post);
  await clean();
  expect((await call("GET", "/posts?mine=true", finder)).body.posts.map((p: any) => p.id)).toEqual([recent]);
  expect([await count("claims"), await count("messages"), await count("photos")]).toEqual([0, 0, 0]);
  expect((await call("GET", "/me", scammer)).body.falseClaims).toBe(1);

  await db.query("UPDATE false_claims SET created_at = now() - interval '2 years 1 day'");
  await clean();
  expect(await count("false_claims")).toBe(0);
});

test("an old false claim stays while a later ban is still running", async () => {
  await signIn({ phone: "+15550100001" });
  await db.query("INSERT INTO false_claims (user_id, created_at, banned_until) VALUES (1, now() - interval '2 years 1 day', NULL), (1, now() - interval '3 days', now() + interval '12 days')");
  await clean();
  expect(await count("false_claims")).toBe(2);
  await db.query("UPDATE false_claims SET banned_until = now() - interval '1 day' WHERE banned_until IS NOT NULL");
  await clean();
  expect(await count("false_claims")).toBe(1);
});

test("expired sessions are removed, and current ones kept", async () => {
  const token = await signIn({ phone: "+15550100001" });
  await signIn({ phone: "+15550100002" });
  await db.query("UPDATE sessions SET expires_at = now() - interval '1 hour' WHERE user_id = 2");
  await clean();
  expect(await count("sessions")).toBe(1);
  expect((await call("GET", "/me", token)).status).toBe(200);
});

test("a school's admin sets its own limits, which change nothing elsewhere", async () => {
  const { admin, student } = await school();
  const worker = await signIn({ email: "cy@acme.com" }, "Cy");
  expect((await call("GET", "/admin/group", admin)).body).toEqual({ bansEnabled: true, archiveAfterDays: 30, keepPhotosDays: 30, keepPostsDays: 365 });
  expect((await call("PATCH", "/admin/group", admin, { archiveAfterDays: 60, keepPostsDays: 90 })).body).toEqual({ bansEnabled: true, archiveAfterDays: 60, keepPhotosDays: 30, keepPostsDays: 90 });

  for (const token of [student, worker]) await call("POST", "/posts", token, lost);
  await age("posts", 45);
  await clean();
  const status = async (token: string) => (await call("GET", "/posts?mine=true", token)).body.posts.map((p: any) => p.status);
  expect([await status(student), await status(worker)]).toEqual([["open"], ["archived"]]);
  await age("posts", 91);
  await clean();
  expect([await status(student), await status(worker)]).toEqual([[], ["archived"]]);

  for (const bad of [{}, { archiveAfterDays: 1 }, { keepPostsDays: 0 }, { keepPhotosDays: 1.5 }]) {
    expect((await call("PATCH", "/admin/group", admin, bad)).status).toBe(400);
  }
  expect((await call("GET", "/admin/group", student)).status).toBe(403);
  expect((await call("PATCH", "/admin/group", student, { keepPostsDays: 30 })).status).toBe(403);
});

test("turning a school's bans off pauses bans already given", async () => {
  const { admin, student } = await school();
  await db.query("INSERT INTO false_claims (user_id, banned_until) VALUES (2, now() + interval '5 days')");
  const tryPost = async () => (await call("POST", "/posts", student, lost)).status;
  expect(await tryPost()).toBe(403);
  await call("PATCH", "/admin/group", admin, { bansEnabled: false });
  expect(await tryPost()).toBe(201);
  expect((await call("GET", "/me", student)).body).toMatchObject({ bannedUntil: null, falseClaims: 1 });
  await call("PATCH", "/admin/group", admin, { bansEnabled: true });
  expect(await tryPost()).toBe(403);
});
