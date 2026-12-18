import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findAgy } from "./server/agy.mjs";
import { pickJson, readUsage } from "./server/usage.mjs";
import { createAutoSwitch } from "./server/auto.mjs";

// Server tests read the parser through this module.
export { parseUsageReport, pickJson } from "./server/usage.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const switchScript = path.join(here, "server", "switch.ps1");
const screenshotScript = path.join(here, "server", "screenshot.ps1");
const browsersScript = path.join(here, "server", "browsers.ps1");
const uiFile = path.join(here, "web", "index.html");
const powershell = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  : "powershell.exe";

const TOKEN = randomBytes(24).toString("hex");
const CONFIG_ROOT = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
const TAGS_FILE = path.join(CONFIG_ROOT, "magpie", "page-agswitch-tags.json");
const ACCOUNTS_ROOT_OVERRIDE = process.env.AGSWITCH_ACCOUNTS_ROOT || "";
const ACCOUNTS_ROOTS = [
  path.join(os.homedir(), ".local", "state", "agy-bridge", "accounts"),
  path.join(os.homedir(), ".local", "state", "magpie-agy-bridge", "accounts"),
];
function accountsRoot() {
  if (ACCOUNTS_ROOT_OVERRIDE) return ACCOUNTS_ROOT_OVERRIDE;
  for (const dir of ACCOUNTS_ROOTS) {
    try { if (fs.existsSync(dir)) return dir; } catch { }
  }
  return ACCOUNTS_ROOTS[0];
}
const APP_STORAGE = process.env.AGSWITCH_APP_STORAGE
  || path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Antigravity", "app_storage.json");
const DAEMON_ROOT = process.env.AGSWITCH_DAEMON
  || path.join(os.homedir(), ".gemini", "antigravity", "daemon");
// The desktop app's own conversations: where it writes down the refusals it got.
const BRAIN_ROOT = process.env.AGSWITCH_BRAIN_ROOT
  || path.join(os.homedir(), ".gemini", "antigravity", "brain");
const AUTO_FILE = path.join(CONFIG_ROOT, "magpie", "page-agswitch-auto.json");

// One read at a time is what the plugin is: agy takes 5–20 seconds to answer.
const USAGE_TIMEOUT_MS = Number(process.env.AGSWITCH_USAGE_TIMEOUT_MS) || 60_000;
// A hiccup worth one more try inside a read: both come back in a second or two,
// so a second call costs little. A timeout already spent the whole budget.
const QUICK_RETRY = new Set(["network", "empty"]);
const ACCOUNT_CACHE_MS = 2000;
// The browser an account is tagged with. The same four the browser picker
// colours: firefox purple, edge green, chrome yellow, brave red.
const BROWSER_TAGS = new Set(["firefox", "edge", "chrome", "brave"]);

let OWN = new Set();
let html = "";
let cache = null;
let busy = false;
let tags = {};
let savingTags = Promise.resolve();
// email -> the usage read for that email, the way the page shows it.
let usageByEmail = new Map();
const usageInFlight = new Map();
let previousAccounts = [];
let autoSwitch = null;

class HttpError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  const allow = origin === "null" ? "null" : origin && OWN.has(origin) ? origin : "null";
  return {
    "access-control-allow-origin": allow,
    "access-control-allow-headers": "content-type, x-agswitch-token",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    vary: "Origin",
  };
}

function json(req, res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
    ...corsHeaders(req),
  });
  res.end(text);
}

