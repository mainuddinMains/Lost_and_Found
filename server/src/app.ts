import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { ZodError, z } from "zod";
import { authRoutes } from "./auth.js";
import { claimRoutes } from "./claims.js";
import type { CodeSender } from "./code-sender.js";
import type { Db } from "./db.js";
import { AppError } from "./errors.js";
import { matchingRoutes } from "./matching.js";
import { PhotoStore, photoRoutes } from "./photos.js";
import { postRoutes } from "./posts.js";
import { reportRoutes } from "./reports.js";

interface Options {
  db: Db;
  sender: CodeSender;
  photoDirectory: string;
  trustProxy?: boolean;
  logger?: boolean;
}

export async function buildApp({ db, sender, photoDirectory, trustProxy = false, logger = false }: Options): Promise<FastifyInstance> {
  const app = Fastify({ trustProxy, logger });

  app.setErrorHandler((error: FastifyError | AppError | ZodError, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.status).send({ error: error.code, message: error.message });
    }
    if (error instanceof ZodError) {
      return reply.status(400).send({ error: "invalid_input", message: z.prettifyError(error) });
    }
    const status = error.statusCode ?? 500;
    if (status < 500) return reply.status(status).send({ error: "bad_request", message: error.message });
    request.log.error(error);
    return reply.status(500).send({ error: "server_error", message: "Something went wrong on our side." });
  });

  await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });

  app.get("/health", async () => {
    await db.query("SELECT 1");
    return { status: "ok" };
  });
  authRoutes(app, db, sender);
  const photos = new PhotoStore(db, photoDirectory);
  photoRoutes(app, db, photos);
  postRoutes(app, db, photos);
  claimRoutes(app, db);
  reportRoutes(app, db);
  matchingRoutes(app, db);
  return app;
}
