"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { dbFile } = require("./config");

const DASHBOARD_BASENAME = "index.html";

function dashboardPath(dataDir) {
  return path.join(dataDir, DASHBOARD_BASENAME);
}

function repoDashboardPath(repoRoot) {
  return path.join(repoRoot, DASHBOARD_BASENAME);
}

/**
 * Prefer the persistent volume copy; fall back to the image/repo copy so a
 * brand-new volume still has something to serve until rebuild finishes.
 */
function resolveDashboardPath(dataDir, repoRoot) {
  const persistent = dashboardPath(dataDir);
  if (fs.existsSync(persistent)) return persistent;
  return repoDashboardPath(repoRoot);
}

// Generator inputs. A deploy that changes any of these gives them fresh
// mtimes, so the persisted dashboard is rebuilt even when the DB is older.
const GENERATOR_INPUTS = [
  "dashboard/build_dashboard.py",
  "dashboard/template.html",
  "dashboard/queries.py",
  "dashboard/shoes.py",
  "dashboard/shoes.json",
  "dashboard/training_config.py",
];

function newestGeneratorMtime(repoRoot) {
  if (!repoRoot) return 0;
  let newest = 0;
  for (const rel of GENERATOR_INPUTS) {
    try {
      newest = Math.max(newest, fs.statSync(path.join(repoRoot, rel)).mtimeMs);
    } catch {
      // Optional input missing; ignore.
    }
  }
  return newest;
}

function needsRebuild(dataDir, outputPath = dashboardPath(dataDir), repoRoot = null) {
  const db = dbFile(dataDir);
  if (!fs.existsSync(db)) return false;
  if (!fs.existsSync(outputPath)) return true;
  try {
    const dbMtime = fs.statSync(db).mtimeMs;
    const htmlMtime = fs.statSync(outputPath).mtimeMs;
    if (dbMtime > htmlMtime) return true;
    return newestGeneratorMtime(repoRoot) > htmlMtime;
  } catch {
    return true;
  }
}

function rebuildDashboard({ repoRoot, dataDir, python = "python3", output }) {
  const out = output || dashboardPath(dataDir);
  fs.mkdirSync(path.dirname(out), { recursive: true });

  return new Promise((resolve, reject) => {
    const child = spawn(
      python,
      ["dashboard/build_dashboard.py", "--output", out],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          HEALTH_DATA_DIR: dataDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ output: out, stdout, stderr });
        return;
      }
      const err = new Error(
        (stderr || stdout || `Dashboard rebuild exited with code ${code}`).trim(),
      );
      err.code = "DASHBOARD_REBUILD_FAILED";
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    });
  });
}

/**
 * If training.db exists and the persistent dashboard is missing or older than
 * the DB, rebuild it. Safe to call without awaiting on startup so /health can
 * answer immediately. Concurrent callers share one in-flight rebuild.
 */
function createDashboardSync({ repoRoot, dataDir, python = "python3", output }) {
  const out = output || dashboardPath(dataDir);
  let inflight = null;

  async function ensure({ force = false } = {}) {
    if (!force && !needsRebuild(dataDir, out, repoRoot)) {
      return { rebuilt: false, output: out, skipped: true };
    }
    if (inflight) return inflight;

    inflight = rebuildDashboard({ repoRoot, dataDir, python, output: out })
      .then((result) => ({ rebuilt: true, ...result }))
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  function isRebuilding() {
    return Boolean(inflight);
  }

  return { ensure, isRebuilding, outputPath: out };
}

module.exports = {
  DASHBOARD_BASENAME,
  dashboardPath,
  repoDashboardPath,
  resolveDashboardPath,
  needsRebuild,
  GENERATOR_INPUTS,
  rebuildDashboard,
  createDashboardSync,
};
