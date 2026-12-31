import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.js";
import { connect } from "../src/db.js";

const { values } = parseArgs({ options: { email: { type: "string" }, remove: { type: "boolean", default: false } } });
if (!values.email) {
  console.error("Usage: npm run admin:set -- --email person@school.edu [--remove]");
  process.exit(1);
}

const db = connect(loadConfig().databaseUrl);
try {
  const { rowCount } = await db.query("UPDATE users SET is_admin = $1 WHERE email = lower($2)", [!values.remove, values.email]);
  if (rowCount === 0) {
    console.error(`No account uses ${values.email}. They need to sign up first.`);
    process.exitCode = 1;
  } else {
    console.log(`${values.email} is ${values.remove ? "no longer" : "now"} an admin.`);
  }
} finally {
  await db.end();
}
