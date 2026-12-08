import { identity, call } from "./grpc.js";

// The shared secret that proves to Identity this call comes from our service.
// It must match SERVICE_SECRET on Identity (the dev default matches already).
const SERVICE_SECRET = process.env.SERVICE_SECRET ?? "dev-service-secret";

const cache = new Map<string, { token: string; expiresAt: number }>();

// Turn "this PAT belongs to member X with these scopes" into a short-lived token Tracker accepts.
export async function accessTokenFor(
  memberId: string,
  scopes: string[],
  correlationId: string
): Promise<string> {
  const key = memberId + "|" + [...scopes].sort().join(",");
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now() + 30_000) return hit.token; // reuse it until it is nearly expired

  const res = await call<{ access_token: string; expires_at: { seconds: string } }>(
    identity,
    "IssueTokenForMember",
    { member_id: memberId, scopes },
    { "x-service-secret": SERVICE_SECRET, "x-correlation-id": correlationId }
  );
  cache.set(key, { token: res.access_token, expiresAt: Number(res.expires_at.seconds) * 1000 });
  return res.access_token;
}