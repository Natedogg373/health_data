"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { describe, it, before, after, beforeEach } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { createApp } = require("../server/app");
const {
  COOKIE_NAME,
  DEFAULT_PORTFOLIO_URL,
  MAX_FAILED_ATTEMPTS,
  resetRateLimits,
  safeNextPath,
} = require("../server/auth");

const REPO = path.resolve(__dirname, "..");
const TOKEN = "test-token-fixture";
const PASSWORD = "correct-horse-battery";
const SESSION_SECRET = "test-session-secret-at-least-32-chars";
const PORTFOLIO = "https://nate.example";
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "health-auth-test-"));
const DATA_DIR = path.join(WORK, "data");
const DB_PATH = path.join(DATA_DIR, "training.db");

function buildFixtureDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const schema = fs.readFileSync(path.join(REPO, "schema", "schema.sql"), "utf8");
  const seed = fs.readFileSync(path.join(REPO, "test", "fixtures", "seed.sql"), "utf8");
  const db = new DatabaseSync(DB_PATH);
  db.exec(schema);
  db.exec(seed);
  db.close();
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, base: `http://127.0.0.1:${port}`, port });
    });
  });
}

async function request(base, pathname, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await fetch(`${base}${pathname}`, {
    method: options.method || "GET",
    headers,
    body: options.body,
    redirect: "manual",
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json, res };
}

function loginBody({ password = PASSWORD, next } = {}) {
  const params = new URLSearchParams();
  params.set("password", password);
  if (next !== undefined) params.set("next", next);
  return params.toString();
}

async function postLogin(base, { password, next, headers, json } = {}) {
  if (json) {
    return request(base, "/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(headers || {}),
      },
      body: JSON.stringify({
        password: password ?? PASSWORD,
        ...(next !== undefined ? { next } : {}),
      }),
    });
  }
  return request(base, "/auth/login", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(headers || {}),
    },
    body: loginBody({ password, next }),
  });
}

function setCookieHeader(resLike) {
  const headers = resLike.headers || resLike;
  const list = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  return list.find((row) => row.startsWith(`${COOKIE_NAME}=`)) || "";
}

function cookiePair(resLike) {
  const raw = setCookieHeader(resLike);
  if (!raw) return "";
  return raw.split(";")[0];
}

function createGatedApp(overrides = {}) {
  return createApp({
    apiToken: TOKEN,
    dataDir: DATA_DIR,
    repoRoot: REPO,
    python: "python3",
    healthDataPassword: PASSWORD,
    sessionSecret: SESSION_SECRET,
    portfolioUrl: PORTFOLIO,
    ...overrides,
  });
}

describe("safeNextPath", () => {
  it("defaults empty values to / and keeps same-origin paths", () => {
    assert.equal(safeNextPath(), "/");
    assert.equal(safeNextPath(""), "/");
    assert.equal(safeNextPath("/"), "/");
    assert.equal(safeNextPath("/dashboard"), "/dashboard");
    assert.equal(safeNextPath("/?tab=runs"), "/?tab=runs");
  });

  it("rejects open redirects", () => {
    assert.equal(safeNextPath("https://evil.example"), "/");
    assert.equal(safeNextPath("http://evil.example/phish"), "/");
    assert.equal(safeNextPath("//evil.example"), "/");
    assert.equal(safeNextPath("//evil.example/app"), "/");
    assert.equal(safeNextPath("/\\evil.example"), "/");
    assert.equal(safeNextPath("\\\\evil.example"), "/");
    assert.equal(safeNextPath("/map\nLocation: https://evil.example"), "/");
    assert.equal(safeNextPath("/%2f%2fevil.example"), "/");
  });
});

