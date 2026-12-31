import { z } from "zod";

/** An id from an address or query, where everything arrives as text. */
export const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const idParams = z.object({ id });

export const latitude = z.number().min(-90).max(90);
export const longitude = z.number().min(-180).max(180);
export const location = z.strictObject({ latitude, longitude });

export const itemType = z.enum(["phone", "electronics", "wallet", "keys", "bag", "clothing", "id_card", "document", "bottle", "jewellery", "pet", "other"]);
export const colour = z.string().trim().toLowerCase().min(1).max(30);
