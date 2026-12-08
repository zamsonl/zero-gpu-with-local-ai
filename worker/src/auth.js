const encoder = new TextEncoder();

/**
 * Constant-time check of the `x-relay-key` header. Both sides are hashed first so the comparison
 * runs over equal-length buffers and leaks neither content nor length.
 */
export async function hasRelayKey(request, relayKey) {
  if (!relayKey) return false;
  const given = request.headers.get("x-relay-key") ?? "";
  return equalSecret(given, relayKey);
}

/** Constant-time check of either `x-relay-key` or `Authorization: Bearer <key>` (for OpenCode). */
export async function hasRelayAuth(request, relayKey) {
  if (!relayKey) return false;
  const header = request.headers.get("x-relay-key");
  if (header) return equalSecret(header, relayKey);
  const auth = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(auth);
  return match ? equalSecret(match[1], relayKey) : false;
}

async function equalSecret(given, expected) {
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function digest(value) {
  return crypto.subtle.digest("SHA-256", encoder.encode(value));
}