function runPowerShell(args, timeout = 240_000) {
  return new Promise((resolve) => {
    execFile(
      powershell,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", switchScript, ...args],
      { windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : -1) : 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

// Which browser opens https, and how to hand that job to another one. Windows
// computes the association signature itself, so the script asks the browser
// first and lands in Settings when the shell keeps the old handler.
function runBrowsers(args) {
  return new Promise((resolve) => {
    execFile(
      powershell,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", browsersScript, ...args],
      { windowsHide: true, timeout: 40_000, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const answer = pickJson(stdout);
        if (answer) {
          resolve(answer);
          return;
        }
        const said = String(stderr || stdout || error?.message || "浏览器列表没有输出").trim();
        resolve({ ok: false, message: said.replace(/\s+/g, " ").slice(0, 400) });
      },
    );
  });
}

// The page's own window, saved as a PNG in the user's Downloads folder.
function takeScreenshot() {
  return new Promise((resolve) => {
    execFile(
      powershell,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", screenshotScript, "-DelayMs", "350"],
      { windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const saved = pickJson(stdout);
        if (saved?.ok && saved.path) {
          resolve({ ok: true, path: String(saved.path) });
          return;
        }
        const said = String(stderr || stdout || error?.message || "截图没有输出").trim();
        resolve({ ok: false, message: said.replace(/\s+/g, " ").slice(0, 400) });
      },
    );
  });
}

async function loadTags() {
  try {
    const document = JSON.parse(await fsp.readFile(TAGS_FILE, "utf8"));
    const accounts = document?.accounts;
    if (!accounts || typeof accounts !== "object") return;
    for (const [email, value] of Object.entries(accounts)) {
      if (typeof email !== "string") continue;
      let pro = "free";
      let disabled = false;
      let browser = "";
      if (Array.isArray(value)) {
        pro = value.includes("pro") ? "paid" : "free";
        disabled = value.includes("disabled");
      } else if (value && typeof value === "object") {
        pro = value.pro === "paid" ? "paid" : "free";
        disabled = value.disabled === true;
        browser = BROWSER_TAGS.has(String(value.browser ?? "").toLowerCase())
          ? String(value.browser).toLowerCase()
          : "";
      } else {
        continue;
      }
      if (pro === "paid" || disabled || browser) tags[email.trim().toLowerCase()] = { pro, disabled, browser };
    }
  } catch {
    // No file yet, or it is unreadable; starting empty is fine.
  }
}

function tagsFor(email) {
  const saved = tags[String(email ?? "").trim().toLowerCase()];
  return {
    pro: saved?.pro === "paid" ? "paid" : "free",
    disabled: saved?.disabled === true,
    browser: BROWSER_TAGS.has(saved?.browser) ? saved.browser : "",
  };
}

function usageFor(email) {
  return usageByEmail.get(String(email ?? "").trim().toLowerCase()) || null;
}

function withTags(value) {
  return {
    ...value,
    accounts: value.accounts.map((account) => ({
      ...account,
      tags: tagsFor(account.email),
      usage: usageFor(account.email),
    })),
  };
}

function queueTagsSave() {
  const snapshot = JSON.stringify({ version: 2, accounts: tags }, null, 2);
  savingTags = savingTags
    .then(async () => {
      await fsp.mkdir(path.dirname(TAGS_FILE), { recursive: true });
      const temporary = `${TAGS_FILE}.tmp`;
      await fsp.writeFile(temporary, snapshot, "utf8");
      await fsp.rename(temporary, TAGS_FILE);
    })
    .catch((error) => console.error("[agswitch] tags:", error));
  return savingTags;
}

function alivePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function postLocalJson(port, urlPath, headers, body, timeout = 3000) {
  return new Promise((resolve) => {
    const payload = body ?? "{}";
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > 512 * 1024) {
            request.destroy();
            done(null);
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          if (response.statusCode !== 200) {
            done(null);
            return;
          }
          try {
            done(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            done(null);
          }
        });
        response.on("error", () => done(null));
      },
    );
    request.setTimeout(timeout, () => {
      request.destroy();
      done(null);
    });
    request.on("error", () => done(null));
    request.write(payload);
    request.end();
  });
}

// The signed-in account of the running desktop app. Antigravity's language
// server publishes a hub_<port>.json next to its daemon; asking it is the only
// way to know what the app actually shows, which is not the same thing as the
// shared credential: magpie's agy-cli plugin rewrites `gemini:antigravity`
// whenever it rotates accounts, so the credential can name an account the
// desktop never signed in with.
async function readLiveSession() {
  let names = [];
  try {
    names = await fsp.readdir(DAEMON_ROOT);
  } catch {
    return null;
  }
  const hubs = [];
  for (const name of names) {
    if (!/^hub_\d+\.json$/i.test(name)) continue;
    const file = path.join(DAEMON_ROOT, name);
    try {
      const [raw, stat] = await Promise.all([fsp.readFile(file, "utf8"), fsp.stat(file)]);
      const document = JSON.parse(raw);
      const pid = Number(document?.pid);
      const port = Number(document?.httpPort);
      const csrf = String(document?.csrfToken ?? "");
      if (!Number.isInteger(pid) || !(port > 0) || !csrf) continue;
      hubs.push({ pid, port, csrf, at: stat.mtimeMs });
    } catch {
      // A half-written hub is skipped; the next one may still answer.
    }
  }
  hubs.sort((a, b) => b.at - a.at);
  for (const hub of hubs.slice(0, 8)) {
    if (!alivePid(hub.pid)) continue;
    const body = await postLocalJson(
      hub.port,
      "/exa.language_server_pb.LanguageServerService/GetUserStatus",
      { "x-antigravity-csrf-token": hub.csrf },
      "{}",
    );
    const email = String(body?.userStatus?.email ?? "").trim();
    if (email) return { email, pid: hub.pid, port: hub.port };
  }
  return null;
}

async function readStoredEmail() {
  try {
    const document = JSON.parse(await fsp.readFile(APP_STORAGE, "utf8"));
    const key = Object.keys(document).find((name) => /^(agy|jetski)\.onboarding\.lastLoginUsername$/.test(name));
    return key ? String(document[key] ?? "").trim() : "";
  } catch {
    // Antigravity has not written its state yet.
    return "";
  }
}

async function readAccountToken(home) {
  const file = path.join(accountsRoot(), home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return null;
  }
  // Reading can fail while a probe or magpie rewrites the file; that is the
  // caller's cue to retry instead of dropping the account.
  const raw = await fsp.readFile(file, "utf8");
  const document = JSON.parse(raw);
  const token = document?.token;
  if (!token?.refresh_token) return null;
  const email = String(document.id_token_email ?? "").trim();
  if (!email) return null;
  return { email, expiry: String(token.expiry ?? ""), home, at: stat.mtimeMs };
}

async function scanAccounts() {
  let entries = [];
  try {
    entries = await fsp.readdir(accountsRoot(), { withFileTypes: true });
  } catch {
    return [];
  }
  const rows = [];
  const unreadable = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let row = null;
    let failed = false;
    try {
      row = await readAccountToken(entry.name);
    } catch {
      failed = true;
    }
    if (failed) {
      await sleep(90);
      try {
        row = await readAccountToken(entry.name);
        failed = false;
      } catch {
        failed = true;
      }
    }
    if (failed) {
      unreadable.push(entry.name);
      continue;
    }
    if (row) rows.push(row);
  }
  // Keep the last known row of a home that is being rewritten, so a running
  // usage probe can never make an account vanish from the list.
  for (const home of unreadable) {
    const known = previousAccounts.find((row) => row.home === home);
    if (known) rows.push({ ...known, stale: true });
  }
  const latest = new Map();
  for (const row of rows) {
    const key = row.email.toLowerCase();
    const previous = latest.get(key);
    if (!previous || row.at > previous.at) latest.set(key, row);
  }
  const value = [...latest.values()]
    .sort((a, b) => a.email.localeCompare(b.email))
    .map(({ email, expiry, home }) => ({ email, expiry, home }));
  if (value.length) previousAccounts = value;
  return value;
}

