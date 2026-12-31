import { expect, test } from "vitest";
import { call, here, lost, signIn } from "./helpers.js";

const at = (metresNorth: number) => ({ ...here, latitude: here.latitude + metresNorth / 111_000 });
const found = { ...lost, kind: "found", heldAt: "finder" };
const add = async (token: string, post: object) => (await call("POST", "/posts", token, post)).body.id as number;
const notes = async (token: string) => (await call("GET", "/notifications", token)).body.notifications;

async function community() {
  return { owner: await signIn({ phone: "+15550100001" }, "Olu"), finder: await signIn({ phone: "+15550100002" }, "Dee") };
}

test("matches compare type, date and distance, with a fitting colour then the nearest first", async () => {
  const { owner, finder } = await community();
  const mine = await add(owner, { ...lost, colour: "blue", location: here });
  const red = await add(finder, { ...found, colour: "red", location: at(100) });
  const far = await add(finder, { ...found, colour: "Dark Blue", location: at(3000) });
  const near = await add(finder, { ...found, location: at(1000) });
  await add(finder, { ...found, colour: "blue", location: at(9000) }); // too far
  await add(finder, { ...found, itemType: "keys", location: here }); // another type
  await add(finder, { ...found, happenedOn: "2025-12-31", location: here }); // found before it was lost

  const ids = (await call("GET", `/posts/${mine}/matches`, owner)).body.posts.map((p: any) => p.id);
  expect(ids).toEqual([near, far, red]);
  expect((await call("GET", `/posts/${near}/matches`, finder)).body.posts.map((p: any) => p.id)).toEqual([mine]);
  expect((await call("GET", `/posts/${mine}/matches`, finder)).status).toBe(403);
});

test("the owner is notified of a new match, but not when the colour is different", async () => {
  const { owner, finder } = await community();
  const mine = await add(owner, { ...lost, colour: "blue", location: here });
  await add(finder, { ...found, colour: "red", location: here });
  expect(await notes(owner)).toEqual([]);
  const match = await add(finder, { ...found, colour: "blue", location: here });
  const [note] = await notes(owner);
  expect(note).toMatchObject({ reason: "match", postId: match, lostPostId: mine, read: false });
  expect(await notes(finder)).toEqual([]);

  await call("POST", "/notifications/read", owner, { upTo: note.id });
  expect((await notes(owner))[0].read).toBe(true);
});

test("alerts tell people about found items nearby, once each", async () => {
  const { owner, finder } = await community();
  expect((await call("POST", "/alerts", owner, { itemType: "bag" })).body.error).toBe("location_needed");
  const alert = { itemType: "bag", colour: "blue", near: { ...here, radiusMetres: 1000 } };
  const { id } = (await call("POST", "/alerts", owner, alert)).body;
  await call("POST", "/alerts", owner, { ...alert, near: { ...here, radiusMetres: 2000 } });
  expect((await call("GET", "/alerts", owner)).body.alerts[1]).toEqual({ id, ...alert });

  await add(finder, { ...found, colour: "blue", location: at(5000) });
  await add(finder, { ...lost, colour: "blue", location: here }); // lost posts don't set off alerts
  await add(finder, { ...found, colour: "blue", location: here });
  expect(await notes(owner)).toMatchObject([{ reason: "alert", lostPostId: null }]);

  expect((await call("DELETE", `/alerts/${id}`, finder)).status).toBe(404);
  expect((await call("DELETE", `/alerts/${id}`, owner)).status).toBe(204);
});

test("matches and alerts stay inside a school or office", async () => {
  const [ana, ben, cy] = await Promise.all(["ana@uni.edu", "ben@uni.edu", "cy@acme.com"].map((email) => signIn({ email }, "Name")));
  const desk = { ...found, heldAt: "drop_off_point", holdingDetails: "Library" };
  const mine = await add(ana!, lost);
  await call("POST", "/alerts", ana!, { itemType: "bag" });
  await add(cy!, desk);
  expect(await notes(ana!)).toEqual([]);
  const match = await add(ben!, desk);
  expect(await notes(ana!)).toMatchObject([{ reason: "match", postId: match }]); // one, not one per reason
  expect((await call("GET", `/posts/${mine}/matches`, ana!)).body.posts.map((p: any) => p.id)).toEqual([match]);
});
