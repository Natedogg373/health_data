#!/usr/bin/env node
/**
 * Display audit: fails on horizontal overflow (document scrollWidth greater
 * than the viewport width) at 320, 375, 390, 430 and 1280 px, for every
 * dashboard section, both unprefixed and under /training.
 *
 * Also reports (and fails on) tap targets under 44 px among the header links
 * and tabs, overlapping shoe-meter scale labels, and section content hidden
 * under the sticky header on deep links.
 *
 * Usage:
 *   node scripts/check-display.mjs --unprefixed http://127.0.0.1:3000/ \
 *        --prefixed http://127.0.0.1:8088/training/
 *   node scripts/check-display.mjs --unprefixed https://projectserver.tail6f8e33.ts.net:8443/
 *
 * Auth: HEALTH_CHECK_TOKEN (Bearer) or HEALTH_CHECK_COOKIE ("name=value").
 * Playwright: resolved from ./node_modules, $PLAYWRIGHT_MODULE, or the
 * box install at /workspace/app-template/node_modules/playwright.
 */
"use strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const WIDTHS = [320, 375, 390, 430, 1280];
const TABS = ["overview", "effort", "volume", "recovery", "shoes", "more"];

function loadPlaywright() {
  const candidates = ["playwright", process.env.PLAYWRIGHT_MODULE, "/workspace/app-template/node_modules/playwright"].filter(Boolean);
  for (const c of candidates) {
    try {
      return require(c);
    } catch {
      // try next
    }
  }
  throw new Error("Playwright not found. Install it or set PLAYWRIGHT_MODULE.");
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

async function auditPage(page, vw) {
  return page.evaluate((vw) => {
    const doc = document.documentElement;
    const scrollWidth = Math.max(doc.scrollWidth, document.body ? document.body.scrollWidth : 0);
    const problems = [];
    if (scrollWidth > vw) {
      const offenders = [];
      for (const el of document.querySelectorAll("body *")) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > vw + 0.5) {
          let p = el.parentElement;
          let contained = false;
          while (p && p !== document.body) {
            const o = getComputedStyle(p).overflowX;
            if (o === "auto" || o === "scroll" || o === "hidden") { contained = true; break; }
            p = p.parentElement;
          }
          if (!contained) offenders.push(el.tagName.toLowerCase() + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).join(".") : ""));
        }
      }
      problems.push(`horizontal overflow: scrollWidth ${scrollWidth} > viewport ${vw}${offenders.length ? " (" + [...new Set(offenders)].slice(0, 5).join(", ") + ")" : ""}`);
    }
    for (const el of document.querySelectorAll(".site-nav a, nav.tabs a.tab, header h1 a, button, input, select, textarea")) {
      if (!el.getClientRects().length) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 44 || r.width < 44) {
        problems.push(`tap target under 44px: ${el.tagName.toLowerCase()}${typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).join(".") : ""} ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
    }
    // Tab labels must not overlap each other (flex shrink).
    const tabs = [...document.querySelectorAll("nav.tabs a.tab")].map((a) => a.getBoundingClientRect()).sort((a, b) => a.left - b.left);
    for (let i = 1; i < tabs.length; i++) {
      if (tabs[i].left < tabs[i - 1].right - 0.5) { problems.push("tab labels overlap"); break; }
    }
    for (const legend of document.querySelectorAll(".shoe-meter-legend")) {
      if (!legend.getClientRects().length) continue;
      const spans = [...legend.children].map((s) => s.getBoundingClientRect()).sort((a, b) => a.left - b.left || a.top - b.top);
      for (let i = 1; i < spans.length; i++) {
        const a = spans[i - 1];
        const b = spans[i];
        const sameLine = b.top < a.bottom - 0.5 && a.top < b.bottom - 0.5;
        if (sameLine && b.left < a.right - 0.5) { problems.push("shoe scale labels overlap"); break; }
      }
    }
    const panel = document.querySelector(".panel.active");
    const header = document.querySelector("header");
    if (panel && header && panel.getBoundingClientRect().top < header.getBoundingClientRect().bottom - 0.5) {
      problems.push("section content hidden under sticky header");
    }
    return { scrollWidth, problems: [...new Set(problems)] };
  }, vw);
}

async function main() {
  const { chromium } = loadPlaywright();
  const targets = [];
  const un = arg("--unprefixed") || process.env.UNPREFIXED_URL;
  const pre = arg("--prefixed") || process.env.PREFIXED_URL;
  if (un) targets.push({ name: "unprefixed", url: un });
  if (pre) targets.push({ name: "prefixed", url: pre });
  if (!targets.length) {
    console.error("Pass --unprefixed <url> and/or --prefixed <url>.");
    process.exit(2);
  }
  const headers = {};
  if (process.env.HEALTH_CHECK_TOKEN) headers.Authorization = `Bearer ${process.env.HEALTH_CHECK_TOKEN}`;
  if (process.env.HEALTH_CHECK_COOKIE) headers.Cookie = process.env.HEALTH_CHECK_COOKIE;

  const browser = await chromium.launch();
  let failures = 0;
  let checks = 0;
  for (const target of targets) {
    const base = target.url.endsWith("/") ? target.url : target.url + "/";
    for (const vw of WIDTHS) {
      const ctx = await browser.newContext({ viewport: { width: vw, height: 800 }, extraHTTPHeaders: headers });
      const page = await ctx.newPage();
      for (const tab of TABS) {
        await page.goto("about:blank");
        const resp = await page.goto(`${base}#${tab}`, { waitUntil: "networkidle" });
        await page.waitForTimeout(500);
        checks++;
        const problems = [];
        if (!resp || resp.status() !== 200) problems.push(`HTTP ${resp ? resp.status() : "no response"} at ${page.url()}`);
        else if (!(await page.$(".panel.active"))) problems.push(`dashboard did not render at ${page.url()}`);
        else problems.push(...(await auditPage(page, vw)).scrollWidth >= 0 ? (await auditPage(page, vw)).problems : []);
        const label = `${target.name} ${vw}px #${tab}`;
        if (problems.length) {
          failures++;
          console.log(`FAIL ${label}: ${problems.join("; ")}`);
        } else {
          console.log(`ok   ${label}`);
        }
      }
      await ctx.close();
    }
  }
  await browser.close();
  console.log(`${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
