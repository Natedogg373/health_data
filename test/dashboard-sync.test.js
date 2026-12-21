"use strict";

const { spawnSync } = require("child_process");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { describe, it, before, after } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { createApp } = require("../server/app");
const {
  createDashboardSync,
  dashboardPath,
  needsRebuild,
  resolveDashboardPath,
} = require("../server/dashboard");

const REPO = path.resolve(__dirname, "..");
const TOKEN = "test-token-dashboard-sync";
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "health-dashboard-sync-"));
const FAKE_REPO = path.join(WORK, "repo");
const DATA_DIR = path.join(WORK, "data");
const DB_PATH = path.join(DATA_DIR, "training.db");
const STALE_MARKER = "STALE_DASHBOARD_MARKER_2026-11-07";
const FRESH_DATE = "2026-12-20";

function buildDbWithLatestRun(latestDate) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const schema = fs.readFileSync(path.join(REPO, "schema", "schema.sql"), "utf8");
  const seed = fs.readFileSync(path.join(REPO, "test", "fixtures", "seed.sql"), "utf8");
  const db = new DatabaseSync(DB_PATH);
  db.exec(schema);
  db.exec(seed);
  db.prepare(
    `
    INSERT INTO workouts (
      id, activity_type, start_at, end_at, start_date_local, local_date,
      duration_sec, distance_m, energy_kcal, source_id, device, route_file, creation_date
    ) VALUES (
      'run-fresh', 'HKWorkoutActivityTypeRunning',
      ? || 'T12:00:00+00:00', ? || 'T12:40:00+00:00',
      ? || ' 07:00:00 -0500', ?,
      2400, 8046.72, 500, 1, 'Watch', NULL, ? || ' 07:40:00 -0500'
    )
    `,
  ).run(latestDate, latestDate, latestDate, latestDate, latestDate);
  db.prepare(
    `
    INSERT INTO daily_metrics (local_date, resting_hr, hrv_sdnn, vo2_max, sleep_total_min, steps)
    VALUES (?, 50, 55, 49.0, 420, 10000)
    `,
  ).run(latestDate);
  db.close();
}

function writeStaleRepoDashboard() {
  fs.mkdirSync(FAKE_REPO, { recursive: true });
  // Minimal shell the server can serve before startup rebuild finishes.
  fs.writeFileSync(
    path.join(FAKE_REPO, "index.html"),
    `<!doctype html><html><body><h1>Training Dashboard</h1><p>${STALE_MARKER}</p></body></html>`,
    "utf8",
  );
  // Point the Python builder at real dashboard sources via a tiny shim repo:
  // copy only what build_dashboard needs, or symlink parse/dashboard/schema.
  for (const name of ["dashboard", "parse", "schema"]) {
    fs.symlinkSync(path.join(REPO, name), path.join(FAKE_REPO, name));
  }
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, base: `http://127.0.0.1:${port}` });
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
  return { status: res.status, headers: res.headers, text, json };
}

