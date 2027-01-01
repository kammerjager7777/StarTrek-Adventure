/**
 * Security regression smoke (spawns the app on a free port; no live xAI calls).
 * Run: npm run test:security
 */
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { devNull } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Request as Req, Response as Res } from "express";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USER = "security-smoke@example.com";
const OTHER_USER = "security-smoke-2@example.com";
const SECRET = "security-smoke-session-secret";
process.env.SESSION_SECRET = SECRET;

const { encodeSession } = await import("../server/src/auth/session.ts");
const { verifyIapAssertion } = await import("../server/src/auth/iap.ts");
const { limitVoiceCalls, limitXaiCalls } = await import(
  "../server/src/api/rateLimit.ts"
);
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

const IAP_AUDIENCE = "/projects/1/global/backendServices/2";
const GOOGLE_CLIENT_ID = "security-smoke.apps.googleusercontent.com";
const iapKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
const otherKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
const iapKeySet = {
  k1: iapKey.publicKey.export({ type: "spki", format: "pem" }),
};

function iapToken(over: object = {}, key = iapKey.privateKey): string {
  const b64 = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://cloud.google.com/iap",
    aud: IAP_AUDIENCE,
    email: USER,
    iat: now,
    exp: now + 300,
    ...over,
  };
  const data = `${b64({ alg: "ES256", kid: "k1" })}.${b64(claims)}`;
  const sig = sign("sha256", Buffer.from(data), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${data}.${sig.toString("base64url")}`;
}

/**
 * Loaded into each spawned app before its own code: stands in for Google's
 * key and token endpoints, and blocks every other non-local request.
 */
const googleStub = `data:text/javascript,${encodeURIComponent(`
  const realFetch = globalThis.fetch;
  const tokens = ${JSON.stringify({
    "good-token": { aud: GOOGLE_CLIENT_ID },
    "other-client-token": { aud: "other-client" },
  })};
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return realFetch(input, init);
    if (url.href === "https://www.gstatic.com/iap/verify/public_key") {
      return Response.json(${JSON.stringify(iapKeySet)});
    }
    if (url.origin + url.pathname === "https://oauth2.googleapis.com/tokeninfo") {
      const token = url.searchParams.get("id_token");
      if (token === "network-error") throw new TypeError("fetch failed");
      if (token === "google-500") return new Response("oops", { status: 500 });
      if (token === "google-not-json") return new Response("oops");
      if (token === "google-hangs") {
        return new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason));
        });
      }
      const known = tokens[token];
      if (!known) return Response.json({ error: "invalid_token" }, { status: 400 });
      return Response.json({
        iss: "https://accounts.google.com",
        email: ${JSON.stringify(USER)},
        email_verified: "true",
        exp: String(Math.floor(Date.now() / 1000) + 300),
        ...known,
      });
    }
    throw new Error("blocked outbound request in test: " + url.origin);
  };
`)}`;

const running = new Set<ChildProcess>();

function spawnApp(port: number, env: Record<string, string>): ChildProcess {
  const child = spawn(
    process.execPath,
    ["--import", googleStub, "--import", "tsx", "server/src/index.ts"],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        // Keep a local .env out of the test servers.
        DOTENV_CONFIG_PATH: devNull,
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
  run: (base: string, child: ChildProcess) => Promise<void>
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
    await run(base, child);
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
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let keyFetches = 0;
  let keysDown = false;
  globalThis.fetch = async () => {
    keyFetches++;
    if (keysDown) throw new Error("keys unavailable");
    return Response.json(iapKeySet);
  };
  try {
    delete process.env.IAP_AUDIENCE;
    assert(
      (await verifyIapAssertion(iapToken())) === null,
      "IAP assertion needs IAP_AUDIENCE"
    );
    process.env.IAP_AUDIENCE = IAP_AUDIENCE;
    const both = await Promise.all([
      verifyIapAssertion(iapToken()),
      verifyIapAssertion(iapToken()),
    ]);
    assert(
      both.every((email) => email === USER),
      "valid IAP assertions are accepted"
    );
    const bad: Array<[string, string]> = [
      ["wrong key", iapToken({}, otherKey.privateKey)],
      ["wrong audience", iapToken({ aud: "other" })],
      ["wrong issuer", iapToken({ iss: "other" })],
      ["expired", iapToken({ exp: Math.floor(Date.now() / 1000) - 300 })],
    ];
    for (const [name, value] of bad) {
      assert(
        (await verifyIapAssertion(value)) === null,
        `IAP assertion rejected: ${name}`
      );
    }
    assert(keyFetches === 1, "IAP keys are cached");

    keysDown = true;
    Date.now = () => realNow() + 2 * 60 * 60 * 1000;
    const afterFailure = await verifyIapAssertion(iapToken());
    assert(
      keyFetches === 2 && afterFailure === USER,
      "a failed key refresh falls back to the cached key"
    );
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
    delete process.env.IAP_AUDIENCE;
  }
}

async function iapHttpChecks(base: string): Promise<void> {
  const me = (headers: Record<string, string>) =>
    fetch(`${base}/api/me`, { headers });
  const plain = { "X-Goog-Authenticated-User-Email": `accounts.google.com:${USER}` };
  assert(
    (await me(plain)).status === 401,
    "flag on: plain identity header is still ignored"
  );
  const good = await me({ "x-goog-iap-jwt-assertion": iapToken() });
  const user = (await good.json()) as { email?: string; source?: string };
  assert(
    good.status === 200 && user.email === USER && user.source === "iap",
    "flag on: valid assertion is accepted"
  );
  const bad = iapToken({}, otherKey.privateKey);
  assert(
    (await me({ ...plain, "x-goog-iap-jwt-assertion": bad })).status === 401,
    "flag on: badly signed assertion is rejected"
  );
}

async function googleSignInChecks(
  base: string,
  child: ChildProcess
): Promise<void> {
  const signIn = (body: object) =>
    fetch(`${base}/api/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const post = (body?: string) =>
    fetch(`${base}/api/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
  const expectError = async (
    name: string,
    pending: Promise<Response>,
    status: number
  ) => {
    const res = await pending;
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    assert(
      res.status === status && body.error && !res.headers.has("set-cookie"),
      `Google sign-in gives ${status} with a JSON error and no cookie: ${name}`
    );
  };
  // Takes the full 10 s timeout, so it runs beside the other checks.
  const hang = expectError("Google hangs", signIn({ idToken: "google-hangs" }), 502);
  await expectError("missing body", post(), 400);
  await expectError("empty body", post(""), 400);
  await expectError("empty object", post("{}"), 400);
  await expectError("malformed JSON", post('{"idToken":'), 400);
  for (const value of [
    "null",
    "0",
    "123",
    "true",
    "[]",
    '["good-token"]',
    "{}",
    '{"toString":null}',
  ]) {
    await expectError(`idToken ${value}`, post(`{"idToken":${value}}`), 400);
  }
  await expectError("unpaired surrogate", post('{"idToken":"\\ud800"}'), 401);
  await expectError("network error", signIn({ idToken: "network-error" }), 502);
  await expectError("Google 500", signIn({ idToken: "google-500" }), 502);
  await expectError(
    "unreadable Google reply",
    signIn({ idToken: "google-not-json" }),
    502
  );

  const refused: Array<[string, object]> = [
    ["malformed token", { idToken: "not-a-token" }],
    ["token for another client", { idToken: "other-client-token" }],
  ];
  for (const [name, body] of refused) {
    const res = await signIn(body);
    assert(
      res.status === 401 && !res.headers.has("set-cookie"),
      `Google sign-in refused without a cookie: ${name}`
    );
  }
  const res = await signIn({ idToken: "good-token" });
  const set = res.headers.get("set-cookie") || "";
  assert(
    res.status === 200 && /HttpOnly/.test(set) && /Secure/.test(set),
    "Google sign-in sets a secure session cookie"
  );
  const me = await fetch(`${base}/api/me`, {
    headers: { Cookie: set.split(";")[0] },
  });
  assert(me.status === 200, "the new session cookie works");

  await hang;
  const alive = await fetch(`${base}/healthz`).catch(() => null);
  assert(
    alive?.ok && child.exitCode === null && child.signalCode === null,
    "the server is still running after every sign-in failure"
  );
}

const XAI_POSTS = [
  "/api/games",
  "/api/games/none/action",
  "/api/games/none/crew/portraits",
  "/api/games/none/crew/advice",
  "/api/profiles/none/continue",
];
const VOICE_POST = "/api/games/none/voice/speak";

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
  for (const route of [...XAI_POSTS, VOICE_POST]) {
    const res = await fetch(base + route, { method: "POST" });
    assert(res.status === 401, `POST ${route} requires sign-in`);
  }
  assert(calls() === 0, "signed-out requests send nothing to xAI");

  const send = (route: string, method = "POST") =>
    fetch(base + route, { method, headers: cookie });
  const repeat = async (times: number, route: string, method?: string) => {
    const statuses: number[] = [];
    for (let i = 0; i < times; i++) {
      const res = await send(route, method);
      await res.arrayBuffer();
      statuses.push(res.status);
    }
    return statuses;
  };

  // 404: the run does not exist, so the request got past the limiter.
  const voice = await repeat(239, VOICE_POST);
  assert(voice.every((s) => s === 404), "239 voice requests are not limited");
  const status = await repeat(60, "/api/ai/status", "GET");
  assert(
    status.every((s) => s === 200),
    "60 other AI requests fit beside heavy voice use"
  );
  assert(calls() === 60, "each allowed status check reaches the xAI stub");
  const limited = await send("/api/ai/status", "GET");
  const limitedBody = (await limited.json()) as {
    error?: string;
    retryAfter?: number;
  };
  assert(
    limited.status === 429 && limitedBody.error && limitedBody.retryAfter,
    "61st request gets 429 with a JSON error"
  );
  for (const route of XAI_POSTS) {
    assert((await send(route)).status === 429, `POST ${route} shares the limit`);
  }
  assert(calls() === 60, "limited requests send nothing to xAI");
  const lastVoice = await repeat(2, VOICE_POST);
  assert(
    lastVoice[0] === 404 && lastVoice[1] === 429,
    "voice has its own limit of 240"
  );
  const other = { Cookie: `sta_session=${encodeSession(OTHER_USER)}` };
  const second = await fetch(`${base}/api/ai/status`, { headers: other });
  assert(second.status === 200, "another user has a separate limit");
  const games = await fetch(`${base}/api/games`, { headers: cookie });
  assert(games.status === 200, "routes that do not call xAI are not limited");
}

const CREW = [1, 2, 3, 4, 5].map((n) => `security-smoke-cap${n}@example.com`);

/** Send requests one after another and return their statuses. */
async function sendAs(
  base: string,
  email: string,
  times: number,
  route: string,
  method = "POST"
): Promise<number[]> {
  const headers = { Cookie: `sta_session=${encodeSession(email)}` };
  const statuses: number[] = [];
  for (let i = 0; i < times; i++) {
    const res = await fetch(base + route, { method, headers });
    await res.arrayBuffer();
    statuses.push(res.status);
  }
  return statuses;
}

const only = (statuses: number[], status: number) =>
  statuses.every((s) => s === status);

async function assertBusy(base: string, email: string, route: string, method: string) {
  const res = await fetch(base + route, {
    method,
    headers: { Cookie: `sta_session=${encodeSession(email)}` },
  });
  const body = (await res.json()) as { error?: string; reason?: string };
  const wait = Number(res.headers.get("retry-after"));
  assert(
    res.status === 429 &&
      wait >= 1 &&
      wait <= 60 &&
      body.error === "The bridge computer is busy. Try again shortly." &&
      !body.reason,
    `${route} over the global limit gives a friendly 429 with Retry-After`
  );
}

/**
 * One fast player's minute: six turns, each narrated and with crew lines.
 * Each step has the status its route gives once past sign-in and the limiter:
 * there is no AI key (503), no such game (404), and no request body (400).
 */
async function playMinute(
  base: string,
  email: string
): Promise<{ sent: number; wrong: string[] }> {
  const voicePerTurn = Math.ceil(1600 / 420) + 2 * Math.ceil(300 / 360);
  const turn: Array<[string, number, number]> = [
    ["/api/games/none/action", 1, 400],
    [VOICE_POST, voicePerTurn, 404],
  ];
  const steps: Array<[string, number, number]> = [
    ["/api/ai/status", 1, 200],
    ["/api/profiles/none/continue", 1, 503],
    ["/api/games", 1, 503],
    ["/api/games/none/crew/portraits", 1, 404],
    ...Array.from({ length: 6 }, () => turn).flat(),
    ["/api/games/none/crew/advice", 2, 400],
    [VOICE_POST, 2, 404],
  ];
  let sent = 0;
  const wrong: string[] = [];
  for (const [route, times, expected] of steps) {
    const method = route === "/api/ai/status" ? "GET" : "POST";
    for (const status of await sendAs(base, email, times, route, method)) {
      sent++;
      if (status !== expected) wrong.push(`${route} ${status}, not ${expected}`);
    }
  }
  return { sent, wrong };
}

async function normalPlayChecks(base: string): Promise<void> {
  const one = await playMinute(base, CREW[0]);
  assert(
    one.sent === 50 && !one.wrong.length,
    `one player's minute (${one.sent} requests) gets past every limit ${one.wrong}`
  );
  const rest = await Promise.all(CREW.slice(1).map((e) => playMinute(base, e)));
  const wrong = rest.flatMap((r) => r.wrong);
  assert(!wrong.length, `five players in the same minute get past every limit ${wrong}`);
}

