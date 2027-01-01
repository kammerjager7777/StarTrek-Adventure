/**
 * Security regression smoke (spawns the app on a free port; no live xAI calls).
 * Run: npm run test:security
 */
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USER = "security-smoke@example.com";
const OTHER_USER = "security-smoke-2@example.com";
const SECRET = "security-smoke-session-secret";
process.env.SESSION_SECRET = SECRET;

const { encodeSession } = await import("../server/src/auth/session.ts");
const { verifyIapAssertion } = await import("../server/src/auth/iap.ts");
const { userDataRoot } = await import("../server/src/auth/userData.ts");

let failed = 0;
function assert(cond: unknown, msg: string): void {
  if (cond) {
    console.log("ok ", msg);
    return;
  }
  failed++;
  console.error("FAIL", msg);
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}

const running = new Set<ChildProcess>();

function spawnApp(port: number, env: Record<string, string>): ChildProcess {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "server/src/index.ts"],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOST: "127.0.0.1",
        PORT: String(port),
        NODE_ENV: "production",
        K_SERVICE: "local-test",
        SESSION_SECRET: SECRET,
        ALLOWED_USERS: USER,
        XAI_API_KEY: "",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  running.add(child);
  child.once("exit", () => running.delete(child));
  return child;
}

async function withApp(
  env: Record<string, string>,
  run: (base: string) => Promise<void>
): Promise<void> {
  const port = await freePort();
  const child = spawnApp(port, env);
  let output = "";
  child.stdout?.on("data", (d) => (output += d));
  child.stderr?.on("data", (d) => (output += d));
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  const base = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (child.exitCode !== null || Date.now() > deadline) {
        throw new Error(`app did not start:\n${output}`);
      }
      const up = await fetch(`${base}/healthz`).catch(() => null);
      if (up?.ok) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    await run(base);
  } finally {
    child.kill();
    await exited;
  }
}

const cookie = { Cookie: `sta_session=${encodeSession(USER)}` };

async function identityChecks(base: string): Promise<void> {
  for (const route of ["/api/me", "/api/games", "/api/profiles"]) {
    const status = async (headers: Record<string, string>) =>
      (await fetch(base + route, { headers })).status;
    assert(
      (await status({
        "X-Goog-Authenticated-User-Email": `accounts.google.com:${USER}`,
      })) === 401,
      `${route} ignores the plain identity header`
    );
    assert(
      (await status({ "x-goog-iap-jwt-assertion": "a.b.c" })) === 401,
      `${route} ignores an IAP assertion when the flag is off`
    );
    assert(
      (await status({ "X-Dev-User-Email": USER })) === 401,
      `${route} has no dev fallback in production`
    );
    assert((await status(cookie)) === 200, `${route} accepts a signed session`);
  }
  const malformed = await fetch(`${base}/api/me`, {
    headers: { Cookie: "sta_session=%E0%A4%A" },
  });
  assert(malformed.status === 401, "malformed session cookie is signed out");
}

async function headerChecks(base: string): Promise<void> {
  const { headers } = await fetch(`${base}/`);
  const csp = headers.get("content-security-policy") || "";
  const scripts = csp.split(";").find((d) => d.startsWith("script-src ")) || "";
  assert(csp.includes("frame-ancestors 'none'"), "CSP sets frame-ancestors");
  assert(
    scripts && !scripts.includes("unsafe-inline"),
    "CSP does not allow inline scripts"
  );
  assert(headers.has("strict-transport-security"), "HSTS is on");
  assert(
    headers.get("x-content-type-options") === "nosniff",
    "nosniff is on"
  );
  assert(!headers.has("x-powered-by"), "X-Powered-By is off");
}

async function corsOrigin(base: string, origin: string): Promise<string | null> {
  const res = await fetch(`${base}/api/health`, {
    headers: { Origin: origin },
  });
  assert(res.status === 200, `/api/health answers with Origin ${origin}`);
  return res.headers.get("access-control-allow-origin");
}

async function secretCheck(env: Record<string, string>): Promise<void> {
  const child = spawnApp(await freePort(), { SESSION_SECRET: "", ...env });
  let errors = "";
  child.stderr?.on("data", (d) => (errors += d));
  const timer = setTimeout(() => child.kill(), 20_000);
  const code = await new Promise<number | null>((done) =>
    child.once("close", (c) => done(c))
  );
  clearTimeout(timer);
  const label = `NODE_ENV=${env.NODE_ENV} K_SERVICE=${env.K_SERVICE || "unset"}`;
  assert(
    code !== null && code !== 0 && errors.includes("SESSION_SECRET"),
    `no start without SESSION_SECRET (${label})`
  );
}

