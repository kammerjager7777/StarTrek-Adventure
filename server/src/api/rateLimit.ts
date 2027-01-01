import type { NextFunction, Request, Response } from "express";

const WINDOW_MS = 60_000;
const MAX_REQUESTS = 30;

const windows = new Map<string, { startedAt: number; count: number }>();

/** One shared budget per signed-in user (or IP) across all routes that call xAI. */
export function limitXaiCalls(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const now = Date.now();
  for (const [key, w] of windows) {
    if (now - w.startedAt >= WINDOW_MS) windows.delete(key);
  }

  const key = req.user?.email || req.ip || "unknown";
  const current = windows.get(key) || { startedAt: now, count: 0 };
  windows.set(key, current);
  if (current.count >= MAX_REQUESTS) {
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
}