describe("dashboard persistence across redeploys", () => {
  before(() => {
    buildDbWithLatestRun(FRESH_DATE);
    writeStaleRepoDashboard();
  });

  after(() => {
    fs.rmSync(WORK, { recursive: true, force: true });
  });

  it("needsRebuild when persistent HTML is missing or older than the DB", () => {
    const out = dashboardPath(DATA_DIR);
    assert.equal(fs.existsSync(out), false);
    assert.equal(needsRebuild(DATA_DIR, out), true);

    // Simulate an old volume HTML that predates the DB (do not bump DB mtime
    // into the future — later tests share this fixture file).
    fs.writeFileSync(out, "<html>old</html>", "utf8");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(out, past, past);
    assert.equal(needsRebuild(DATA_DIR, out), true);

    fs.rmSync(out, { force: true });
  });

  it("resolveDashboardPath prefers /data/index.html over the image copy", () => {
    const out = dashboardPath(DATA_DIR);
    assert.equal(resolveDashboardPath(DATA_DIR, FAKE_REPO), path.join(FAKE_REPO, "index.html"));
    fs.writeFileSync(out, "<html>persistent</html>", "utf8");
    assert.equal(resolveDashboardPath(DATA_DIR, FAKE_REPO), out);
    fs.rmSync(out, { force: true });
  });

  it("startup rebuild serves fresh DB dates after a redeploy (stale image HTML)", async () => {
    assert.equal(fs.existsSync(dashboardPath(DATA_DIR)), false);

    const app = createApp({
      apiToken: TOKEN,
      dataDir: DATA_DIR,
      repoRoot: FAKE_REPO,
      python: "python3",
      syncDashboardOnStart: true,
    });
    const { server, base } = await listen(app);

    try {
      // /health must stay fast and public even while Python rebuilds.
      const health = await request(base, "/health");
      assert.equal(health.status, 200);
      assert.deepEqual(health.json, { ok: true });

      const syncResult = await app.locals.dashboardSyncPromise;
      assert.ok(syncResult);
      assert.equal(syncResult.rebuilt, true);
      assert.equal(fs.existsSync(dashboardPath(DATA_DIR)), true);

      const page = await request(base, "/");
      assert.equal(page.status, 200);
      assert.match(page.text, /Training Dashboard/);
      assert.match(page.text, new RegExp(FRESH_DATE));
      assert.doesNotMatch(page.text, new RegExp(STALE_MARKER));

      // Persisted on the volume, not only under the ephemeral repo/image tree.
      const persisted = fs.readFileSync(dashboardPath(DATA_DIR), "utf8");
      assert.match(persisted, new RegExp(FRESH_DATE));
      assert.doesNotMatch(
        fs.readFileSync(path.join(FAKE_REPO, "index.html"), "utf8"),
        new RegExp(FRESH_DATE),
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("skips rebuild when persistent HTML is already newer than the DB", async () => {
    const sync = createDashboardSync({
      repoRoot: FAKE_REPO,
      dataDir: DATA_DIR,
      python: "python3",
    });
    // Ensure a current HTML exists from the previous test (or rebuild once).
    await sync.ensure({ force: true });
    const first = await sync.ensure();
    assert.equal(first.rebuilt, false);
    assert.equal(first.skipped, true);
  });

  it("POST /api/import writes the dashboard to the data volume by default", async () => {
    const importDir = fs.mkdtempSync(path.join(os.tmpdir(), "health-import-dash-"));
    const zipPath = path.join(importDir, "export.zip");
    const staging = path.join(importDir, "apple_health_export");
    fs.mkdirSync(staging);
    fs.copyFileSync(
      path.join(REPO, "test", "fixtures", "minimal-export.xml"),
      path.join(staging, "export.xml"),
    );
    const zip = spawnSync("python3", ["-m", "zipfile", "-c", zipPath, "apple_health_export"], {
      cwd: importDir,
      encoding: "utf8",
    });
    assert.equal(zip.status, 0, zip.stderr);

    const importData = path.join(importDir, "data");
    fs.mkdirSync(importData);
    // Stale image HTML only — import must land on the volume path.
    const imageRepo = path.join(importDir, "image");
    fs.mkdirSync(imageRepo);
    fs.writeFileSync(
      path.join(imageRepo, "index.html"),
      `<!doctype html><html><body>${STALE_MARKER}</body></html>`,
      "utf8",
    );
    for (const name of ["dashboard", "parse", "schema", "run.py"]) {
      fs.symlinkSync(path.join(REPO, name), path.join(imageRepo, name));
    }

    const app = createApp({
      apiToken: TOKEN,
      dataDir: importData,
      repoRoot: imageRepo,
      python: "python3",
    });
    const { server, base } = await listen(app);

    try {
      const boundary = "----HealthDashBoundary";
      const zipBuf = fs.readFileSync(zipPath);
      const prefix = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="skip_routes"\r\n\r\ntrue\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="export.zip"\r\n` +
          `Content-Type: application/zip\r\n\r\n`,
      );
      const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
      const body = Buffer.concat([prefix, zipBuf, suffix]);
      const posted = await request(base, "/api/import", {
        token: TOKEN,
        method: "POST",
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(body.length),
        },
        body,
      });
      assert.equal(posted.status, 202, JSON.stringify(posted.json));

      let job;
      for (let i = 0; i < 60; i += 1) {
        const status = await request(base, `/api/import/${posted.json.id}`, { token: TOKEN });
        job = status.json;
        if (job.status === "succeeded" || job.status === "failed") break;
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.equal(job.status, "succeeded", JSON.stringify(job));

      const volumeHtml = dashboardPath(importData);
      assert.equal(fs.existsSync(volumeHtml), true);
      const html = fs.readFileSync(volumeHtml, "utf8");
      assert.match(html, /Training Dashboard/);
      assert.doesNotMatch(html, new RegExp(STALE_MARKER));

      const page = await request(base, "/");
      assert.equal(page.status, 200);
      assert.match(page.text, /Training Dashboard/);
      assert.doesNotMatch(page.text, new RegExp(STALE_MARKER));
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(importDir, { recursive: true, force: true });
    }
  });
});
