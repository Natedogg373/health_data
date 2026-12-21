"use strict";

const crypto = require("crypto");

const COOKIE_NAME = "hd_session";
const APP_SLUG = "health-data";
const DEFAULT_PORTFOLIO_URL = "https://nates-portfolio.pages.dev";
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 5;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

const failedAttempts = new Map();
let ephemeralSessionSecret = "";
let warnedEphemeralSecret = false;
let warnedDisabledGate = false;

function trimEnv(name) {
  return String(process.env[name] || "").trim();
}

function timingSafeEqualString(a, b) {
  const left = Buffer.from(String(a), "utf8");
  const right = Buffer.from(String(b), "utf8");
  if (left.length !== right.length) {
    crypto.timingSafeEqual(left, left);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function requireApiToken(token) {
  return function authMiddleware(req, res, next) {
    if (!token) {
      return res.status(503).json({
        error: "api_unavailable",
        message: "API_TOKEN is not set on the server",
      });
    }
    const header = req.get("authorization") || "";
    const match = header.match(/^Bearer\s+(\S+)$/i);
    const provided = match ? match[1] : "";
    if (!timingSafeEqualString(provided, token)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    return next();
  };
}

/**
 * Same-origin path only. Rejects protocol-relative URLs, backslashes, and
 * anything that is not a root-relative path. Unsafe values become `/`.
 */
function safeNextPath(raw) {
  if (raw == null || raw === "") return "/";
  const value = String(raw);
  if (!value.startsWith("/")) return "/";
  if (value.startsWith("//") || value.startsWith("/\\")) return "/";
  if (value.includes("\\") || /[\r\n]/.test(value)) return "/";
  if (value.includes("://")) return "/";
  try {
    const decoded = decodeURIComponent(value);
    if (decoded.includes("//") || decoded.includes("\\")) return "/";
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) return "/";
  } catch {
    return "/";
  }
  return value;
}

function requestPath(req) {
  return safeNextPath(req.originalUrl || req.url || "/");
}

function parseCookieHeader(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    let val = part.slice(idx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function resetRateLimits() {
  failedAttempts.clear();
}

function pruneRateLimit(ip) {
  const rec = failedAttempts.get(ip);
  if (!rec) return null;
  if (Date.now() > rec.resetAt) {
    failedAttempts.delete(ip);
    return null;
  }
  return rec;
}

function isRateLimited(ip) {
  const rec = pruneRateLimit(ip);
  return Boolean(rec && rec.count >= MAX_FAILED_ATTEMPTS);
}

function recordFailure(ip) {
  const rec = pruneRateLimit(ip);
  if (!rec) {
    failedAttempts.set(ip, { count: 1, resetAt: Date.now() + RATE_LIMIT_WINDOW_MS });
    return;
  }
  rec.count += 1;
}

function clearFailures(ip) {
  failedAttempts.delete(ip);
}

function wantsSecureCookie(req) {
  if (req.secure) return true;
  const proto = String(req.get("x-forwarded-proto") || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return proto === "https";
}

/**
 * Portfolio shared-password gate (same contract as house-tracker).
 * Reads live config from getters so tests can flip env/options per case.
 */
function createPasswordGate(options = {}) {
  const getPassword = () => {
    if (options.password !== undefined) {
      const value = String(options.password || "").trim();
      return value || null;
    }
    const value = trimEnv("HEALTH_DATA_PASSWORD");
    return value || null;
  };

  const getApiToken = () => {
    if (options.apiToken !== undefined) {
      const value = String(options.apiToken || "").trim();
      return value || null;
    }
    const value = trimEnv("API_TOKEN");
    return value || null;
  };

  const getPortfolioUrl = () => {
    const raw =
      options.portfolioUrl !== undefined
        ? String(options.portfolioUrl || "").trim()
        : trimEnv("PORTFOLIO_URL");
    const origin = (raw || DEFAULT_PORTFOLIO_URL).replace(/\/+$/, "");
    return origin;
  };

  const getSessionSecret = () => {
    if (options.sessionSecret !== undefined) {
      const value = String(options.sessionSecret || "").trim();
      if (value) return value;
    } else {
      const fromEnv = trimEnv("SESSION_SECRET");
      if (fromEnv) return fromEnv;
    }
    if (!ephemeralSessionSecret) {
      ephemeralSessionSecret = crypto.randomBytes(32).toString("hex");
    }
    return ephemeralSessionSecret;
  };

  function isGateEnabled() {
    return Boolean(getPassword());
  }

  function hmac(payload) {
    return crypto.createHmac("sha256", getSessionSecret()).update(payload).digest("base64url");
  }

  function signSession() {
    const payload = Buffer.from(JSON.stringify({ v: 1, exp: Date.now() + MAX_AGE_MS })).toString(
      "base64url",
    );
    return `${payload}.${hmac(payload)}`;
  }

  function sessionIsValid(value) {
    if (!value || typeof value !== "string") return false;
    const dot = value.lastIndexOf(".");
    if (dot <= 0) return false;
    const payload = value.slice(0, dot);
    const sig = value.slice(dot + 1);
    if (!payload || !sig) return false;
    const expected = hmac(payload);
    if (!timingSafeEqualString(sig, expected)) return false;
    try {
      const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (!data || data.v !== 1 || typeof data.exp !== "number") return false;
      return data.exp > Date.now();
    } catch {
      return false;
    }
  }

  function passwordMatches(submitted) {
    return timingSafeEqualString(submitted, getPassword() || "");
  }

  function bearerMatches(req) {
    const token = getApiToken();
    if (!token) return false;
    const header = String(req.headers.authorization || "");
    const match = header.match(/^Bearer\s+(\S+)$/i);
    const provided = match ? match[1] : "";
    if (!provided) return false;
    return timingSafeEqualString(provided, token);
  }

  function hasValidSession(req) {
    const cookies = parseCookieHeader(req.headers.cookie);
    return sessionIsValid(cookies[COOKIE_NAME]);
  }

  function isAuthenticated(req) {
    return bearerMatches(req) || hasValidSession(req);
  }

  function setSessionCookie(req, res) {
    res.cookie(COOKIE_NAME, signSession(), {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: MAX_AGE_MS,
      secure: wantsSecureCookie(req),
    });
  }

  function clearSessionCookie(req, res) {
    res.clearCookie(COOKIE_NAME, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: wantsSecureCookie(req),
    });
  }

  function unauthenticatedLocation(nextPath) {
    const next = safeNextPath(nextPath);
    return `${getPortfolioUrl()}/?app=${APP_SLUG}&next=${encodeURIComponent(next)}`;
  }

  function wrongPasswordLocation() {
    return `${getPortfolioUrl()}/apps/${APP_SLUG}?error=wrong-password`;
  }

  function logoutLocation() {
    return `${getPortfolioUrl()}/?app=${APP_SLUG}`;
  }

  function rejectUnauthenticated(req, res) {
    if (req.path.startsWith("/api") || req.originalUrl?.startsWith("/api")) {
      return res.status(401).json({ error: "unauthorized" });
    }
    return res.redirect(303, unauthenticatedLocation(requestPath(req)));
  }

  function loginHandler(req, res) {
    const nextPath = safeNextPath(req.body?.next);
    if (!isGateEnabled()) {
      return res.redirect(303, nextPath);
    }

    const ip = clientIp(req);
    if (isRateLimited(ip)) {
      return res.status(429).type("text").send("Too many login attempts. Try again later.");
    }

    const submitted = req.body?.password;
    if (typeof submitted !== "string" || !passwordMatches(submitted)) {
      recordFailure(ip);
      return res.redirect(303, wrongPasswordLocation());
    }

    clearFailures(ip);
    setSessionCookie(req, res);
    return res.redirect(303, nextPath);
  }

  function logoutHandler(req, res) {
    clearSessionCookie(req, res);
    if (!isGateEnabled()) {
      return res.redirect(303, "/");
    }
    return res.redirect(303, logoutLocation());
  }

  function gateMiddleware(req, res, next) {
    if (!isGateEnabled()) return next();
    const path = req.path;
    if (path === "/health") return next();
    if (path === "/auth/login" && req.method === "POST") return next();
    if (path === "/auth/logout") return next();
    if (isAuthenticated(req)) return next();
    return rejectUnauthenticated(req, res);
  }

  function requireApiAccess(token) {
    const normalized = token && String(token).trim() ? String(token).trim() : null;
    const bearerOnly = requireApiToken(normalized);
    return function apiAccessMiddleware(req, res, next) {
      if (isGateEnabled() && hasValidSession(req)) {
        return next();
      }
      return bearerOnly(req, res, next);
    };
  }

  function mountAuth(app) {
    app.post("/auth/login", loginHandler);
    app.get("/auth/logout", logoutHandler);
    app.use(gateMiddleware);
  }

  function logAuthStartup() {
    if (!isGateEnabled()) {
      if (!warnedDisabledGate) {
        console.warn(
          "[auth] HEALTH_DATA_PASSWORD is unset; password gate is DISABLED. The dashboard is reachable without a login.",
        );
        warnedDisabledGate = true;
      }
      return;
    }
    console.log("[auth] Password gate enabled.");
    const secretConfigured =
      options.sessionSecret !== undefined
        ? Boolean(String(options.sessionSecret || "").trim())
        : Boolean(trimEnv("SESSION_SECRET"));
    if (!secretConfigured && !warnedEphemeralSecret) {
      console.warn(
        "[auth] SESSION_SECRET is unset; signing cookies with an ephemeral key (sessions reset on restart). Set SESSION_SECRET in Coolify for stable sessions.",
      );
      warnedEphemeralSecret = true;
    }
    if (!getApiToken()) {
      console.warn(
        "[auth] API_TOKEN is unset; Bearer machine access to /api/* is disabled (session cookie still works when logged in).",
      );
    }
  }

  return {
    isGateEnabled,
    mountAuth,
    logAuthStartup,
    requireApiAccess,
    signSession,
    sessionIsValid,
    hasValidSession,
    isAuthenticated,
  };
}

module.exports = {
  COOKIE_NAME,
  APP_SLUG,
  DEFAULT_PORTFOLIO_URL,
  MAX_AGE_MS,
  MAX_FAILED_ATTEMPTS,
  RATE_LIMIT_WINDOW_MS,
  timingSafeEqualString,
  requireApiToken,
  safeNextPath,
  resetRateLimits,
  createPasswordGate,
};
