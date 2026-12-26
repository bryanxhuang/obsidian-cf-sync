const encoder = new TextEncoder();

/**
 * Constant-time token verification using SHA-256 + crypto.subtle.timingSafeEqual.
 * Hashing both inputs to a fixed 32-byte digest avoids leaking token length via timing.
 */
export async function timingSafeTokenEqual(
  provided: string,
  expected: string,
): Promise<boolean> {
  if (!provided || !expected) return false;
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

/**
 * Extract and verify the Authorization: Bearer <token> header.
 */
export async function verifyBearerAuth(
  request: Request,
  expectedToken: string | undefined,
): Promise<boolean> {
  if (!expectedToken || expectedToken.length < 16) {
    return false;
  }
  const authHeader = request.headers.get("Authorization");
  if (!authHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) return false;
  return await timingSafeTokenEqual(match[1], expectedToken);
}

/** SHA-256 hex digest for hashing single-use WebSocket tickets before storing. */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Generate a 32-byte CSPRNG hex token. */
export function generateRandomHex(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}
