import { readFileSync } from "node:fs";
import path from "node:path";

/*
 * Finds a face in a grey picture, on this server, with no outside service.
 * A TypeScript port of picojs (MIT, https://github.com/nenadmarkus/picojs).
 * models/facefinder is its trained data (MIT, see models/facefinder.LICENSE).
 */

export interface GreyImage {
  pixels: Uint8Array;
  width: number;
  height: number;
}

/** A square around a face: its centre, its side length, and how sure the finder is. */
export interface Face {
  x: number;
  y: number;
  size: number;
  score: number;
}

type Classifier = (row: number, column: number, size: number, image: GreyImage) => number;

function loadClassifier(file: Buffer): Classifier {
  const depth = file.readInt32LE(8);
  const trees = file.readInt32LE(12);
  const leaves = 2 ** depth;
  const codes = new Int8Array(trees * leaves * 4);
  const predictions = new Float32Array(trees * leaves);
  const thresholds = new Float32Array(trees);
  let at = 16;
  for (let tree = 0; tree < trees; tree++) {
    // The first four codes of each tree are unused, so that nodes count from 1.
    for (let i = 4; i < leaves * 4; i++) codes[tree * leaves * 4 + i] = file.readInt8(at++);
    for (let i = 0; i < leaves; i++, at += 4) predictions[tree * leaves + i] = file.readFloatLE(at);
    thresholds[tree] = file.readFloatLE(at);
    at += 4;
  }

  return (row, column, size, { pixels, width }) => {
    const r = row * 256;
    const c = column * 256;
    let score = 0;
    for (let tree = 0; tree < trees; tree++) {
      const root = tree * leaves * 4;
      let node = 1;
      for (let level = 0; level < depth; level++) {
        const at = root + node * 4;
        const a = pixels[((r + codes[at]! * size) >> 8) * width + ((c + codes[at + 1]! * size) >> 8)]!;
        const b = pixels[((r + codes[at + 2]! * size) >> 8) * width + ((c + codes[at + 3]! * size) >> 8)]!;
        node = 2 * node + (a <= b ? 1 : 0);
      }
      score += predictions[tree * leaves + node - leaves]!;
      if (score <= thresholds[tree]!) return -1;
    }
    return score - thresholds[trees - 1]!;
  };
}

let classify: Classifier | undefined;

function overlap(a: Face, b: Face): number {
  const side = (p: number, q: number) => Math.max(0, Math.min(p + a.size / 2, q + b.size / 2) - Math.max(p - a.size / 2, q - b.size / 2));
  const shared = side(a.x, b.x) * side(a.y, b.y);
  return shared / (a.size ** 2 + b.size ** 2 - shared);
}

/** Returns the clearest face, or null when none is clear enough. Expects the picture the right way up. */
export function findFace(image: GreyImage, minScore: number): Face | null {
  classify ??= loadClassifier(readFileSync(path.resolve("models/facefinder")));
  const { width, height } = image;
  const found: Face[] = [];
  const shortSide = Math.min(width, height);
  for (let size = shortSide * 0.1; size <= shortSide; size *= 1.1) {
    const step = Math.max(1, Math.floor(size * 0.1));
    const edge = Math.floor(size / 2 + 1);
    for (let y = edge; y <= height - edge; y += step) {
      for (let x = edge; x <= width - edge; x += step) {
        const score = classify(y, x, size, image);
        if (score > 0) found.push({ x, y, size, score });
      }
    }
  }
  found.sort((a, b) => b.score - a.score);

  // A real face is found many times with small shifts, so add up overlapping hits.
  let best: Face | null = null;
  const used = new Set<Face>();
  for (const face of found) {
    if (used.has(face)) continue;
    const group = found.filter((other) => !used.has(other) && overlap(face, other) > 0.2);
    group.forEach((other) => used.add(other));
    const mean = (key: "x" | "y" | "size") => group.reduce((sum, f) => sum + f[key], 0) / group.length;
    const score = group.reduce((sum, f) => sum + f.score, 0);
    if (!best || score > best.score) best = { x: mean("x"), y: mean("y"), size: mean("size"), score };
  }
  return best && best.score >= minScore ? best : null;
}
