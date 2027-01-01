import type { NextFunction, Request, Response } from "express";

const WINDOW_MS = 60_000;

type Window = { startedAt: number; count: number };
/** Env var that sets the limit, and the default when it is unset. */
type Limit = { env: string; fallback: number };

function perMinute({ env, fallback }: Limit): number {
  const value = Number(process.env[env]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * A budget per signed-in user (or IP) plus a global budget for all users
 * together, shared by every route using the limiter.
 *
 * Counts live in memory, so both budgets are per server instance: the real
 * total is the limit times the number of running instances.
 */
function createLimiter(perUser: Limit, global: Limit) {
  const users = new Map<string, Window>();
  let everyone: Window = { startedAt: 0, count: 0 };

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    for (const [key, w] of users) {
      if (now - w.startedAt >= WINDOW_MS) users.delete(key);
    }
    if (now - everyone.startedAt >= WINDOW_MS) {
      everyone = { startedAt: now, count: 0 };
    }

    const key = req.user?.email || req.ip || "unknown";
    const user = users.get(key) || { startedAt: now, count: 0 };
    users.set(key, user);

    const full =
      user.count >= perMinute(perUser)
        ? user
        : everyone.count >= perMinute(global)
          ? everyone
          : null;
    if (full) {
      const retryAfter = Math.ceil((full.startedAt + WINDOW_MS - now) / 1000);
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({
        error: "The bridge computer is busy. Try again shortly.",
        retryAfter,
      });
      return;
    }
    // A refused request uses up neither budget.
    user.count++;
    everyone.count++;
    next();
  };
}

/**
 * Global defaults are twice the per-user limit, so one account can never use
 * up the whole budget and three or more at their own limit are held back.
 *
 * AI: a fast player makes about 12 requests a minute (orders, advice, a
 * status check), so 120 leaves room for about 10 of them on one instance.
 */
export const limitXaiCalls = createLimiter(
  { env: "XAI_RATE_LIMIT_PER_MIN", fallback: 60 },
  { env: "XAI_GLOBAL_LIMIT_PER_MIN", fallback: 120 }
);

/**
 * Voice is separate and larger: the bridge sends one request per narration
 * chunk. A fast player uses about 40 a minute, so 480 leaves room for about 12.
 */
export const limitVoiceCalls = createLimiter(
  { env: "VOICE_RATE_LIMIT_PER_MIN", fallback: 240 },
  { env: "VOICE_GLOBAL_LIMIT_PER_MIN", fallback: 480 }
);
