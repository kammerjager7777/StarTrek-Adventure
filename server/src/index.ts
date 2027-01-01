import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express, { type ErrorRequestHandler } from "express";
import helmet from "helmet";
import { apiRouter } from "./api/routes.js";
import { assertSessionSecret } from "./auth/session.js";

try {
  assertSessionSecret();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, "../../apps/web");
const mediaRoot = path.resolve(__dirname, "../../data/media");

const app = express();
const PORT = Number(process.env.PORT || 3000);
/** Containers / Cloud Run need 0.0.0.0; local dev can stay loopback */
const HOST =
  process.env.HOST ||
  (process.env.NODE_ENV === "production" || process.env.K_SERVICE
    ? "0.0.0.0"
    : "127.0.0.1");

const GOOGLE = "https://accounts.google.com";

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", GOOGLE],
        // Bridge meters use style attributes; Google Sign-In adds a <style>.
        styleSrc: ["'self'", "'unsafe-inline'", GOOGLE],
        // Google account avatars come from googleusercontent.com.
        imgSrc: ["'self'", "data:", "blob:", "https://*.googleusercontent.com"],
        mediaSrc: ["'self'", "blob:"],
        fontSrc: ["'self'"],
        connectSrc: ["'self'", GOOGLE],
        frameSrc: [GOOGLE],
        frameAncestors: ["'none'"],
        // Keep plain-http local dev working; production is https through HSTS.
        upgradeInsecureRequests: null,
      },
    },
    // Google Sign-In uses a popup and checks the page origin.
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  })
);
// The app is same-origin; only APP_ORIGIN, when set, gets CORS headers.
const appOrigin = process.env.APP_ORIGIN?.trim().replace(/\/$/, "");
if (appOrigin) app.use(cors({ origin: [appOrigin] }));
app.use(express.json({ limit: "8mb" }));
const bodyError: ErrorRequestHandler = (err, _req, res, next) => {
  const status = Number(err?.status);
  if (!(status >= 400 && status < 500)) return next(err);
  res.status(status).json({ error: "The request body could not be read." });
};
app.use(bodyError);

// Health for Cloud Run / LB (no AI call)
app.get("/healthz", (_req, res) => {
  res.status(200).json({ ok: true, service: "star-trek-adventure" });
});

app.use("/api", apiRouter);
app.use("/media", express.static(mediaRoot));
app.use(express.static(webRoot));

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api") || req.path.startsWith("/healthz")) {
    return next();
  }
  res.sendFile(path.join(webRoot, "index.html"));
});

app.listen(PORT, HOST, () => {
  console.log("");
  console.log("  Star Trek Adventure");
  console.log(`  Bridge online: http://${HOST}:${PORT}`);
  console.log(
    process.env.XAI_API_KEY?.trim()
      ? `  Narrator: LLM agent (${process.env.XAI_MODEL || "grok-4.5"})`
      : "  Narrator: MOCK (set XAI_API_KEY in .env for real LLM scenes)"
  );
  console.log("");
});
