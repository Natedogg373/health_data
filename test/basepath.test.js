"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { describe, it, before, after } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { createApp } = require("../server/app");
const { COOKIE_NAME } = require("../server/auth");
const { normalizeBasePath } = require("../server/basepath");
const { needsRebuild, dashboardPath } = require("../server/dashboard");

const REPO = path.resolve(__dirname, "..");
const TOKEN = "test-token-basepath";
const PASSWORD = "correct-horse-battery";
const SESSION_SECRET = "test-session-secret-at-least-32-chars";
const PORTFOLIO = "https://nate.example";
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "health-basepath-test-"));
const DATA_DIR = path.join(WORK, "data");

before(() => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(path.join(DATA_DIR, "training.db"));
  db.exec(fs.readFileSync(path.join(REPO, "schema", "schema.sql"), "utf8"));
  db.exec(fs.readFileSync(path.join(REPO, "test", "fixtures", "seed.sql"), "utf8"));
  db.close();
  fs.copyFileSync(path.join(REPO, "index.html"), path.join(DATA_DIR, "index.html"));
});

after(() => {
  fs.rmSync(WORK, { recursive: true, force: true });
});

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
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
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function login(base, pathname, next, headers = {}) {
  const params = new URLSearchParams({ password: PASSWORD });
  if (next !== undefined) params.set("next", next);
  return request(base, pathname, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: params.toString(),
  });
}

function cookies(res) {
  return typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
}

function sessionCookie(res) {
  return cookies(res).find((c) => c.startsWith(`${COOKIE_NAME}=`)) || "";
}

function app(overrides = {}) {
  return createApp({
    apiToken: TOKEN,
    dataDir: DATA_DIR,
    repoRoot: REPO,
    healthDataPassword: PASSWORD,
    sessionSecret: SESSION_SECRET,
    portfolioUrl: PORTFOLIO,
    ...overrides,
  });
}

