import { expect, test } from "vitest";
import { call, db, here, lost, signIn } from "./helpers.js";

const found = { ...lost, kind: "found", heldAt: "place", holdingDetails: "Corner Shop, 5 Main St", location: here };
const proof = { details: "There is a green notebook inside" };

async function community() {
  return {
    finder: await signIn({ phone: "+15550100001" }, "Dee"),
    owner: await signIn({ phone: "+15550100002" }, "Olu"),
    other: await signIn({ phone: "+15550100003" }, "Pat"),
  };
}
const makePost = async (token: string, post: object = found) => (await call("POST", "/posts", token, post)).body.id as number;
const claim = async (token: string, postId: number) => (await call("POST", `/posts/${postId}/claims`, token, proof)).body.id as number;
const act = (token: string, id: number, action: string, body?: object) => call("POST", `/claims/${id}/${action}`, token, body);
const reject = (token: string, id: number, reason: "honest_mistake" | "scam") => act(token, id, "reject", { reason });

test("the whole way back: claim, accept, chat, both confirm, thank you", async () => {
  const { finder, owner, other } = await community();
  const post = await makePost(finder);
  const mine = await claim(owner, post);
  const rival = await claim(other, post);

  expect((await call("GET", `/posts/${post}`, owner)).body).toMatchObject({ exactLocation: null, holdingDetails: null });
  expect((await call("POST", `/claims/${mine}/messages`, owner, { body: "Hi" })).status).toBe(409);

  expect((await act(finder, mine, "accept")).body).toMatchObject({ status: "accepted", role: "author", otherPerson: { name: "Olu" } });
  expect((await call("GET", `/posts/${post}`, owner)).body).toMatchObject({ exactLocation: here, holdingDetails: "Corner Shop, 5 Main St", status: "claimed" });
  expect((await call("GET", `/posts/${post}`, other)).body).toMatchObject({ exactLocation: null, holdingDetails: null });

  await call("POST", `/claims/${mine}/messages`, owner, { body: "Can we meet at 5?" });
  const { body: reply } = await call("POST", `/claims/${mine}/messages`, finder, { body: "Yes" });
  const chat = (await call("GET", `/claims/${mine}/messages`, owner)).body;
  expect(chat.messages.map((m: any) => [m.mine, m.body])).toEqual([[true, "Can we meet at 5?"], [false, "Yes"]]);
  expect((await call("GET", `/claims/${mine}/messages?after=${reply.id}`, owner)).body.messages).toEqual([]);

  expect((await act(finder, mine, "confirm-return")).body.status).toBe("accepted");
  expect((await act(finder, mine, "confirm-return")).body.status).toBe("accepted"); // confirming twice isn't both people
  expect((await call("PUT", `/claims/${mine}/thank-you`, owner, { note: "Thanks!" })).status).toBe(409);
  expect((await act(owner, mine, "confirm-return")).body.status).toBe("returned");
  expect((await call("PUT", `/claims/${mine}/thank-you`, finder, { note: "Me" })).status).toBe(403);
  await call("PUT", `/claims/${mine}/thank-you`, owner, { note: "Thanks!" });
  expect((await call("GET", `/claims/${mine}`, finder)).body.thankYou).toBe("Thanks!");

  // The other claim ends without counting against anyone, and the post leaves the public list.
  expect((await call("GET", `/claims/${rival}`, other)).body.status).toBe("closed");
  expect((await call("GET", "/me", other)).body.falseClaims).toBe(0);
  expect((await call("GET", `/posts?latitude=${here.latitude}&longitude=${here.longitude}`, other)).body.posts).toEqual([]);
  expect((await call("GET", "/posts?mine=true", finder)).body.posts).toMatchObject([{ id: post, status: "returned" }]);
});

test("outsiders can't see or touch a claim", async () => {
  const { finder, owner, other } = await community();
  const student = await signIn({ email: "ana@uni.edu" });
  const post = await makePost(finder);
  const id = await claim(owner, post);
  expect((await call("GET", `/claims/${id}`, other)).status).toBe(404);
  expect((await call("GET", `/claims/${id}/messages`, other)).status).toBe(404);
  for (const action of ["accept", "reject", "cancel", "confirm-return"]) expect((await act(other, id, action, action === "reject" ? { reason: "scam" } : undefined)).status).toBe(404);
  expect((await act(owner, id, "accept")).status).toBe(403);
  expect((await call("POST", `/posts/${post}/claims`, student, proof)).status).toBe(404);
  expect((await call("POST", `/posts/${post}/claims`, finder, proof)).status).toBe(403);
  expect((await call("GET", "/claims", other)).body.claims).toEqual([]);
  expect((await call("GET", "/claims", finder)).body.claims).toHaveLength(1);
});

test("only one claim can be accepted, even at the same moment, and it can be called off", async () => {
  const { finder, owner, other } = await community();
  const post = await makePost(finder);
  const [a, b] = [await claim(owner, post), await claim(other, post)];
  const results = await Promise.all([act(finder, a, "accept"), act(finder, b, "accept")]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);

  const [accepted, waiting] = results[0]!.status === 200 ? [a, b] : [b, a];
  expect((await act(finder, waiting, "cancel")).status).toBe(403);
  await act(finder, accepted, "cancel");
  expect((await act(finder, waiting, "accept")).status).toBe(200);
});