const LIMIT_VARS = [
  "XAI_RATE_LIMIT_PER_MIN",
  "VOICE_RATE_LIMIT_PER_MIN",
  "XAI_GLOBAL_LIMIT_PER_MIN",
  "VOICE_GLOBAL_LIMIT_PER_MIN",
];

/** The global budgets empty and refill with the clock, without waiting. */
function windowResetChecks(): void {
  // Check the defaults, whatever limits the shell exports.
  const saved = LIMIT_VARS.map((name) => [name, process.env[name]] as const);
  for (const name of LIMIT_VARS) delete process.env[name];
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    for (const [name, limiter, cap] of [
      ["AI", limitXaiCalls, 120],
      ["voice", limitVoiceCalls, 480],
    ] as const) {
      const attempt = (email: string) => {
        let status = 200;
        const req = { user: { email } } as unknown as Req;
        const res = {
          setHeader() {},
          status(code: number) {
            status = code;
            return this;
          },
          json() {},
        } as unknown as Res;
        limiter(req, res, () => {});
        return status;
      };
      const fill = () =>
        Array.from({ length: cap }, (_, i) => attempt(CREW[i % 4]));
      assert(only(fill(), 200), `${name}: the global limit allows ${cap}`);
      now += 59_999;
      assert(attempt(CREW[4]) === 429, `${name}: still limited just before a minute`);
      now += 1;
      assert(only(fill(), 200), `${name}: the full limit is back after a minute`);
      assert(attempt(CREW[4]) === 429, `${name}: and it applies again`);
    }
  } finally {
    Date.now = realNow;
    for (const [name, value] of saved) {
      if (value !== undefined) process.env[name] = value;
    }
  }
}

