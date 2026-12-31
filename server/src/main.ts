import { buildApp } from "./app.js";
import { startCleanUp } from "./clean-up.js";
import { consoleSender } from "./code-sender.js";
import { loadConfig } from "./config.js";
import { connect, migrate } from "./db.js";
import { PhotoStore } from "./photos.js";

const config = loadConfig();
const db = connect(config.databaseUrl);
await migrate(db);

const app = await buildApp({ db, sender: consoleSender, photoDirectory: config.photoDirectory, trustProxy: config.trustProxy, logger: true });
app.log.warn("Sign-in codes are printed in this log, not sent. Don't open this server to real people yet.");
await app.listen({ host: config.host, port: config.port });
const stopCleanUp = startCleanUp(db, new PhotoStore(db, config.photoDirectory), (error) => app.log.error(error, "The clean-up failed. It tries again in an hour."));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    stopCleanUp();
    await app.close();
    await db.end();
  });
}
