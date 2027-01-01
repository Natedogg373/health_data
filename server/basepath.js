"use strict";

/**
 * Base-path support. The app can be served at the root (BASE_PATH empty, the
 * current :8443 URL) or under a prefix such as /training on a shared origin.
 * The proxy passes the prefix through unchanged and may send X-Forwarded-Prefix.
 */

function normalizeBasePath(raw) {
  if (raw == null) return "";
  let value = String(raw).split(",")[0].trim();
  if (!value || value === "/") return "";
  if (!value.startsWith("/")) value = "/" + value;
  value = value.replace(/\/+$/, "");
  if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(value)) return "";
  if (value.split("/").some((seg) => seg === "." || seg === "..")) return "";
  return value;
}

function configuredBasePath(optionValue) {
  if (optionValue !== undefined) return normalizeBasePath(optionValue);
  return normalizeBasePath(process.env.BASE_PATH);
}

function forwardedPrefix(req) {
  return normalizeBasePath(req.get("x-forwarded-prefix"));
}

/** BASE_PATH wins when set; otherwise honor X-Forwarded-Prefix. */
function effectiveBasePath(req, configured) {
  return configured || forwardedPrefix(req);
}

function firstHeader(req, name) {
  return String(req.get(name) || "")
    .split(",")[0]
    .trim();
}

/** Public origin, honoring X-Forwarded-Proto and X-Forwarded-Host. */
function publicOrigin(req) {
  const proto = firstHeader(req, "x-forwarded-proto") || req.protocol || "http";
  const host = firstHeader(req, "x-forwarded-host") || req.get("host") || "localhost";
  return `${proto}://${host}`;
}

function stripPrefix(url, base) {
  if (!base) return null;
  const q = url.indexOf("?");
  const pathname = q === -1 ? url : url.slice(0, q);
  const query = q === -1 ? "" : url.slice(q);
  if (pathname === base) return { bare: true, url: "/" + query };
  if (pathname.startsWith(base + "/")) return { bare: false, url: pathname.slice(base.length) + query };
  return null;
}

/**
 * Strip the base path from incoming requests so every route works both with
 * and without the prefix (Coolify probes the container directly at /health).
 * A bare GET/HEAD of the prefix redirects to the prefix with a trailing slash
 * so relative URLs in the dashboard resolve under the prefix.
 */
function basePathMiddleware(configured) {
  return function basePath(req, res, next) {
    const base = effectiveBasePath(req, configured);
    req.appBasePath = base;
    req.basePathPrefixed = false;
    if (!base) return next();
    const hit = stripPrefix(req.url, base);
    if (!hit) return next();
    if (hit.bare && (req.method === "GET" || req.method === "HEAD")) {
      const query = hit.url.slice(1);
      return res.redirect(308, `${base}/${query}`);
    }
    req.basePathPrefixed = true;
    req.url = hit.url;
    return next();
  };
}

module.exports = {
  normalizeBasePath,
  configuredBasePath,
  forwardedPrefix,
  effectiveBasePath,
  publicOrigin,
  basePathMiddleware,
};
