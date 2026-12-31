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

  await Promise.all([report(people[1]!, id), report(people[2]!, id)]);
  expect(await nearby(people[3]!)).toEqual([]);
  expect((await call("GET", `/posts/${id}`, people[3]!)).status).toBe(404);
  expect((await call("POST", `/posts/${id}/claims`, people[3]!, { details: "x" })).status).toBe(404);
  expect((await call("GET", `/posts/${id}`, author)).body.hidden).toBe(true);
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

  expect((await call("PATCH", "/admin/group", admin, { bansEnabled: false })).body).toEqual({ bansEnabled: false });
  await signIn({ email: "cy@acme.com" });
  await db.query("UPDATE users SET is_admin = true WHERE email = 'cy@acme.com'");
  expect((await call("PATCH", "/admin/group", await signIn({ email: "cy@acme.com" }), { bansEnabled: true })).status).toBe(409);
});
