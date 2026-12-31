import { expect, test } from "vitest";
import { call, db, here, lost, sent, signIn } from "./helpers.js";

test("health check answers", async () => {
  expect(await call("GET", "/health")).toEqual({ status: 200, body: { status: "ok" } });
});

test("a school email joins that school, and signing in again keeps the account", async () => {
  const token = await signIn({ email: "ana@uni.edu" }, "Ana");
  expect((await call("GET", "/me", token)).body).toEqual({ displayName: "Ana", email: "ana@uni.edu", phone: null, group: "Uni", isAdmin: false, falseClaims: 0, bannedUntil: null });
  const again = await signIn({ email: "ana@uni.edu" });
  expect((await call("GET", "/me", again)).body.displayName).toBe("Ana");
});

test("emails outside a known school or office are refused", async () => {
  for (const email of ["a@gmail.com", "a@fake-uni.edu", "a@x.uni.edu"]) {
    expect((await call("POST", "/auth/request-code", undefined, { email })).body.error).toBe("unknown_domain");
  }
});

test("phone numbers are tidied and must include the country code", async () => {
  await call("POST", "/auth/request-code", undefined, { phone: "+1 (555) 010-1234" });
  expect(sent.has("+15550101234")).toBe(true);
  expect((await call("POST", "/auth/request-code", undefined, { phone: "5550101234" })).status).toBe(400);
});

test("a code works once, and five wrong guesses lock it", async () => {
  const phone = "+15550101234";
  await signIn({ phone });
  expect((await call("POST", "/auth/verify", undefined, { phone, code: sent.get(phone) })).status).toBe(401);

  await call("POST", "/auth/request-code", undefined, { phone });
  const code = sent.get(phone)!;
  const wrong = code === "000000" ? "111111" : "000000";
  await Promise.all(Array.from({ length: 5 }, () => call("POST", "/auth/verify", undefined, { phone, code: wrong })));
  expect((await call("POST", "/auth/verify", undefined, { phone, code })).status).toBe(401);
});

test("expired codes and expired sessions stop working", async () => {
  const phone = "+15550101234";
  const token = await signIn({ phone });
  await db.query("UPDATE sessions SET expires_at = now()");
  expect((await call("GET", "/me", token)).status).toBe(401);

  await call("POST", "/auth/request-code", undefined, { phone });
  await db.query("UPDATE sign_in_codes SET expires_at = now()");
  expect((await call("POST", "/auth/verify", undefined, { phone, code: sent.get(phone) })).status).toBe(401);
});

test("only five codes an hour are sent to one number", async () => {
  const results = await Promise.all(Array.from({ length: 7 }, () => call("POST", "/auth/request-code", undefined, { phone: "+15550101234" })));
  expect(results.filter((r) => r.status === 202)).toHaveLength(5);
  expect(results.filter((r) => r.status === 429)).toHaveLength(2);
});

test("signing out ends the session", async () => {
  const token = await signIn({ phone: "+15550101234" });
  expect((await call("POST", "/auth/sign-out", token)).status).toBe(204);
  expect((await call("GET", "/me", token)).status).toBe(401);
});

test("posts need sign-in, and a name unless anonymous", async () => {
  expect((await call("POST", "/posts", undefined, lost)).status).toBe(401);
  expect((await call("GET", "/posts")).status).toBe(401);
  const token = await signIn({ email: "ana@uni.edu" });
  expect((await call("POST", "/posts", token, lost)).body.error).toBe("name_needed");
  expect((await call("POST", "/posts", token, { ...lost, anonymous: true })).status).toBe(201);
});

