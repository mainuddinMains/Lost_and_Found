import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.js";
import { connect, migrate, transaction } from "../src/db.js";

const { values } = parseArgs({
  options: { name: { type: "string" }, kind: { type: "string" }, domain: { type: "string", multiple: true } },
});
if (!values.name || !["school", "office"].includes(values.kind ?? "") || !values.domain?.length) {
  console.error('Usage: npm run group:add -- --name "My School" --kind school|office --domain school.edu [--domain student.school.edu]');
  process.exit(1);
}

const db = connect(loadConfig().databaseUrl);
try {
  await migrate(db);
  await transaction(db, async (client) => {
    const { rows } = await client.query<{ id: number }>("INSERT INTO groups (name, kind, bans_enabled) VALUES ($1, $2, $2 = 'school') RETURNING id", [values.name, values.kind]);
    for (const domain of values.domain!) {
      await client.query("INSERT INTO group_domains (domain, group_id) VALUES ($1, $2)", [domain.toLowerCase(), rows[0]!.id]);
    }
  });
  console.log(`Added ${values.name}. People with an email at ${values.domain.join(" or ")} can now sign up.`);
} finally {
  await db.end();
}
