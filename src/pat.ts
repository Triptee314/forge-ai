import { createHash, randomBytes } from "node:crypto";
import { pool } from "./db.js";

const PREFIX = "forge_pat_"; // makes a leaked token easy to recognise
export const ALL_SCOPES = ["tasks:read", "tasks:write"];
export const MAX_ACTIVE_TOKENS = 10;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// Make a token. The token itself is returned ONCE and never stored. Only its hash goes in the database.
export async function createPat(
  memberId: string,
  name: string,
  scopes: string[],
  days: number
): Promise<{ token: string; id: string; expiresAt: string }> {
  const token = PREFIX + randomBytes(32).toString("base64url");
  const { rows } = await pool.query(
    `INSERT INTO personal_access_tokens (member_id, name, token_hash, scopes, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))
     RETURNING id, expires_at`,
    [memberId, name, hashToken(token), scopes.join(" "), days]
  );
  return { token, id: rows[0].id, expiresAt: rows[0].expires_at.toISOString() };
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

// The member's usable tokens. Never includes the hash.
export async function listPats(memberId: string) {
  const { rows } = await pool.query(
    `SELECT id, name, scopes, expires_at, last_used_at, created_at FROM personal_access_tokens
     WHERE member_id = $1 AND revoked_at IS NULL AND expires_at > now()
     ORDER BY created_at DESC`,
    [memberId]
  );
  return rows.map((r) => ({
    id: r.id as string,
    name: r.name as string,
    scopes: String(r.scopes).split(" ").filter(Boolean),
    expires_at: r.expires_at.toISOString() as string,
    last_used_at: (r.last_used_at ? r.last_used_at.toISOString() : null) as string | null,
    created_at: r.created_at.toISOString() as string,
  }));
}

export async function countActive(memberId: string): Promise<number> {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM personal_access_tokens WHERE member_id = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [memberId]
  );
  return rows[0].n;
}

// You can only revoke your own tokens: the member id is part of the match.
export async function revokePat(memberId: string, id: string): Promise<boolean> {
  const r = await pool.query(
    `UPDATE personal_access_tokens SET revoked_at = now() WHERE id = $1 AND member_id = $2 AND revoked_at IS NULL`,
    [id, memberId]
  );
  return (r.rowCount ?? 0) > 0;
}