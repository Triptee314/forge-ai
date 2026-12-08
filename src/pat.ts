import { createHash, randomBytes } from "node:crypto";
import { pool } from "./db.js";

const PREFIX = "forge_pat_"; // makes a leaked token easy to recognise
export const ALL_SCOPES = ["tasks:read", "tasks:write"];

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// Make a token. It is returned ONCE and never stored. Only its hash goes in the database.
export async function createPat(
  memberId: string,
  name: string,
  scopes: string[],
  days: number
): Promise<string> {
  const token = PREFIX + randomBytes(32).toString("base64url");
  await pool.query(
    `INSERT INTO personal_access_tokens (member_id, name, token_hash, scopes, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))`,
    [memberId, name, hashToken(token), scopes.join(" "), days]
  );
  return token;
}

export interface PatInfo {
  id: string;
  memberId: string;
  scopes: string[];
}

// Is this token real, unexpired and not revoked? If so, note when it was used.
export async function checkPat(token: string): Promise<PatInfo | null> {
  if (!token.startsWith(PREFIX)) return null;
  const { rows } = await pool.query(
    `UPDATE personal_access_tokens SET last_used_at = now()
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
     RETURNING id, member_id, scopes`,
    [hashToken(token)]
  );
  if (rows.length === 0) return null;
  return {
    id: rows[0].id,
    memberId: rows[0].member_id,
    scopes: String(rows[0].scopes).split(" ").filter(Boolean),
  };
}