test("a person gets one try per post, unless they withdraw it", async () => {
  const { finder, owner } = await community();
  const post = await makePost(finder);
  const id = await claim(owner, post);
  expect((await call("POST", `/posts/${post}/claims`, owner, proof)).body.error).toBe("already_tried");
  await act(owner, id, "cancel");
  const again = await claim(owner, post);
  await reject(finder, again, "honest_mistake");
  expect((await call("POST", `/posts/${post}/claims`, owner, proof)).body.error).toBe("already_tried");
});

test("false claims lead to a warning, 15 days, a month, then 2 and 3 months", async () => {
  const { finder, owner } = await community();
  const days: (number | null)[] = [];
  for (let i = 0; i < 6; i++) {
    const id = await claim(owner, await makePost(finder));
    await reject(finder, id, "scam");
    const { falseClaims, bannedUntil } = (await call("GET", "/me", owner)).body;
    expect(falseClaims).toBe(i + 1);
    days.push(bannedUntil && Math.round((Date.parse(bannedUntil) - Date.now()) / 86_400_000));
    if (bannedUntil) {
      expect((await call("POST", "/posts", owner, { ...lost, location: here })).body.error).toBe("banned");
      expect((await call("POST", `/posts/${await makePost(finder)}/claims`, owner, proof)).body.error).toBe("banned");
    }
    await db.query("UPDATE false_claims SET banned_until = now() WHERE banned_until IS NOT NULL"); // serve the ban
  }
  expect(days.slice(0, 2)).toEqual([null, 15]);
  for (const [i, low, high] of [[2, 28, 31], [3, 59, 62], [4, 89, 92], [5, 89, 92]] as const) {
    expect(days[i]).toBeGreaterThanOrEqual(low);
    expect(days[i]).toBeLessThanOrEqual(high);
  }

  // Remembered for two years, then forgotten.
  await db.query("UPDATE false_claims SET created_at = now() - interval '23 months'");
  expect((await call("GET", "/me", owner)).body.falseClaims).toBe(6);
  await db.query("UPDATE false_claims SET created_at = now() - interval '25 months'");
  await reject(finder, await claim(owner, await makePost(finder)), "scam");
  expect((await call("GET", "/me", owner)).body).toMatchObject({ falseClaims: 1, bannedUntil: null });
});

test("a banned person can still finish a return already agreed", async () => {
  const { finder, owner } = await community();
  const id = await claim(owner, await makePost(finder));
  await act(finder, id, "accept");
  await db.query("INSERT INTO false_claims (user_id, banned_until) SELECT id, now() + interval '15 days' FROM users WHERE display_name = 'Olu'");
  expect((await call("POST", `/claims/${id}/messages`, owner, { body: "On my way" })).status).toBe(201);
  expect((await act(owner, id, "confirm-return")).status).toBe(200);
});

test("schools count false claims, unless turned off, and offices never do", async () => {
  const strikes = async (domain: string) => {
    const finder = await signIn({ email: `finder${Math.random()}@${domain}` }, "Fin");
    const owner = await signIn({ email: `owner${Math.random()}@${domain}` }, "Own");
    const id = await claim(owner, await makePost(finder, { ...found, heldAt: "drop_off_point", holdingDetails: "Library" }));
    await reject(finder, id, "scam");
    return (await call("GET", "/me", owner)).body.falseClaims;
  };
  expect(await strikes("uni.edu")).toBe(1);
  expect(await strikes("acme.com")).toBe(0);
  await db.query("UPDATE groups SET bans_enabled = false");
  expect(await strikes("uni.edu")).toBe(0);
});

test("answering a lost post works the other way round", async () => {
  const { finder, owner } = await community();
  const post = await makePost(owner, { ...lost, location: here });
  const id = await claim(finder, post);
  await act(owner, id, "accept");
  await act(owner, id, "confirm-return");
  await act(finder, id, "confirm-return");
  expect((await call("PUT", `/claims/${id}/thank-you`, owner, { note: "Thank you" })).body.thankYou).toBe("Thank you");
});

test("phone numbers show only while both agree, and an anonymous name never does", async () => {
  const { finder, owner } = await community();
  const id = await claim(owner, await makePost(finder, { ...found, anonymous: true }));
  const share = (token: string, on: boolean) => call("PUT", `/claims/${id}/share-phone`, token, { share: on });
  expect((await share(owner, true)).status).toBe(409);
  await act(finder, id, "accept");
  expect((await share(owner, true)).body.otherPerson).toMatchObject({ name: null, phone: null });
  expect((await call("GET", `/claims/${id}`, finder)).body.otherPerson.phone).toBeNull();
  expect((await share(finder, true)).body.otherPerson.phone).toBe("+15550100002");
  expect((await call("GET", `/claims/${id}`, owner)).body.otherPerson).toMatchObject({ name: null, phone: "+15550100001" });
  await share(finder, false);
  expect((await call("GET", `/claims/${id}`, owner)).body.otherPerson.phone).toBeNull();
});

test("an honest mistake is never held against anyone, and the poster must say which it was", async () => {
  const { finder, owner } = await community();
  const id = await claim(owner, await makePost(finder));
  expect((await act(finder, id, "reject")).status).toBe(400);
  expect((await reject(finder, id, "honest_mistake")).body.status).toBe("rejected");
  expect((await call("GET", "/me", owner)).body).toMatchObject({ falseClaims: 0, bannedUntil: null });
});
