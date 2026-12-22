// /play is used by children. It must load no Google Tag Manager, analytics,
// pixels or cookies, and tags from other pages must not carry over to it.
//
// Run: npm test   (node --test, no install needed; the browser part uses the
// Playwright already on the machine and is skipped if there isn't one)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

// Anything that would mean tracking. Checked in the page source.
const TRACKER_PATTERNS = [
  /googletagmanager/i, /GTM-[A-Z0-9]+/, /dataLayer/, /gtag\s*\(/, /google-analytics/i,
  /\bG-[A-Z0-9]{8,}\b/, /fbq\s*\(/, /connect\.facebook/i, /facebook\.net/i,
  /ttq\./, /analytics\.tiktok/i, /doubleclick/i, /googlesyndication/i, /document\.cookie/,
];
// The only other sites /play may contact: Google Fonts (no cookies).
const ALLOWED_HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);

test("play.html source has no tag manager, analytics, pixel or cookie code", () => {
  const html = read("play.html");
  for (const re of TRACKER_PATTERNS) assert.doesNotMatch(html, re, `play.html matches ${re}`);
});

test("play.html only references its own site and Google Fonts", () => {
  const html = read("play.html");
  const hosts = new Set(
    [...html.matchAll(/(?:src|href)\s*=\s*["']https?:\/\/([^/"']+)/gi)].map((m) => m[1].toLowerCase())
  );
  hosts.delete("tinkertaps.courtrightco.com"); // canonical and share links, not loaded
  for (const h of hosts) assert.ok(ALLOWED_HOSTS.has(h), `play.html loads from ${h}`);
});

// Parse _headers into { path: { header: value } }.
function headersFor(p) {
  const out = {};
  let current = null;
  for (const line of read("_headers").split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) { current = line.trim(); continue; }
    if (current === p) {
      const i = line.indexOf(":");
      out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
  }
  return out;
}

test("_headers blocks other sites' scripts, frames and connections on /play", () => {
  for (const p of ["/play", "/play.html"]) {
    const csp = headersFor(p)["content-security-policy"];
    assert.ok(csp, `no Content-Security-Policy for ${p}`);
    const dir = Object.fromEntries(csp.split(";").map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
    assert.deepEqual(dir["script-src"], ["'self'", "'unsafe-inline'"], `${p} script-src`);
    assert.deepEqual(dir["connect-src"], ["'self'"], `${p} connect-src`);
    assert.deepEqual(dir["frame-src"], ["'none'"], `${p} frame-src`);
    assert.deepEqual(dir["img-src"], ["'self'", "data:"], `${p} img-src (pixels are images)`);
    assert.deepEqual(dir["default-src"], ["'self'"], `${p} default-src`);
  }
});

// ---- In a real browser ----

let chromium = null;
try { chromium = createRequire(import.meta.url)("playwright").chromium; } catch {
  try { chromium = createRequire(path.join(process.env.NODE_PATH || "/usr/lib/node_modules", "x"))("playwright").chromium; } catch {}
}

// A tiny static server that applies the /play CSP from _headers, like the
// live site does. A fake tag script stands in for Google Tag Manager on the
// home page, so the test never contacts Google, Meta or TikTok.
const FAKE_GTM = `window.dataLayer=window.dataLayer||[];window.google_tag_manager={};
document.cookie="_ga=GA1.1.test; path=/"; document.cookie="_fbp=fb.1.test; path=/";
(new Image()).src="https://www.facebook.com/tr?id=test&ev=PageView";`;

function serve() {
  const types = { ".html": "text/html; charset=utf-8", ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p === "/") p = "/index.html";
    else if (!path.extname(p)) p += ".html";
    const file = path.join(ROOT, p);
    if (!file.startsWith(ROOT) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    const h = { "Content-Type": types[path.extname(file)] || "application/octet-stream" };
    const csp = headersFor(p === "/play.html" ? "/play" : p)["content-security-policy"];
    if (csp) h["Content-Security-Policy"] = csp;
    res.writeHead(200, h);
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

test("in a browser, /play makes no tracker requests and sets no cookies, even after a page with tags", { skip: !chromium && "Playwright not installed" }, async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext();
    let onPlay = false;
    const playRequests = [];
    const cspBlocked = [];
    await ctx.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (onPlay && u.host !== new URL(base).host) playRequests.push(u.host);
      if (u.host === "www.googletagmanager.com") return route.fulfill({ contentType: "text/javascript", body: FAKE_GTM });
      if (u.host === new URL(base).host) return route.continue();
      return route.fulfill({ status: 204, body: "" }); // nothing leaves the test machine
    });

    // 1. A page with tags, as a visitor might see before tapping Play.
    const page = await ctx.newPage();
    await page.goto(base + "/", { waitUntil: "load" });
    await page.waitForTimeout(300);
    const cookiesBefore = (await ctx.cookies()).map((c) => c.name).sort();
    assert.ok(cookiesBefore.includes("_ga"), "the fake tag should have set a cookie on the home page");
    await ctx.clearCookies();

    // 2. /play itself.
    page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) cspBlocked.push(m.text()); });
    onPlay = true;
    await page.goto(base + "/play", { waitUntil: "load" });
    await page.mouse.click(200, 200);
    await page.keyboard.press("a");
    await page.waitForTimeout(500);

    const trackerHosts = playRequests.filter((h) => !ALLOWED_HOSTS.has(h));
    assert.deepEqual(trackerHosts, [], "requests from /play to other sites");
    assert.deepEqual(await ctx.cookies(), [], "cookies set while on /play");
    assert.equal(await page.evaluate(() => document.cookie), "");
    assert.equal(await page.evaluate(() => typeof window.dataLayer), "undefined", "dataLayer on /play");
    assert.equal(await page.evaluate(() => typeof window.google_tag_manager), "undefined", "GTM on /play");
    assert.deepEqual(cspBlocked, [], "the page's own code was blocked by its CSP");

    // 3. Even if a tag manager script were added to /play, the CSP blocks it.
    await page.evaluate(() => {
      const s = document.createElement("script");
      s.src = "https://www.googletagmanager.com/gtm.js?id=GTM-TEST";
      document.head.appendChild(s);
    });
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => typeof window.google_tag_manager), "undefined", "CSP let a tag script run");
    await ctx.close();
  } finally {
    await browser.close();
    server.close();
  }
});