async function globalXaiChecks(base: string, calls: () => number): Promise<void> {
  const [a, b, c, d] = CREW;
  const status = (email: string, times: number) =>
    sendAs(base, email, times, "/api/ai/status", "GET");
  const used = [
    ...(await status(a, 50)),
    ...(await status(b, 50)),
    ...(await status(c, 20)),
  ];
  assert(only(used, 200), "three users share 120 AI requests");
  await assertBusy(base, c, "/api/ai/status", "GET");
  for (const route of XAI_POSTS) await assertBusy(base, d, route, "POST");
  assert(calls() === 120, "requests over the global limit send nothing to xAI");
  assert(
    only(await sendAs(base, c, 5, VOICE_POST), 404),
    "voice still works when the AI limit is reached"
  );
  assert(
    only(await sendAs(base, c, 1, "/api/games", "GET"), 200),
    "saved games still load when the AI limit is reached"
  );
}

async function globalVoiceChecks(base: string): Promise<void> {
  const [a, b, c] = CREW;
  const used = (
    await Promise.all([
      sendAs(base, a, 200, VOICE_POST),
      sendAs(base, b, 200, VOICE_POST),
      sendAs(base, c, 80, VOICE_POST),
    ])
  ).flat();
  assert(only(used, 404), "three users share 480 voice requests");
  await assertBusy(base, c, VOICE_POST, "POST");
  assert(
    only(await sendAs(base, c, 60, "/api/ai/status", "GET"), 200),
    "AI requests still work when the voice limit is reached"
  );
}

