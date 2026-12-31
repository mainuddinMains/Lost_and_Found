export interface Config {
  databaseUrl: string;
  host: string;
  port: number;
  /** Where photo files are kept. */
  photoDirectory: string;
  /** Set to true only when the server runs behind a reverse proxy such as Caddy or nginx. */
  trustProxy: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is not set. See server/README.md.");
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port)) throw new Error("PORT must be a number.");
  return {
    databaseUrl: env.DATABASE_URL,
    host: env.HOST ?? "0.0.0.0",
    port,
    photoDirectory: env.PHOTO_DIRECTORY ?? "photos",
    trustProxy: env.TRUST_PROXY === "true",
  };
}
