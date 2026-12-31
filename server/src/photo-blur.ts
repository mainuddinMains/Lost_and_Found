import sharp, { type Sharp } from "sharp";
import { findFace } from "./face-finder.js";
import { findWords, type Word } from "./text-finder.js";

/** Part of a photo, as fractions of its width and height, so 0.5 is the middle. */
export interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BlurOptions {
  itemType: string;
  /** Ordinary items only: the poster would like a slightly blurred photo. */
  softBlur?: boolean;
  /** ID cards only: the owner's name, so the app can find it on the card. */
  nameOnCard?: string;
  /** ID cards only: the poster's own choice of clear areas, in place of the ones found automatically. */
  clearAreas?: Area[];
}

/** At most this much of an ID card can be clear, so nobody can uncover the whole card. */
export const MAX_CLEAR_SHARE = 0.35;

/** Hidden parts are shrunk to this many pixels across, so the text is really gone and can't be sharpened back. */
const HIDDEN_DETAIL = 24;

/** How sure the face finder must be. Lower finds more faces, but may mistake other things for one. */
const MIN_FACE_SCORE = 50;

export const shareOf = (areas: Area[]) => areas.reduce((sum, a) => sum + a.width * a.height, 0);

const letters = (text: string) => text.normalize("NFD").replace(/[^\p{L}\p{N}]/gu, "").toUpperCase();

/** True when the words are the same, or differ by one misread letter in a long word. */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length !== b.length || a.length < 5) return false;
  return [...a].filter((letter, i) => letter !== b[i]).length === 1;
}

function nameAreas(words: Word[], name: string, width: number, height: number): Area[] {
  const parts = name.split(/\s+/).map(letters).filter((part) => part.length >= 2);
  return words
    .filter((word) => !/\d/.test(word.text) && word.height < height * 0.15)
    .filter((word) => parts.some((part) => sameWord(letters(word.text), part)))
    .map((word) => {
      const edge = word.height * 0.15;
      return { x: (word.left - edge) / width, y: (word.top - edge) / height, width: (word.width + 2 * edge) / width, height: (word.height + 2 * edge) / height };
    });
}

async function portraitArea(photo: Buffer): Promise<Area[]> {
  const { data, info } = await sharp(photo).greyscale().resize(640, 640, { fit: "inside" }).raw().toBuffer({ resolveWithObject: true });
  const face = findFace({ pixels: data, width: info.width, height: info.height }, MIN_FACE_SCORE);
  if (!face) return [];
  const [w, h] = [face.size * 1.2, face.size * 1.5];
  return [{ x: (face.x - w / 2) / info.width, y: (face.y - h / 2) / info.height, width: w / info.width, height: h / info.height }];
}

/** Trims an area to the photo, so the app can send it back as it is. */
function trim({ x, y, width, height }: Area): Area {
  const [left, top] = [Math.max(0, x), Math.max(0, y)];
  return { x: left, y: top, width: Math.min(1, x + width) - left, height: Math.min(1, y + height) - top };
}

function toPixels(area: Area, width: number, height: number) {
  const left = Math.max(0, Math.round(area.x * width));
  const top = Math.max(0, Math.round(area.y * height));
  return {
    left,
    top,
    width: Math.min(width, Math.round((area.x + area.width) * width)) - left,
    height: Math.min(height, Math.round((area.y + area.height) * height)) - top,
  };
}

/**
 * Applies the blur rules to a photo. ID cards and documents are hidden first,
 * then only what is known to be safe is shown again. So when the name or face
 * can't be found, it stays hidden instead of something private slipping through.
 */
export async function blurPhoto(photo: Buffer, options: BlurOptions): Promise<{ image: Buffer; clearAreas: Area[] }> {
  const { width, height } = await sharp(photo).metadata();
  const finish = (image: Sharp) => image.jpeg({ quality: 82 }).toBuffer();

  if (options.itemType !== "id_card" && options.itemType !== "document") {
    const image = sharp(photo);
    return { image: await finish(options.softBlur ? image.blur(Math.max(width, height) / 250) : image), clearAreas: [] };
  }

  const tiny = await sharp(photo).resize(HIDDEN_DETAIL, HIDDEN_DETAIL, { fit: "inside" }).png().toBuffer();
  const hidden = await sharp(tiny).resize(width, height, { fit: "fill", kernel: "cubic" }).png().toBuffer();
  if (options.itemType === "document") return { image: await finish(sharp(hidden)), clearAreas: [] };

  let words: Word[];
  try {
    words = await findWords(photo);
  } catch (error) {
    console.error("Could not read an ID card, so all of it stays blurred:", (error as Error).message);
    return { image: await finish(sharp(hidden)), clearAreas: [] };
  }

  let clearAreas = options.clearAreas;
  if (!clearAreas) {
    const names = options.nameOnCard ? nameAreas(words, options.nameOnCard, width, height).map(trim) : [];
    clearAreas = [...names, ...(await portraitArea(photo)).map(trim)];
    if (shareOf(clearAreas) > MAX_CLEAR_SHARE) clearAreas = names;
    if (shareOf(clearAreas) > MAX_CLEAR_SHARE) clearAreas = [];
  }

  const crop = async (from: Buffer, box: ReturnType<typeof toPixels>) => ({
    input: await sharp(from).extract(box).png().toBuffer(), left: box.left, top: box.top,
  });
  const visible = (box: ReturnType<typeof toPixels>) => box.width > 0 && box.height > 0;
  const clear = clearAreas.map((area) => toPixels(area, width, height)).filter(visible);
  // Numbers go back under the blur last, even where the poster chose a clear area.
  const numbers = words
    .filter((word) => (word.text.match(/\d/g)?.length ?? 0) >= 2)
    .map((word) => toPixels({ x: word.left / width, y: word.top / height, width: word.width / width, height: word.height / height }, width, height))
    .filter(visible);

  const layers = [...(await Promise.all(clear.map((box) => crop(photo, box)))), ...(await Promise.all(numbers.map((box) => crop(hidden, box))))];
  return { image: await finish(sharp(hidden).composite(layers)), clearAreas };
}