async function listAccounts(force = false) {
  if (!force && cache && Date.now() - cache.at < ACCOUNT_CACHE_MS) return cache.value;
  const accounts = await scanAccounts();
  const [live, stored] = await Promise.all([readLiveSession(), readStoredEmail()]);
  const email = live?.email || stored || "";
  const value = {
    accounts,
    current: email
      ? { email, source: live?.email ? "live" : "stored", live: live?.email || "", stored }
      : null,
    checkedAt: new Date().toISOString(),
  };
  cache = { at: Date.now(), value };
  return value;
}

// A forced rescan can miss the very account the user clicked while its token
// file is being rewritten. Retry, then fall back to the last good snapshot.
async function findAccount(email) {
  const wanted = String(email ?? "").trim().toLowerCase();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const value = await listAccounts(true);
    const hit = value.accounts.find((row) => row.email.toLowerCase() === wanted);
    if (hit) return { account: hit, value };
    if (attempt === 0) await sleep(200);
  }
  const known = previousAccounts.find((row) => row.email.toLowerCase() === wanted);
  if (known) return { account: known, value: await listAccounts() };
  return { account: null, value: await listAccounts() };
}

// ===== usage ================================================================
//
// A reading belongs to an account: the row's button asks for that account, the
// service reads it once, and two asks for the same account share the run.

function failureOf(error) {
  return {
    kind: String(error?.kind || "error"),
    message: String(error?.message || "读取用量失败"),
    ...(error?.detail ? { detail: String(error.detail) } : {}),
    ...(error?.link ? { link: String(error.link) } : {}),
  };
}

