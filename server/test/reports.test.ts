import { expect, test } from "vitest";
import { call, db, here, lost, signIn } from "./helpers.js";

const report = (token: string, id: number) => call("POST", `/posts/${id}/reports`, token, { reason: "Fake" });
const nearby = async (token: string) => (await call("GET", `/posts?latitude=${here.latitude}&longitude=${here.longitude}`, token)).body.posts;

async function school() {
  const admin = await signIn({ email: "boss@uni.edu" }, "Boss");
  await db.query("UPDATE users SET is_admin = true WHERE email = 'boss@uni.edu'");
  return { admin, author: await signIn({ email: "ana@uni.edu" }, "Ana"), student: await signIn({ email: "ben@uni.edu" }, "Ben") };
}

test("in a community, one report warns and three different people hide the post", async () => {
  const author = await signIn({ phone: "+15550100000" }, "Dee");
  const people = await Promise.all([1, 2, 3, 4].map((n) => signIn({ phone: `+1555010000${n}` })));
  const { id } = (await call("POST", "/posts", author, { ...lost, location: here })).body;

  expect((await report(author, id)).status).toBe(403);
  for (let i = 0; i < 3; i++) await report(people[0]!, id); // the same person counts once
  expect((await nearby(people[3]!))[0]).toMatchObject({ id, reported: true });

  const { id: claim } = (await call("POST", `/posts/${id}/claims`, people[3]!, { details: "I found it" })).body;
  await report(people[1]!, id);
  expect(await nearby(people[3]!)).toHaveLength(1); // two people aren't enough
  await report(people[2]!, id);
  expect(await nearby(people[3]!)).toEqual([]);
  expect((await call("GET", `/posts/${id}`, people[3]!)).status).toBe(404);
  expect((await call("POST", `/posts/${id}/claims`, people[3]!, { details: "x" })).status).toBe(404);
  expect((await call("GET", `/posts/${id}`, author)).body.hidden).toBe(true);

  // Claims still waiting can be turned down, but no longer accepted.
  expect((await call("POST", `/claims/${claim}/accept`, author)).body.error).toBe("post_hidden");
  expect((await call("POST", `/claims/${claim}/reject`, author, { reason: "honest_mistake" })).status).toBe(200);
});

test("in a school, reports go to the admin, who removes or clears them", async () => {
  const { admin, author, student } = await school();
  const make = async () => (await call("POST", "/posts", author, { ...lost, anonymous: true })).body.id;
  const [fake, fine] = [await make(), await make()];
  await report(student, fake);
  await report(student, fine);

  expect((await call("GET", `/posts/${fake}`, student)).body).toMatchObject({ reported: false, postedBy: null });
  expect((await call("GET", `/posts/${fake}`, admin)).body).toMatchObject({ reported: true, postedBy: "Ana" });
  expect((await call("GET", "/admin/reports", admin)).body.posts).toHaveLength(2);

  await call("POST", `/admin/posts/${fake}/remove`, admin);
  await call("POST", `/admin/posts/${fine}/dismiss-reports`, admin);
  expect((await call("GET", "/admin/reports", admin)).body.posts).toEqual([]);
  expect((await call("GET", "/posts", student)).body.posts.map((p: any) => p.id)).toEqual([fine]);
});

test("admin actions are for admins, and only in their own group", async () => {
  const { admin, student } = await school();
  const worker = await signIn({ email: "cy@acme.com" }, "Cy");
  const { id } = (await call("POST", "/posts", worker, lost)).body;
  expect((await call("POST", `/admin/posts/${id}/remove`, admin)).status).toBe(404);
  await report(await signIn({ email: "di@acme.com" }), id);
  await call("POST", `/admin/posts/${id}/dismiss-reports`, admin);
  expect((await db.query("SELECT 1 FROM reports")).rowCount).toBe(1);
  for (const [method, url] of [["GET", "/admin/reports"], ["POST", `/admin/posts/${id}/remove`], ["PATCH", "/admin/group"], ["GET", "/admin/false-claims"], ["DELETE", "/admin/false-claims/1"]] as const) {
    expect((await call(method, url, student)).status).toBe(403);
  }
});

test("a school's admin can turn bans off, and undo a false claim", async () => {
  const { admin, author, student } = await school();
  const { id: post } = (await call("POST", "/posts", author, { ...lost, kind: "found", heldAt: "drop_off_point", holdingDetails: "Library" })).body;
  const { id: claim } = (await call("POST", `/posts/${post}/claims`, student, { details: "Mine" })).body;
  await call("POST", `/claims/${claim}/reject`, author, { reason: "scam" });

  const { falseClaims } = (await call("GET", "/admin/false-claims", admin)).body;
  expect(falseClaims).toMatchObject([{ name: "Ben", bannedUntil: null }]);
  expect((await call("DELETE", `/admin/false-claims/${falseClaims[0].id}`, admin)).status).toBe(204);
  expect((await call("GET", "/me", student)).body.falseClaims).toBe(0);

  expect((await call("PATCH", "/admin/group", admin, { bansEnabled: false })).body).toMatchObject({ bansEnabled: false });
  await signIn({ email: "cy@acme.com" });
  await db.query("UPDATE users SET is_admin = true WHERE email = 'cy@acme.com'");
  expect((await call("PATCH", "/admin/group", await signIn({ email: "cy@acme.com" }), { bansEnabled: true })).status).toBe(409);
});

test("undoing a false claim moves later ones down a step", async () => {
  const { admin, student } = await school();
  await db.query(`INSERT INTO false_claims (user_id, banned_until)
    SELECT id, until FROM users, (VALUES (1, NULL), (2, now() + interval '15 days'), (3, now() + interval '1 month')) v (n, until)
    WHERE email = 'ben@uni.edu' ORDER BY n`);
  const days = async () => {
    const { falseClaims } = (await call("GET", "/admin/false-claims", admin)).body;
    return falseClaims.map((f: any) => f.bannedUntil && Math.round((Date.parse(f.bannedUntil) - Date.now()) / 86_400_000));
  };
  const { falseClaims } = (await call("GET", "/admin/false-claims", admin)).body;
  await call("DELETE", `/admin/false-claims/${falseClaims[2].id}`, admin);
  expect(await days()).toEqual([15, null]);
  await call("DELETE", `/admin/false-claims/${falseClaims[1].id}`, admin);
  expect(await days()).toEqual([null]);
  expect((await call("GET", "/me", student)).body).toMatchObject({ falseClaims: 1, bannedUntil: null });
});

test("the false-claim list comes in pages", async () => {
  const { admin } = await school();
  await db.query("INSERT INTO false_claims (user_id) SELECT id FROM users, generate_series(1, 101) WHERE email = 'ben@uni.edu'");
  const first = (await call("GET", "/admin/false-claims", admin)).body;
  expect(first.falseClaims).toHaveLength(100);
  const second = (await call("GET", `/admin/false-claims?before=${first.nextBefore}`, admin)).body;
  expect(second).toMatchObject({ falseClaims: [{ name: "Ben" }], nextBefore: null });
});
