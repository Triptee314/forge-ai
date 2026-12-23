import { createPat, ALL_SCOPES } from "./pat.js";
import { pool } from "./db.js";

const [memberId, name, daysText, ...scopes] = process.argv.slice(2);
const days = Number(daysText);

if (!memberId || !name || !Number.isInteger(days) || days < 1 || days > 365 || scopes.length === 0) {
  console.error('Usage: npx tsx src/create-pat.ts <member-id> "<name>" <days 1-365> <scope>...');
  console.error("Scopes: " + ALL_SCOPES.join(", "));
  process.exit(1);
}
const bad = scopes.filter((s) => !ALL_SCOPES.includes(s));
if (bad.length) {
  console.error("Unknown scope: " + bad.join(", "));
  process.exit(1);
}

const {token} = await createPat(memberId, name, scopes, days);
console.log("\nYour token (shown only once, copy it now):\n\n" + token + "\n");
await pool.end();