// readOne reads one account's quota and keeps it for the page. A refusal is an
// answer too: it is handed back, not swallowed into a 500.
function readOne(account) {
  const key = account.email.toLowerCase();
  const pending = usageInFlight.get(key);
  if (pending) return pending;
  const job = (async () => {
    const agy = findAgy();
    if (!agy) {
      return { failure: { kind: "noAgy", message: "没有找到 agy（Antigravity CLI），装好它再读用量。" } };
    }
    let last = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const usage = await readUsage({ file: agy, home: path.join(accountsRoot(), account.home), timeoutMs: USAGE_TIMEOUT_MS });
        usageByEmail.set(key, usage);
        return { usage };
      } catch (error) {
        last = error;
        // agy's own request can be dropped for a moment; a refusal by Google is
        // final and is not tried again
        if (!QUICK_RETRY.has(String(error?.kind)) || attempt === 1) break;
        await sleep(900);
      }
    }
    return { failure: failureOf(last) };
  })().finally(() => usageInFlight.delete(key));
  usageInFlight.set(key, job);
  return job;
}

// Reading one account on demand (the row's own button, and test/smoke.mjs).
async function probeAccountUsage(email) {
  const { account } = await findAccount(email);
  if (!account) throw new HttpError(400, "没有这个账号");
  return readOne(account);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 16 * 1024) {
        reject(new HttpError(413, "request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpError(400, "invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function originAllowed(req) {
  const origin = req.headers.origin;
  // The magpie page frame is sandboxed without allow-same-origin, so the
  // browser sends the literal "null"; the per-start token is what authorizes
  // the API there. A page opened directly sends the service's own origin.
  return origin === undefined || origin === "null" || OWN.has(origin);
}

function hostAllowed(req, port) {
  const host = String(req.headers.host ?? "").toLowerCase();
  if (!host) return false;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

function authorized(req) {
  const got = Buffer.from(String(req.headers["x-agswitch-token"] ?? ""));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

async function switchAccount(email) {
  if (busy) throw new HttpError(409, "另一个切换正在进行，请稍候");
  busy = true;
  try {
    const { account: target } = await findAccount(email);
    if (!target) throw new HttpError(400, "没有这个账号");

    // Only the running app can tell us it already is the target. The stored
    // consent line and the shared credential both lag behind account rotation,
    // and trusting either one made the button silently do nothing.
    const value = await listAccounts();
    const live = String(value.current?.live ?? "").toLowerCase();
    if (live && live === target.email.toLowerCase()) {
      return { ok: true, already: true, verified: true, email: target.email, live: value.current.live };
    }

    const result = await runPowerShell(["-Email", target.email, "-Json"]);
    const parsed = pickJson(result.stdout);
    if (!parsed) {
      const detail = (result.stderr || result.stdout || "切换脚本没有输出").trim().slice(0, 2000);
      throw new HttpError(500, `切换失败：${detail}`);
    }
    if (!parsed.ok) {
      throw new HttpError(409, String(parsed.message || "切换失败"), parsed);
    }
    cache = null;
    return parsed;
  } finally {
    busy = false;
  }
}

async function handle(req, res, port) {
  if (!hostAllowed(req, port)) {
    return json(req, res, 403, { ok: false, message: "forbidden host" });
  }
  if (!originAllowed(req)) {
    return json(req, res, 403, { ok: false, message: "forbidden origin" });
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    return res.end(html);
  }
  if (url.pathname === "/favicon.ico") {
    res.writeHead(204);
    return res.end();
  }
  if (!url.pathname.startsWith("/api/")) {
    return json(req, res, 404, { ok: false, message: "not found" });
  }
  if (!authorized(req)) {
    return json(req, res, 403, { ok: false, message: "forbidden" });
  }

  if (url.pathname === "/api/accounts" && req.method === "GET") {
    const value = await listAccounts();
    return json(req, res, 200, { ok: true, ...withTags(value) });
  }
  if (url.pathname === "/api/refresh" && req.method === "POST") {
    cache = null;
    const value = await listAccounts(true);
    return json(req, res, 200, { ok: true, ...withTags(value) });
  }
  if (url.pathname === "/api/tags" && req.method === "POST") {
    const body = await readBody(req);
    const email = String(body.email ?? "").trim();
    const tag = String(body.tag ?? "");
    if (!email || email.length > 320) throw new HttpError(400, "缺少账号");
    if (tag !== "pro" && tag !== "disabled" && tag !== "browser") throw new HttpError(400, "未知标签");
    const key = email.toLowerCase();
    const current = { ...(tags[key] || { pro: "free", disabled: false, browser: "" }) };
    if (tag === "pro") current.pro = current.pro === "paid" ? "free" : "paid";
    else if (tag === "disabled") current.disabled = !current.disabled;
    else {
      // 来自哪个浏览器: the value is set outright, empty clears it.
      const browser = String(body.value ?? "").trim().toLowerCase();
      if (browser && !BROWSER_TAGS.has(browser)) throw new HttpError(400, "未知浏览器");
      current.browser = browser;
    }
    if (current.pro === "paid" || current.disabled || current.browser) tags[key] = current;
    else delete tags[key];
    await queueTagsSave();
    return json(req, res, 200, { ok: true, email, tags: tagsFor(email) });
  }
  if (url.pathname === "/api/usage" && req.method === "POST") {
    const body = await readBody(req);
    const email = String(body.email ?? "").trim();
    if (!email) throw new HttpError(400, "缺少账号");
    const entry = await probeAccountUsage(email);
    if (entry.usage) return json(req, res, 200, { ok: true, usage: entry.usage });
    // One Chinese line, not the page agy printed: the page shows this as it is.
    throw new HttpError(502, entry.failure.message, { kind: entry.failure.kind, ...(entry.failure.link ? { link: entry.failure.link } : {}) });
  }
  if (url.pathname === "/api/browsers" && req.method === "GET") {
    const value = await runBrowsers(["-Json"]);
    if (value.ok !== true) throw new HttpError(500, value.message || "读不到浏览器列表");
    return json(req, res, 200, value);
  }
  if (url.pathname === "/api/browsers" && req.method === "POST") {
    const body = await readBody(req);
    const progId = String(body.progId ?? "").trim();
    if (!progId) throw new HttpError(400, "缺少浏览器");
    const value = await runBrowsers(["-Set", progId, "-Json"]);
    if (value.ok !== true) throw new HttpError(409, value.message || "切换默认浏览器失败", value);
    return json(req, res, 200, value);
  }
  if (url.pathname === "/api/screenshot" && req.method === "POST") {
    const shot = await takeScreenshot();
    if (!shot.ok) throw new HttpError(500, shot.message || "截图失败");
    return json(req, res, 200, { ok: true, path: shot.path });
  }
  if (url.pathname === "/api/auto" && req.method === "GET") {
    return json(req, res, 200, { ok: true, ...(autoSwitch ? autoSwitch.snapshot() : {}) });
  }
  if (url.pathname === "/api/auto" && req.method === "POST") {
    const body = await readBody(req);
    if (!autoSwitch) throw new HttpError(503, "自动切换还没启动");
    return json(req, res, 200, { ok: true, ...autoSwitch.setEnabled(body.enabled === true) });
  }
  if (url.pathname === "/api/switch" && req.method === "POST") {
    const body = await readBody(req);
    const email = String(body.email ?? "").trim();
    if (!email) throw new HttpError(400, "缺少账号");
    const result = await switchAccount(email);
    return json(req, res, 200, result);
  }
  return json(req, res, 404, { ok: false, message: "not found" });
}

export async function startServer(options = {}) {
  await loadTags();
  await listAccounts(true);
  html = await fsp.readFile(uiFile, "utf8");
  html = html.replaceAll("__AGSWITCH_TOKEN__", TOKEN);

  const requested = Number(options.port);
  const port = Number.isFinite(requested) && requested > 0 ? requested : 3491;

  const server = http.createServer((req, res) => {
    handle(req, res, server.address()?.port ?? port).catch((error) => {
      if (res.headersSent) {
        try { res.end(); } catch { }
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      const body = {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof HttpError && error.detail ? { detail: error.detail } : {}),
      };
      json(req, res, status, body);
    });
  });

  // The previous plugin host may still hold this fixed port for a moment
  // while it finishes its last call; page-chat does the same and waits.
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off("error", onError);
          reject(error);
        };
        server.once("error", onError);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", onError);
          resolve();
        });
      });
      break;
    } catch (error) {
      if (error?.code !== "EADDRINUSE" || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  const actualPort = server.address().port;
  OWN = new Set([
    `http://127.0.0.1:${actualPort}`,
    `http://localhost:${actualPort}`,
  ]);

  // Watches the desktop app for a quota refusal of the account it is running
  // and, on a confirmed one, hands the desktop to the next 付费 Pro account.
  if (!autoSwitch) {
    autoSwitch = createAutoSwitch({
      stateFile: AUTO_FILE,
      tailRoot: BRAIN_ROOT,
      deps: {
        readLive: async () => {
          const live = await readLiveSession();
          return live ? { email: live.email } : null;
        },
        candidates: async () => {
          const value = await listAccounts(true);
          return value.accounts.map((row) => {
            const marks = tagsFor(row.email);
            return { email: row.email, pro: marks.pro, disabled: marks.disabled };
          });
        },
        switchTo: (email) => switchAccount(email),
        log: (message) => console.log(`[agswitch] auto: ${message}`),
      },
    });
    autoSwitch.start();
  }
  return { port: actualPort, server };
}
