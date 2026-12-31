import { buildApp } from "./app.js";
import { consoleSender } from "./code-sender.js";
import { loadConfig } from "./config.js";
import { connect, migrate } from "./db.js";

const config = loadConfig();
const db = connect(config.databaseUrl);
await migrate(db);

const app = await buildApp({ db, sender: consoleSender, photoDirectory: config.photoDirectory, trustProxy: config.trustProxy, logger: true });
app.log.warn("Sign-in codes are printed in this log, not sent. Don't open this server to real people yet.");
await app.listen({ host: config.host, port: config.port });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    await db.end();
  });
}
