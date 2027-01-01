import type { NextFunction, Request, Response } from "express";

const WINDOW_MS = 60_000;

function perMinute(envName: string, fallback: number): number {
  const value = Number(process.env[envName]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** One budget per signed-in user (or IP), shared by every route using it. */
function createLimiter(envName: string, fallback: number) {
  const windows = new Map<string, { startedAt: number; count: number }>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    for (const [key, w] of windows) {
      if (now - w.startedAt >= WINDOW_MS) windows.delete(key);
    }

    const key = req.user?.email || req.ip || "unknown";
    const current = windows.get(key) || { startedAt: now, count: 0 };
    windows.set(key, current);
    if (current.count >= perMinute(envName, fallback)) {
      const retryAfter = Math.ceil((current.startedAt + WINDOW_MS - now) / 1000);
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({
        error: "Too many AI requests. Wait a moment and try again.",
        retryAfter,
      });
      return;
    }
    current.count++;
    next();
  };
}

export const limitXaiCalls = createLimiter("XAI_RATE_LIMIT_PER_MIN", 60);

/** Separate and larger: the bridge sends one request per narration chunk. */
export const limitVoiceCalls = createLimiter("VOICE_RATE_LIMIT_PER_MIN", 240);
