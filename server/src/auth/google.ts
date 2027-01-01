import { normalizeEmail } from "./identity.js";

type TokenInfo = {
  aud?: string;
  iss?: string;
  email?: string;
  email_verified?: string | boolean;
  exp?: string;
};

const ISSUERS = new Set([
  "accounts.google.com",
  "https://accounts.google.com",
]);

export function googleClientId(): string {
  return String(process.env.GOOGLE_CLIENT_ID || "").trim();
}

/** Null when the token is not valid; throws when Google cannot be reached. */
export async function verifyGoogleIdToken(
  idToken: string
): Promise<{ email: string } | null> {
  const clientId = googleClientId();
  const token = String(idToken || "").trim();
  if (!clientId || !/^[\w.-]+$/.test(token)) return null;

  const url = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(
    token
  )}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (res.status === 429 || res.status >= 500) {
    throw new Error(`Google token check failed (HTTP ${res.status})`);
  }
  if (!res.ok) return null;
  const info = (await res.json()) as TokenInfo;
  if (info.aud !== clientId) return null;
  if (!info.iss || !ISSUERS.has(info.iss)) return null;
  const verified =
    info.email_verified === true || info.email_verified === "true";
  if (!verified) return null;
  const email = normalizeEmail(info.email || "");
  if (!email.includes("@")) return null;
  if (info.exp && Number(info.exp) * 1000 < Date.now()) return null;
  return { email };
}