describe("password gate", () => {
  let openServer;
  let openBase;
  let gatedServer;
  let gatedBase;

  before(async () => {
    buildFixtureDb();
    const openApp = createApp({
      apiToken: TOKEN,
      dataDir: DATA_DIR,
      repoRoot: REPO,
      python: "python3",
    });
    ({ server: openServer, base: openBase } = await listen(openApp));

    const gatedApp = createGatedApp();
    ({ server: gatedServer, base: gatedBase } = await listen(gatedApp));
  });

  after(async () => {
    await new Promise((resolve) => openServer.close(resolve));
    await new Promise((resolve) => gatedServer.close(resolve));
    fs.rmSync(WORK, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetRateLimits();
  });

  it("keeps existing open behavior when HEALTH_DATA_PASSWORD is unset", async () => {
    const page = await request(openBase, "/");
    assert.equal(page.status, 200);
    assert.match(page.text, /Training Dashboard/);

    const api = await request(openBase, "/api/health", { token: TOKEN });
    assert.equal(api.status, 200);
    assert.equal(api.json.ok, true);
  });

  it("keeps GET /health public when the gate is enabled", async () => {
    const res = await request(gatedBase, "/health");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true });
  });

  it("redirects unauthenticated / to the portfolio popup", async () => {
    const res = await request(gatedBase, "/");
    assert.equal(res.status, 303);
    assert.equal(
      res.headers.get("location"),
      `${PORTFOLIO}/?app=health-data&next=${encodeURIComponent("/")}`,
    );
  });

  it("returns 401 JSON for unauthenticated /api requests", async () => {
    const res = await request(gatedBase, "/api/health");
    assert.equal(res.status, 401);
    assert.equal(res.json.error, "unauthorized");
  });

  it("sets hd_session and 303s to next on a valid form login", async () => {
    const res = await postLogin(gatedBase, { next: "/" });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/");

    const setCookie = setCookieHeader(res);
    assert.match(setCookie, new RegExp(`^${COOKIE_NAME}=`));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Path=\//i);
    assert.match(setCookie, /Max-Age=7776000/);

    const page = await request(gatedBase, "/", { headers: { Cookie: cookiePair(res) } });
    assert.equal(page.status, 200);
    assert.match(page.text, /Training Dashboard/);
  });

  it("accepts JSON login bodies", async () => {
    const res = await postLogin(gatedBase, { next: "/", json: true });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/");
    assert.ok(setCookieHeader(res));
  });

  it("sets Secure on the session cookie behind HTTPS forwarding", async () => {
    const res = await postLogin(gatedBase, {
      next: "/",
      headers: { "X-Forwarded-Proto": "https" },
    });
    assert.equal(res.status, 303);
    assert.match(setCookieHeader(res), /Secure/i);
  });

  it("redirects a wrong password to the portfolio error URL", async () => {
    const res = await postLogin(gatedBase, { password: "nope", next: "/" });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), `${PORTFOLIO}/apps/health-data?error=wrong-password`);
    assert.equal(setCookieHeader(res), "");
  });

  it("ignores an open-redirect next and sends the session to /", async () => {
    for (const next of ["https://evil.example", "//evil.example", "/\\evil.example"]) {
      const res = await postLogin(gatedBase, { next });
      assert.equal(res.status, 303, next);
      assert.equal(res.headers.get("location"), "/", next);
      assert.ok(setCookieHeader(res), next);
    }
  });

  it("allows Bearer API_TOKEN on pages and /api when the gate is on", async () => {
    const page = await request(gatedBase, "/", { token: TOKEN });
    assert.equal(page.status, 200);
    assert.match(page.text, /Training Dashboard/);

    const api = await request(gatedBase, "/api/health", { token: TOKEN });
    assert.equal(api.status, 200);
    assert.equal(api.json.ok, true);
  });

  it("allows /api with a valid hd_session cookie", async () => {
    const login = await postLogin(gatedBase, { next: "/" });
    const cookie = cookiePair(login);
    assert.ok(cookie);

    const api = await request(gatedBase, "/api/health", { headers: { Cookie: cookie } });
    assert.equal(api.status, 200);
    assert.equal(api.json.ok, true);
  });

  it("rejects a wrong bearer token when the gate is on", async () => {
    const res = await request(gatedBase, "/api/health", { token: "definitely-not-it" });
    assert.equal(res.status, 401);
    assert.equal(res.json.error, "unauthorized");
  });

  it("rate-limits failed login attempts per IP", async () => {
    const headers = { "X-Forwarded-For": "203.0.113.50" };
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      const res = await postLogin(gatedBase, { password: "wrong", headers });
      assert.equal(res.status, 303, `attempt ${i + 1}`);
      assert.match(res.headers.get("location") || "", /wrong-password/);
    }

    const blockedWrong = await postLogin(gatedBase, { password: "wrong", headers });
    assert.equal(blockedWrong.status, 429);

    const blockedRight = await postLogin(gatedBase, { password: PASSWORD, next: "/", headers });
    assert.equal(blockedRight.status, 429);
    assert.equal(setCookieHeader(blockedRight), "");

    const otherIp = await postLogin(gatedBase, {
      password: PASSWORD,
      next: "/",
      headers: { "X-Forwarded-For": "203.0.113.51" },
    });
    assert.equal(otherIp.status, 303);
    assert.equal(otherIp.headers.get("location"), "/");
    assert.ok(setCookieHeader(otherIp));
  });

  it("clears the session cookie on GET /auth/logout", async () => {
    const login = await postLogin(gatedBase, { next: "/" });
    const cookie = cookiePair(login);
    assert.ok(cookie);

    const logout = await request(gatedBase, "/auth/logout", { headers: { Cookie: cookie } });
    assert.equal(logout.status, 303);
    const cleared = setCookieHeader(logout);
    assert.match(cleared, new RegExp(`^${COOKIE_NAME}=`));
    assert.match(cleared, /Max-Age=0|Expires=/i);
    assert.equal(logout.headers.get("location"), `${PORTFOLIO}/?app=health-data`);
  });

  it("defaults PORTFOLIO_URL when unset", async () => {
    const previous = process.env.PORTFOLIO_URL;
    delete process.env.PORTFOLIO_URL;
    const defaultApp = createApp({
      apiToken: TOKEN,
      dataDir: DATA_DIR,
      repoRoot: REPO,
      healthDataPassword: PASSWORD,
      sessionSecret: SESSION_SECRET,
    });
    const { server, base } = await listen(defaultApp);
    try {
      const res = await request(base, "/");
      assert.equal(res.status, 303);
      assert.equal(
        res.headers.get("location"),
        `${DEFAULT_PORTFOLIO_URL}/?app=health-data&next=${encodeURIComponent("/")}`,
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
      if (previous === undefined) delete process.env.PORTFOLIO_URL;
      else process.env.PORTFOLIO_URL = previous;
    }
  });
});