async function iapChecks(): Promise<void> {
  const audience = "/projects/1/global/backendServices/2";
  const good = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const b64 = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://cloud.google.com/iap",
    aud: audience,
    email: USER,
    iat: now,
    exp: now + 300,
  };
  const token = (over: object = {}, key = good.privateKey) => {
    const data = `${b64({ alg: "ES256", kid: "k1" })}.${b64({ ...claims, ...over })}`;
    const sig = sign("sha256", Buffer.from(data), {
      key,
      dsaEncoding: "ieee-p1363",
    });
    return `${data}.${sig.toString("base64url")}`;
  };

  const realFetch = globalThis.fetch;
  let keyFetches = 0;
  globalThis.fetch = async () => {
    keyFetches++;
    return Response.json({
      k1: good.publicKey.export({ type: "spki", format: "pem" }),
    });
  };
  try {
    delete process.env.IAP_AUDIENCE;
    assert(
      (await verifyIapAssertion(token())) === null,
      "IAP assertion needs IAP_AUDIENCE"
    );
    process.env.IAP_AUDIENCE = audience;
    const both = await Promise.all([
      verifyIapAssertion(token()),
      verifyIapAssertion(token()),
    ]);
    assert(
      both.every((email) => email === USER),
      "valid IAP assertions are accepted"
    );
    const bad: Array<[string, string]> = [
      ["wrong key", token({}, other.privateKey)],
      ["wrong audience", token({ aud: "other" })],
      ["wrong issuer", token({ iss: "other" })],
      ["expired", token({ exp: now - 300 })],
    ];
    for (const [name, value] of bad) {
      assert(
        (await verifyIapAssertion(value)) === null,
        `IAP assertion rejected: ${name}`
      );
    }
    assert(keyFetches === 1, "IAP keys are cached");
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.IAP_AUDIENCE;
  }
}

/** Local stand-in for xAI that counts every request it receives. */
async function withXaiStub(
  run: (url: string, calls: () => number) => Promise<void>
): Promise<void> {
  let calls = 0;
  const stub = createHttpServer((_req, res) => {
    calls++;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
  });
  await new Promise<void>((done) => stub.listen(0, "127.0.0.1", done));
  const { port } = stub.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}/v1`, () => calls);
  } finally {
    stub.closeAllConnections();
    await new Promise((done) => stub.close(done));
  }
}

async function xaiChecks(base: string, calls: () => number): Promise<void> {
  const health = await fetch(`${base}/api/health`);
  const body = (await health.json()) as {
    ok: boolean;
    narrator: string;
    ai: { ready: boolean };
  };
  assert(
    body.ok && body.narrator === "llm" && body.ai.ready,
    "/api/health reports the configured narrator"
  );
  const anonymous = await fetch(`${base}/api/ai/status`);
  assert(anonymous.status === 401, "/api/ai/status requires sign-in");
  assert(calls() === 0, "signed-out status calls send nothing to xAI");

  const statuses: number[] = [];
  for (let i = 0; i < 31; i++) {
    const res = await fetch(`${base}/api/ai/status`, { headers: cookie });
    statuses.push(res.status);
    if (i === 30) {
      const limited = (await res.json()) as { error?: string };
      assert(limited.error, "limited response has a JSON error");
    }
  }
  assert(
    statuses.slice(0, 30).every((s) => s === 200) && statuses[30] === 429,
    "31st xAI request in a minute gets 429"
  );
  assert(calls() === 30, "limited request sends nothing to xAI");

  const limitedRoutes = [
    "/api/games",
    "/api/games/none/action",
    "/api/games/none/crew/portraits",
    "/api/games/none/crew/advice",
    "/api/games/none/voice/speak",
    "/api/profiles/none/continue",
  ];
  for (const route of limitedRoutes) {
    const res = await fetch(base + route, { method: "POST", headers: cookie });
    assert(res.status === 429, `POST ${route} shares the limit`);
  }
  const other = { Cookie: `sta_session=${encodeSession(OTHER_USER)}` };
  const second = await fetch(`${base}/api/ai/status`, { headers: other });
  assert(second.status === 200, "another user has a separate limit");
  const games = await fetch(`${base}/api/games`, { headers: cookie });
  assert(games.status === 200, "routes that do not call xAI are not limited");
}

try {
  await iapChecks();
  await Promise.all([
    secretCheck({ NODE_ENV: "production", K_SERVICE: "", XAI_API_KEY: "local-stub" }),
    secretCheck({ NODE_ENV: "development", K_SERVICE: "local-test" }),
  ]);
  await withApp({}, async (base) => {
    await identityChecks(base);
    await headerChecks(base);
    assert(
      (await corsOrigin(base, "https://other.example")) === null,
      "no CORS headers when APP_ORIGIN is unset"
    );
  });
  await withApp({ APP_ORIGIN: "https://app.example" }, async (base) => {
    assert(
      (await corsOrigin(base, "https://app.example")) === "https://app.example",
      "APP_ORIGIN is allowed"
    );
    assert(
      (await corsOrigin(base, "https://other.example")) === null,
      "other origins are not allowed"
    );
  });
  await withXaiStub((url, calls) =>
    withApp(
      {
        XAI_API_KEY: "local-stub",
        XAI_BASE_URL: url,
        ALLOWED_USERS: `${USER},${OTHER_USER}`,
      },
      (base) => xaiChecks(base, calls)
    )
  );
} finally {
  for (const child of running) child.kill();
  await rm(userDataRoot(USER), { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} security check(s) failed`);
  process.exit(1);
}
console.log("\nAll security checks passed");
