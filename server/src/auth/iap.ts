/**
 * Verify the signed assertion that Identity-Aware Proxy adds to each request.
 * Only used when TRUST_IAP_HEADER is on.
 */

import { createPublicKey, verify, type KeyObject } from "node:crypto";

const KEYS_URL = "https://www.gstatic.com/iap/verify/public_key";
const ISSUER = "https://cloud.google.com/iap";
const KEYS_TTL_MS = 60 * 60 * 1000;
const KEYS_RETRY_MS = 60 * 1000;
const CLOCK_SKEW_SEC = 30;

let keys = new Map<string, KeyObject>();
let fetchedAt = 0;
let attemptedAt = 0;
let pending: Promise<void> | null = null;

/** Only the exact values "1" or "true" turn this on. */
export function trustIapHeader(): boolean {
  const flag = process.env.TRUST_IAP_HEADER;
  return flag === "1" || flag === "true";
}

async function loadKeys(): Promise<void> {
  const res = await fetch(KEYS_URL, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`IAP key fetch failed (HTTP ${res.status})`);
  const pems = (await res.json()) as Record<string, string>;
  keys = new Map(
    Object.entries(pems).map(([id, pem]) => [id, createPublicKey(pem)])
  );
  fetchedAt = Date.now();
}

async function publicKey(kid: string): Promise<KeyObject | undefined> {
  const stale = Date.now() - fetchedAt > KEYS_TTL_MS;
  // Refresh on expiry or an unknown key id, at most once per retry window.
  if ((stale || !keys.has(kid)) && Date.now() - attemptedAt > KEYS_RETRY_MS) {
    attemptedAt = Date.now();
    pending = loadKeys().finally(() => {
      pending = null;
    });
  }
  // Concurrent requests share the same refresh.
  if (pending) {
    try {
      await pending;
    } catch (err) {
      // A failed refresh must not reject requests signed with a known key.
      if (!keys.has(kid)) throw err;
    }
  }
  return keys.get(kid);
}

function decodePart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

/** Returns the verified email, or null when the assertion is not valid. */
export async function verifyIapAssertion(
  assertion: string
): Promise<string | null> {
  const audience = String(process.env.IAP_AUDIENCE || "").trim();
  if (!audience) return null;
  try {
    const parts = assertion.split(".");
    if (parts.length !== 3) return null;
    const [head, body, sig] = parts;
    const header = decodePart(head);
    if (header.alg !== "ES256" || typeof header.kid !== "string") return null;
    const key = await publicKey(header.kid);
    if (!key) return null;
    const valid = verify(
      "sha256",
      Buffer.from(`${head}.${body}`),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(sig, "base64url")
    );
    if (!valid) return null;

    const claims = decodePart(body);
    const now = Date.now() / 1000;
    if (claims.iss !== ISSUER || claims.aud !== audience) return null;
    if (typeof claims.exp !== "number" || claims.exp < now - CLOCK_SKEW_SEC) {
      return null;
    }
    if (typeof claims.iat !== "number" || claims.iat > now + CLOCK_SKEW_SEC) {
      return null;
    }
    return typeof claims.email === "string" ? claims.email : null;
  } catch (err) {
    console.error(
      "[auth] IAP assertion check failed:",
      err instanceof Error ? err.message : err
    );
    return null;
  }
}