test("each school or office, and the community, sees only its own posts", async () => {
  const uni = await signIn({ email: "ana@uni.edu" }, "Ana");
  const classmate = await signIn({ email: "ben@uni.edu" });
  const acme = await signIn({ email: "cy@acme.com" });
  const community = await signIn({ phone: "+15550101234" });
  const { body: post } = await call("POST", "/posts", uni, { ...lost, location: here });

  expect((await call("GET", `/posts/${post.id}`, classmate)).body).toMatchObject({ title: "Blue backpack", postedBy: "Ana", mine: false, happenedOn: "2026-01-02" });
  expect((await call("GET", "/posts", classmate)).body.posts).toHaveLength(1);
  for (const outsider of [acme, community]) {
    expect((await call("GET", `/posts/${post.id}`, outsider)).status).toBe(404);
    expect((await call("GET", `/posts?latitude=${here.latitude}&longitude=${here.longitude}`, outsider)).body.posts).toEqual([]);
  }
});

test("other people never see an anonymous name, the exact spot or the community contact", async () => {
  const finder = await signIn({ phone: "+15550101234" }, "Dee");
  const other = await signIn({ phone: "+15550105678" });
  const { body: mine } = await call("POST", "/posts", finder, {
    ...lost, kind: "found", heldAt: "place", holdingDetails: "Corner Shop, 5 Main St", location: here, anonymous: true,
  });
  expect(mine).toMatchObject({ exactLocation: here, holdingDetails: "Corner Shop, 5 Main St", mine: true });

  const { body: seen } = await call("GET", `/posts/${mine.id}`, other);
  expect(seen).toMatchObject({ postedBy: null, exactLocation: null, holdingDetails: null, heldAt: "place" });
  expect(seen.roughLocation).toEqual({ latitude: 40.7125, longitude: -74.005 });
  expect(JSON.stringify(seen)).not.toMatch(/Dee|Main St|40\.712776/);
});

test("community search follows the chosen distance", async () => {
  const token = await signIn({ phone: "+15550101234" }, "Dee");
  await call("POST", "/posts", token, { ...lost, location: here });
  const search = async (radius: number) =>
    // About 2.2 km north of the post.
    (await call("GET", `/posts?latitude=${here.latitude + 0.02}&longitude=${here.longitude}&radiusMetres=${radius}`, token)).body.posts.length;
  expect(await search(1000)).toBe(0);
  expect(await search(3000)).toBe(1);
  expect((await call("GET", "/posts", token)).body.error).toBe("location_needed");
});

test("found items must say where they are", async () => {
  const school = await signIn({ email: "ana@uni.edu" }, "Ana");
  const community = await signIn({ phone: "+15550101234" }, "Dee");
  const found = { ...lost, kind: "found", location: here };
  expect((await call("POST", "/posts", school, found)).body.error).toBe("invalid_input");
  expect((await call("POST", "/posts", school, { ...found, heldAt: "finder" })).body.error).toBe("wrong_holder");
  expect((await call("POST", "/posts", school, { ...found, heldAt: "drop_off_point" })).body.error).toBe("holding_details_needed");
  expect((await call("POST", "/posts", school, { ...found, heldAt: "drop_off_point", holdingDetails: "Library desk" })).status).toBe(201);
  expect((await call("POST", "/posts", community, { ...found, heldAt: "drop_off_point", holdingDetails: "x" })).body.error).toBe("wrong_holder");
  expect((await call("POST", "/posts", community, { ...found, heldAt: "finder" })).status).toBe(201);
});

test("long lists come in pages, and can be filtered", async () => {
  const token = await signIn({ email: "ana@uni.edu" }, "Ana");
  for (let i = 0; i < 31; i++) await call("POST", "/posts", token, { ...lost, itemType: i === 0 ? "keys" : "bag" });
  const first = (await call("GET", "/posts", token)).body;
  expect(first.posts).toHaveLength(30);
  const second = (await call("GET", `/posts?before=${first.nextBefore}`, token)).body;
  expect(second.posts).toHaveLength(1);
  expect(second.nextBefore).toBeNull();
  expect((await call("GET", "/posts?itemType=keys", token)).body.posts).toHaveLength(1);
  expect((await call("GET", "/posts?kind=found", token)).body.posts).toHaveLength(0);
});
