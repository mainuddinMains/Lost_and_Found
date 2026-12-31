import path from "node:path";
import { createWorker, type Worker } from "tesseract.js";

/** A word in a picture, with its box in pixels. */
export interface Word {
  text: string;
  confidence: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

let worker: Promise<Worker> | undefined;

/** Reads the words in a picture, on this server, with no outside service. Handles one picture at a time. */
export async function findWords(image: Buffer): Promise<Word[]> {
  worker ??= createWorker("eng", 1, {
    langPath: path.resolve("node_modules/@tesseract.js-data/eng/4.0.0_best_int"),
    cacheMethod: "none",
  });
  let result;
  try {
    result = await (await worker).recognize(image, {}, { blocks: true });
  } catch (error) {
    await stopTextFinder(); // start fresh next time
    throw error;
  }
  return (result.data.blocks ?? [])
    .flatMap((block) => block.paragraphs)
    .flatMap((paragraph) => paragraph.lines)
    .flatMap((line) => line.words)
    .map(({ text, confidence, bbox }) => ({
      text, confidence, left: bbox.x0, top: bbox.y0, width: bbox.x1 - bbox.x0, height: bbox.y1 - bbox.y0,
    }));
}

export async function stopTextFinder(): Promise<void> {
  const stopping = worker;
  worker = undefined;
  await stopping?.then((w) => w.terminate()).catch(() => {});
}
