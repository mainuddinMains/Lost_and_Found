import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { expect, test } from "vitest";
import { findWords } from "../src/text-finder.js";
import { app, call, here, lost, photoDirectory, signIn } from "./helpers.js";

// A drawing of a made-up card: portrait on the left, then a name, ID number, birth date and address.
const card = await readFile("test/fixtures/card.jpg");
const found = { ...lost, kind: "found", heldAt: "finder", location: here };

async function upload(token: string, image: Buffer, type = "image/jpeg") {
  const response = await app.inject({ method: "POST", url: "/photos", payload: image, headers: { authorization: `Bearer ${token}`, "content-type": type } });
  return { status: response.statusCode, body: response.json() };
}
async function getPhoto(token: string, postId: number) {
  const response = await app.inject({ url: `/posts/${postId}/photo`, headers: { authorization: `Bearer ${token}` } });
  return { status: response.statusCode, image: response.rawPayload };
}
const readText = async (image: Buffer) => (await findWords(image)).filter((w) => w.confidence > 40).map((w) => w.text).join(" ");

/** How much detail a part of the picture has. A blurred area is close to 0. */
async function detail(image: Buffer, left: number, top: number, width: number, height: number) {
  const part = await sharp(image).extract({ left, top, width, height }).png().toBuffer();
  return (await sharp(part).stats()).sharpness;
}
/** How different part of the picture is from the original card, from 0 to 255. */
async function change(image: Buffer, left: number, top: number, width: number, height: number) {
  const pixels = (from: Buffer) => sharp(from).extract({ left, top, width, height }).removeAlpha().raw().toBuffer();
  const [a, b] = [await pixels(image), await pixels(card)];
  return a.reduce((sum, value, i) => sum + Math.abs(value - b[i]!), 0) / a.length;
}
const face = [130, 240, 150, 110] as const;
const idNumber = [380, 315, 320, 50] as const;

const finder = () => signIn({ phone: "+15550100001" }, "Dee");

test("an ID card shows only the owner's name and face", async () => {
  const token = await finder();
  const other = await signIn({ phone: "+15550100002" });
  const { id } = (await upload(token, card)).body;
  const { body: post } = await call("POST", "/posts", token, { ...found, itemType: "id_card", photo: { id, nameOnCard: "Jordan Example" } });
  expect(post.photo).toBe(`/posts/${post.id}/photo`);

  const { image } = await getPhoto(other, post.id);
  const text = await readText(image);
  expect(text).toContain("Jordan");
  expect(text).toContain("Example");
  expect(text).not.toMatch(/\d|March|Road|Testville|STUDENT/i);
  expect(await change(image, ...face)).toBeLessThan(3);
  expect(await detail(image, ...idNumber)).toBeLessThan(0.1 * (await detail(card, ...idNumber)));

  // The unblurred original is gone from the server.
  expect(await readdir(photoDirectory)).toHaveLength(1);
});

test("without a name, or for a document, nothing readable is left", async () => {
  const token = await finder();
  const { id } = (await upload(token, card)).body;
  const preview = async (options: object) => {
    const { body } = await call("POST", `/photos/${id}/preview`, token, options);
    return { ...body, bytes: Buffer.from(body.image.split(",")[1], "base64") };
  };
  const noName = await preview({ itemType: "id_card" });
  expect(noName.clearAreas).toHaveLength(1); // the face
  expect(await readText(noName.bytes)).not.toMatch(/[a-z\d]{3}/i);

  const document = await preview({ itemType: "document", nameOnCard: "Jordan Example", clearAreas: [{ x: 0, y: 0, width: 0.5, height: 0.5 }] });
  expect(document.clearAreas).toEqual([]);
  expect(await change(document.bytes, ...face)).toBeGreaterThan(8);
  expect(await readText(document.bytes)).not.toMatch(/[a-z\d]{3}/i);
});

test("the poster can move the clear areas, but numbers stay blurred and the card can't be uncovered", async () => {
  const token = await finder();
  const { id } = (await upload(token, card)).body;
  const preview = (options: object) => call("POST", `/photos/${id}/preview`, token, { itemType: "id_card", ...options });
  const area = { x: 0.37, y: 0.3, width: 0.4, height: 0.3 }; // over the name and the ID number
  const { body } = await preview({ clearAreas: [area] });
  const image = Buffer.from(body.image.split(",")[1], "base64");
  expect(await readText(image)).toContain("Jordan");
  expect(await readText(image)).not.toMatch(/\d{3}/);

  expect((await preview({ clearAreas: [{ x: 0, y: 0, width: 1, height: 1 }] })).status).toBe(400);
  expect((await preview({ nameOnCard: "4821 7730" })).status).toBe(400);
});

test("ordinary items are clear, or slightly blurred if the poster likes", async () => {
  const token = await finder();
  const make = async (photo: object) => {
    const { id } = (await upload(token, card)).body;
    const { body } = await call("POST", "/posts", token, { ...found, photo: { id, ...photo } });
    return detail((await getPhoto(token, body.id)).image, ...idNumber);
  };
  const [clear, soft] = [await make({}), await make({ softBlur: true })];
  expect(soft).toBeLessThan(0.7 * clear);
});

test("hidden data such as the GPS position is removed", async () => {
  const token = await finder();
  const withGps = await sharp(card).withExif({ IFD0: { Copyright: "secret" }, IFD3: { GPSLatitude: "40/1 42/1 0/1" } }).jpeg().toBuffer();
  expect((await sharp(withGps).metadata()).exif).toBeDefined();
  const { id } = (await upload(token, withGps)).body;
  const { body } = await call("POST", "/posts", token, { ...found, photo: { id } });
  expect((await sharp((await getPhoto(token, body.id)).image).metadata()).exif).toBeUndefined();
});

test("a photo follows its post's privacy, and drafts belong to their owner", async () => {
  const token = await finder();
  const student = await signIn({ email: "ana@uni.edu" }, "Ana");
  const { id } = (await upload(token, card)).body;
  expect((await call("POST", `/photos/${id}/preview`, student, { itemType: "bag" })).status).toBe(404);
  expect((await call("POST", "/posts", student, { ...lost, photo: { id } })).status).toBe(404);
  expect((await call("GET", "/posts", student)).body.posts).toEqual([]);

  const { body: post } = await call("POST", "/posts", token, { ...found, photo: { id } });
  expect((await getPhoto(student, post.id)).status).toBe(404);
  expect((await app.inject({ url: `/posts/${post.id}/photo` })).statusCode).toBe(401);
  expect((await call("POST", "/posts", token, { ...found, photo: { id } })).status).toBe(404); // used once
});

test("bad uploads are refused, and a new draft replaces the last one", async () => {
  const token = await finder();
  expect((await upload(token, Buffer.from("not a picture"))).body.error).toBe("bad_photo");
  expect((await upload(token, Buffer.alloc(11 * 1024 * 1024))).status).toBe(413);
  expect((await upload(token, card, "application/pdf")).status).toBe(415);
  expect((await app.inject({ method: "POST", url: "/photos", payload: card, headers: { "content-type": "image/jpeg" } })).statusCode).toBe(401);
  const before = (await readdir(photoDirectory)).length;
  await upload(token, card);
  await upload(token, await sharp(card).png().toBuffer(), "image/png");
  expect((await readdir(photoDirectory)).length).toBe(before + 1);
  expect(path.extname((await readdir(photoDirectory))[0]!)).toBe(".jpg");
});
