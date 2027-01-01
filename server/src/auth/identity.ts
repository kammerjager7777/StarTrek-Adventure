/**
 * Resolve the signed-in user from the session cookie, IAP, or local dev fallbacks.
 * All durable game data is scoped by ownerEmail.
 */

import type { Request, Response, NextFunction } from "express";
import { trustIapHeader, verifyIapAssertion } from "./iap.js";
import { decodeSession, readCookie, SESSION_COOKIE } from "./session.js";

export type AuthUser = {
  /** Normalized lowercase email */
  email: string;
  /** Filesystem-safe slug for data directories */
  slug: string;
  /** How the identity was obtained */
  source: "iap" | "google" | "dev" | "env";
};

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function normalizeEmail(email: string): string {
  return String(email || "")
    .trim()
    .toLowerCase()
    .replace(/^accounts\.google\.com:/i, "");
}

/** Stable filesystem segment for a user (no path separators). */
export function emailToSlug(email: string): string {
  const n = normalizeEmail(email);
  if (!n) return "anonymous";
  return n
    .replace(/[^a-z0-9@._+-]+/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 120);
}

/**
 * Extract authenticated user email.
 * - Google Sign-In: signed sta_session cookie
 * - IAP: signed assertion, only when TRUST_IAP_HEADER is on
 * - Local only: X-Dev-User-Email or DEV_USER_EMAIL
 */
export async function resolveAuthUser(req: Request): Promise<AuthUser | null> {
  if (trustIapHeader()) {
    const assertion = req.get("x-goog-iap-jwt-assertion");
    if (assertion) {
      const email = normalizeEmail((await verifyIapAssertion(assertion)) || "");
      if (!email.includes("@")) return null;
      return { email, slug: emailToSlug(email), source: "iap" };
    }
  }

  const sessionEmail = decodeSession(readCookie(req, SESSION_COOKIE));
  if (sessionEmail) {
    return {
      email: sessionEmail,
      slug: emailToSlug(sessionEmail),
      source: "google",
    };
  }

  const allowDev =
    process.env.NODE_ENV !== "production" && !process.env.K_SERVICE;

  if (allowDev) {
    const header =
      req.get("x-dev-user-email") || req.get("X-Dev-User-Email") || "";
    const fromHeader = normalizeEmail(header);
    if (fromHeader && fromHeader.includes("@")) {
      return { email: fromHeader, slug: emailToSlug(fromHeader), source: "dev" };
    }
    const fromEnv = normalizeEmail(
      process.env.DEV_USER_EMAIL || "local@dev.local"
    );
    if (fromEnv.includes("@")) {
      return { email: fromEnv, slug: emailToSlug(fromEnv), source: "env" };
    }
  }

  return null;
}

/** Require a signed-in user on /api routes (except health probes). */
export async function requireUser(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const user = await resolveAuthUser(req);
  if (!user) {
    res.status(401).json({
      error: "login_required",
      detail: "Sign in with an authorized Google account.",
      gate: "/access.html",
    });
    return;
  }
  req.user = user;
  next();
}

export function emailsMatch(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if (!a || !b) return false;
  return normalizeEmail(a) === normalizeEmail(b);
}
