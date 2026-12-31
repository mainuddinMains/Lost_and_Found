import { z } from "zod";

/** An id from an address or query, where everything arrives as text. */
export const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const idParams = z.object({ id });