async function globalEnvChecks(base: string): Promise<void> {
  const [a, b] = CREW;
  const action = "/api/games/none/action";
  const statuses = [
    ...(await sendAs(base, a, 4, action)),
    ...(await sendAs(base, b, 2, action)),
    ...(await sendAs(base, a, 2, VOICE_POST)),
  ];
  assert(
    statuses.join() === "400,400,429,429,400,429,404,429",
    "global limits can be set by env, and refused requests do not use them up"
  );
}

try {
  windowResetChecks();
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
  await withApp(
    { TRUST_IAP_HEADER: "1", IAP_AUDIENCE },
    iapHttpChecks
  );
  await withApp(
    { XAI_RATE_LIMIT_PER_MIN: "1", VOICE_RATE_LIMIT_PER_MIN: "2" },
    async (base) => {
      const statuses: number[] = [];
      for (const route of [
        ...Array(2).fill(XAI_POSTS[1]),
        ...Array(3).fill(VOICE_POST),
      ]) {
        const res = await fetch(base + route, { method: "POST", headers: cookie });
        statuses.push(res.status);
      }
      assert(
        statuses.join() === "400,429,404,404,429",
        "both limits can be set by env"
      );
    }
  );
  const signInRun = withApp({ GOOGLE_CLIENT_ID }, googleSignInChecks);
  const xaiRun = withXaiStub((url, calls) =>
    withApp(
      {
        XAI_API_KEY: "local-stub",
        XAI_BASE_URL: url,
        ALLOWED_USERS: `${USER},${OTHER_USER}`,
      },
      (base) => xaiChecks(base, calls)
    )
  );
  const allowCrew = { ALLOWED_USERS: CREW.join() };
  await Promise.all([
    signInRun,
    xaiRun,
    // No AI key: new game and continue stop after the limiter.
    withApp(allowCrew, normalPlayChecks),
    withXaiStub((url, calls) =>
      withApp(
        { ...allowCrew, XAI_API_KEY: "local-stub", XAI_BASE_URL: url },
        (base) => globalXaiChecks(base, calls)
      )
    ),
    withApp(allowCrew, globalVoiceChecks),
    withApp(
      {
        ...allowCrew,
        XAI_RATE_LIMIT_PER_MIN: "2",
        XAI_GLOBAL_LIMIT_PER_MIN: "3",
        VOICE_GLOBAL_LIMIT_PER_MIN: "1",
      },
      globalEnvChecks
    ),
  ]);
} finally {
  for (const child of running) child.kill();
  for (const email of [USER, OTHER_USER, ...CREW]) {
    await rm(userDataRoot(email), { recursive: true, force: true });
  }
}

if (failed) {
  console.error(`\n${failed} security check(s) failed`);
  process.exit(1);
}
console.log("\nAll security checks passed");