async function withServer(overrides, fn) {
  const { server, base } = await listen(app(overrides));
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("base path helpers", () => {
  it("normalizes BASE_PATH values", () => {
    assert.equal(normalizeBasePath(undefined), "");
    assert.equal(normalizeBasePath(""), "");
    assert.equal(normalizeBasePath("/"), "");
    assert.equal(normalizeBasePath("/training"), "/training");
    assert.equal(normalizeBasePath("training/"), "/training");
    assert.equal(normalizeBasePath("/training/"), "/training");
    assert.equal(normalizeBasePath("//evil"), "");
    assert.equal(normalizeBasePath("/../x"), "");
  });

  it("uses a unique cookie name, not a generic session name", () => {
    assert.equal(COOKIE_NAME, "health_data_session");
  });
});

describe("unprefixed (BASE_PATH empty)", () => {
  it("serves pages, assets, API and health at the root and links to the external portfolio", async () => {
    await withServer({ basePath: "" }, async (base) => {
      const health = await request(base, "/health");
      assert.equal(health.status, 200);

      const anon = await request(base, "/");
      assert.equal(anon.status, 303);
      assert.equal(anon.headers.get("location"), `${PORTFOLIO}/?app=health-data&next=%2F`);

      const page = await request(base, "/", { token: TOKEN });
      assert.equal(page.status, 200);
      assert.match(page.text, /<a class="portfolio-link" href="https:\/\/nates-portfolio\.pages\.dev">/);

      const photo = await request(base, "/dashboard/assets/asics-gel-cumulus-26-black-safety-yellow.jpg", { token: TOKEN });
      assert.equal(photo.status, 200);

      const api = await request(base, "/api/health", { token: TOKEN });
      assert.equal(api.status, 200);

      const res = await login(base, "/auth/login", "/");
      assert.equal(res.status, 303);
      assert.equal(res.headers.get("location"), "/");
      const cookie = sessionCookie(res);
      assert.match(cookie, /Path=\/(;|$)/);
      const withCookie = await request(base, "/api/health", { headers: { Cookie: cookie.split(";")[0] } });
      assert.equal(withCookie.status, 200);
    });
  });

  it("ignores the old hd_session cookie", async () => {
    await withServer({ basePath: "" }, async (base) => {
      const res = await login(base, "/auth/login", "/");
      const value = sessionCookie(res).split(";")[0].split("=").slice(1).join("=");
      const legacy = await request(base, "/", { headers: { Cookie: `hd_session=${value}` } });
      assert.equal(legacy.status, 303);
      assert.ok(cookies(res).some((c) => /^hd_session=;/.test(c)), "login clears the legacy cookie");
    });
  });
});

describe("prefixed (BASE_PATH=/training)", () => {
  const opts = { basePath: "/training" };
  const fwd = {
    "X-Forwarded-Prefix": "/training",
    "X-Forwarded-Proto": "https",
    "X-Forwarded-Host": "projectserver.tail6f8e33.ts.net",
  };

  it("serves health, pages, assets and API under /training and still at the root for container probes", async () => {
    await withServer(opts, async (base) => {
      for (const p of ["/training/health", "/health"]) {
        const health = await request(base, p);
        assert.equal(health.status, 200, p);
        assert.deepEqual(health.json, { ok: true });
      }

      const bare = await request(base, "/training");
      assert.equal(bare.status, 308);
      assert.equal(bare.headers.get("location"), "/training/");

      const page = await request(base, "/training/", { token: TOKEN });
      assert.equal(page.status, 200);
      assert.match(page.text, /Training Dashboard/);
      assert.match(page.text, /<a class="portfolio-link" href="\/">/);
      assert.match(page.text, /dashboard\/assets\/asics-gel-cumulus-26-black-safety-yellow\.jpg/);
      const rootRelative = [...page.text.matchAll(/(?:href|src|action)="\/(?!\/)[^"]*"/g)].map((m) => m[0]);
      assert.deepEqual(rootRelative, ['href="/"'], "only the Portfolio link may point at the origin root");

      const photo = await request(base, "/training/dashboard/assets/asics-gel-cumulus-26-black-safety-yellow.jpg", { token: TOKEN });
      assert.equal(photo.status, 200);
      assert.match(photo.headers.get("content-type") || "", /image\/jpeg/);

      const api = await request(base, "/training/api/health", { token: TOKEN });
      assert.equal(api.status, 200);
      assert.equal(api.json.ok, true);

      const anonApi = await request(base, "/training/api/health");
      assert.equal(anonApi.status, 401);

      const importStatus = await request(base, "/training/api/import", { token: TOKEN });
      assert.equal(importStatus.status, 200);

      const noPrefixPage = await request(base, "/", { token: TOKEN });
      assert.equal(noPrefixPage.status, 200);
    });
  });

  it("redirects unauthenticated /training/ to the same-origin portfolio using forwarded proto and host", async () => {
    await withServer(opts, async (base) => {
      const res = await request(base, "/training/", { headers: fwd });
      assert.equal(res.status, 303);
      assert.equal(
        res.headers.get("location"),
        "https://projectserver.tail6f8e33.ts.net/?app=health-data&next=%2Ftraining%2F",
      );

      const deep = await request(base, "/training/dashboard/assets/asics-gel-cumulus-26-black-safety-yellow.jpg", { headers: fwd });
      assert.equal(deep.status, 303);
      assert.match(deep.headers.get("location") || "", /next=%2Ftraining%2Fdashboard%2Fassets/);
    });
  });

  it("logs in under the prefix with cookie Path=/training and redirects back under the prefix", async () => {
    await withServer(opts, async (base) => {
      for (const next of ["/", "/training", "/training/", "/training/#shoes", undefined]) {
        const res = await login(base, "/training/auth/login", next, fwd);
        assert.equal(res.status, 303, String(next));
        const loc = res.headers.get("location");
        if (next === "/training/#shoes") assert.equal(loc, "/training/#shoes");
        else assert.equal(loc, "/training/", String(next));
        const cookie = sessionCookie(res);
        assert.match(cookie, /Path=\/training(;|$)/);
        assert.match(cookie, /Secure/i);
        assert.match(cookie, /HttpOnly/i);
        const pair = cookie.split(";")[0];
        const page = await request(base, "/training/", { headers: { Cookie: pair } });
        assert.equal(page.status, 200);
        const api = await request(base, "/training/api/runs?limit=1", { headers: { Cookie: pair } });
        assert.equal(api.status, 200);
      }

      const evil = await login(base, "/training/auth/login", "https://evil.example", fwd);
      assert.equal(evil.headers.get("location"), "/training/");

      const wrong = await request(base, "/training/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", ...fwd, "X-Forwarded-For": "203.0.113.77" },
        body: "password=nope&next=%2Ftraining%2F",
      });
      assert.equal(wrong.status, 303);
      assert.equal(
        wrong.headers.get("location"),
        "https://projectserver.tail6f8e33.ts.net/apps/health-data?error=wrong-password",
      );

      const ok = await login(base, "/training/auth/login", "/training/", fwd);
      const logout = await request(base, "/training/auth/logout", {
        headers: { Cookie: sessionCookie(ok).split(";")[0], ...fwd },
      });
      assert.equal(logout.status, 303);
      assert.equal(logout.headers.get("location"), "https://projectserver.tail6f8e33.ts.net/?app=health-data");
      assert.match(sessionCookie(logout), /Path=\/training(;|$)/);
    });
  });

  it("honors X-Forwarded-Prefix when BASE_PATH is unset", async () => {
    await withServer({ basePath: "" }, async (base) => {
      const page = await request(base, "/training/", { token: TOKEN, headers: { "X-Forwarded-Prefix": "/training" } });
      assert.equal(page.status, 200);
      assert.match(page.text, /<a class="portfolio-link" href="\/">/);

      const anon = await request(base, "/training/", { headers: fwd });
      assert.equal(anon.status, 303);
      assert.equal(
        anon.headers.get("location"),
        "https://projectserver.tail6f8e33.ts.net/?app=health-data&next=%2Ftraining%2F",
      );

      const res = await login(base, "/training/auth/login", "/", fwd);
      assert.equal(res.headers.get("location"), "/training/");
      assert.match(sessionCookie(res), /Path=\/training(;|$)/);

      const plain = await request(base, "/", { token: TOKEN });
      assert.match(plain.text, /href="https:\/\/nates-portfolio\.pages\.dev"/);
    });
  });

  it("does not treat a lookalike path as the prefix", async () => {
    await withServer(opts, async (base) => {
      const res = await request(base, "/trainingx/", { token: TOKEN });
      assert.equal(res.status, 404);
    });
  });
});

describe("dashboard rebuild after a code deploy", () => {
  it("rebuilds when a generator input is newer than the persisted HTML", () => {
    const dir = fs.mkdtempSync(path.join(WORK, "rebuild-"));
    const repo = fs.mkdtempSync(path.join(WORK, "repo-"));
    fs.mkdirSync(path.join(repo, "dashboard"));
    fs.writeFileSync(path.join(dir, "training.db"), "");
    const out = dashboardPath(dir);
    fs.writeFileSync(out, "<html></html>");
    const old = new Date(Date.now() - 120_000);
    const mid = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(dir, "training.db"), old, old);
    fs.utimesSync(out, mid, mid);
    const tpl = path.join(repo, "dashboard", "template.html");
    fs.writeFileSync(tpl, "tpl");
    fs.utimesSync(tpl, old, old);
    assert.equal(needsRebuild(dir, out, repo), false);
    const fresh = new Date();
    fs.utimesSync(tpl, fresh, fresh);
    assert.equal(needsRebuild(dir, out, repo), true);
  });
});
