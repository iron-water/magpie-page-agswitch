import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const switchScript = path.join(here, "server", "switch.ps1");
const uiFile = path.join(here, "web", "index.html");
const powershell = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  : "powershell.exe";

const TOKEN = randomBytes(24).toString("hex");
const CONFIG_ROOT = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
const TAGS_FILE = path.join(CONFIG_ROOT, "magpie", "page-agswitch-tags.json");
const ACCOUNTS_ROOT = process.env.AGSWITCH_ACCOUNTS_ROOT
  || path.join(os.homedir(), ".local", "state", "magpie-agy-bridge", "accounts");
const APP_STORAGE = process.env.AGSWITCH_APP_STORAGE
  || path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Antigravity", "app_storage.json");
const DAEMON_ROOT = process.env.AGSWITCH_DAEMON
  || path.join(os.homedir(), ".gemini", "antigravity", "daemon");

// agy's usage command is a plain quota read. The older print-mode form runs a
// full agent turn, so it is only a fallback: it is slower and its output can
// carry extra lines that are not JSON.
const USAGE_ARGS = ["usage", "--json"];
const PRINT_USAGE_ARGS = ["-p", "/usage", "--output-format", "json", "--print-timeout", "60s"];
const USAGE_DEADLINE_MS = 150_000;
const USAGE_SUBCOMMAND_TIMEOUT_MS = 45_000;
const USAGE_PRINT_TIMEOUT_MS = 90_000;
const USAGE_ATTEMPTS = 2;
const USAGE_CONCURRENCY = 2;
const ACCOUNT_CACHE_MS = 2000;

let OWN = new Set();
let html = "";
let cache = null;
let busy = false;
let tags = {};
let savingTags = Promise.resolve();
let usageByEmail = new Map();
const usageInFlight = new Map();
let previousAccounts = [];
let usageSubcommand = true;

class HttpError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

class ProbeError extends Error {
  constructor(message, retryable) {
    super(message);
    this.retryable = retryable === true;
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

// agy and PowerShell both add their own lines around a JSON payload (banners,
// update notices, MCP warnings). Read the last JSON object instead of insisting
// that the whole stream is one document, otherwise a single stray line turns a
// good answer into "no output".
export function pickJson(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // not one document; look for the last line that is
  }
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      return JSON.parse(line);
    } catch {
      // keep looking
    }
  }
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {
      // nothing usable
    }
  }
  return null;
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
      if (Array.isArray(value)) {
        pro = value.includes("pro") ? "paid" : "free";
        disabled = value.includes("disabled");
      } else if (value && typeof value === "object") {
        pro = value.pro === "paid" ? "paid" : "free";
        disabled = value.disabled === true;
      } else {
        continue;
      }
      if (pro === "paid" || disabled) tags[email.trim().toLowerCase()] = { pro, disabled };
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
  };
}

function withTags(value) {
  return {
    ...value,
    accounts: value.accounts.map((account) => ({
      ...account,
      tags: tagsFor(account.email),
      usage: usageByEmail.get(account.email.toLowerCase()) || null,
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
  const file = path.join(ACCOUNTS_ROOT, home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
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
    entries = await fsp.readdir(ACCOUNTS_ROOT, { withFileTypes: true });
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

function findAgy() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    process.env.AGY_PATH,
    process.env.AGSWITCH_AGY,
    path.join(local, "agy", "bin", "agy.exe"),
    path.join(local, "magpie-agy-cli", "agy.exe"),
    path.join(local, "Programs", "Antigravity", "bin", "agy.exe"),
  ].filter(Boolean);
  return candidates.find((candidate) => {
    try { return fs.existsSync(candidate); } catch { return false; }
  }) || "agy";
}

function runAgy(args, home, timeout) {
  return new Promise((resolve) => {
    const accountHome = path.join(ACCOUNTS_ROOT, home);
    const env = {
      ...process.env,
      HOME: accountHome,
      USERPROFILE: accountHome,
      SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    };
    execFile(
      findAgy(),
      args,
      { env, windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : -1) : 0,
          timedOut: Boolean(error?.killed),
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

function describeAgyFailure(result, timeout) {
  if (result.timedOut) return `agy 超过 ${Math.round(timeout / 1000)} 秒没有返回`;
  const said = String(result.stderr ?? "").trim() || String(result.stdout ?? "").trim();
  if (!said) return `agy 没有输出（退出码 ${result.code}）`;
  return said.replace(/\s+/g, " ").slice(0, 400);
}

async function probeUsage(account, deadline) {
  const budget = (limit) => Math.max(5_000, Math.min(limit, deadline - Date.now()));
  const failures = [];

  if (usageSubcommand) {
    const result = await runAgy(USAGE_ARGS, account.home, budget(USAGE_SUBCOMMAND_TIMEOUT_MS));
    const report = pickJson(result.stdout);
    if (report) {
      usageSubcommand = true;
      return report;
    }
    const said = `${result.stderr}\n${result.stdout}`;
    if (/unknown (command|subcommand)|unrecognized|invalid (command|subcommand)|agy\.exe help usage/i.test(said)) {
      usageSubcommand = false;
    } else {
      failures.push(describeAgyFailure(result, USAGE_SUBCOMMAND_TIMEOUT_MS));
    }
  }

  if (deadline - Date.now() > 8_000) {
    const result = await runAgy(PRINT_USAGE_ARGS, account.home, budget(USAGE_PRINT_TIMEOUT_MS));
    const report = pickJson(result.stdout);
    if (report) return report;
    failures.push(describeAgyFailure(result, USAGE_PRINT_TIMEOUT_MS));
  }

  throw new ProbeError(failures.join("；") || "agy 没有返回用量数据", true);
}

function fractionOf(bucket) {
  const remaining = bucket?.remaining;
  let fraction = bucket?.remainingFraction ?? bucket?.remaining_fraction;
  if (fraction === undefined) fraction = remaining?.remainingFraction ?? remaining?.remaining_fraction;
  if (fraction === undefined && remaining?.case === "remainingFraction") fraction = remaining.value;
  const number = typeof fraction === "number" ? fraction : Number(fraction);
  return Number.isFinite(number) ? number : Number.NaN;
}

function normalizePool(pool) {
  return String(pool || "Quota").replace(/\s+models$/i, "").trim() || "Quota";
}

function cleanReset(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const stamp = value > 1e12 ? value : value * 1000;
    const date = new Date(stamp);
    return date.getFullYear() >= 2000 ? date.toISOString() : null;
  }
  const text = String(value).trim();
  const date = new Date(text);
  if (Number.isNaN(date.getTime()) || date.getFullYear() < 2000) return null;
  return date.toISOString();
}

export function parseUsageReport(report) {
  if (!report || typeof report !== "object") throw new ProbeError("agy 没有返回用量数据", true);
  const groups = Array.isArray(report.command?.data?.groups) ? report.command.data.groups : [];
  const commandName = String(report.command?.name ?? "");
  if (report.status !== "SUCCESS" || (commandName && commandName !== "usage")) {
    const said = String(report.error || report.response || "agy 没有返回用量数据");
    if (/authentication|sign in|login|unauthenticated|invalid_grant|credential|reauth/i.test(said)) {
      throw new ProbeError("该账号需要重新登录，无法读取用量", false);
    }
    throw new ProbeError(said.replace(/\s+/g, " ").slice(0, 500), true);
  }

  const windows = [];
  const seen = new Map();
  for (const group of groups) {
    const pool = normalizePool(group?.displayName ?? group?.display_name ?? group?.name);
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (bucket?.disabled === true) continue;
      const fraction = fractionOf(bucket);
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const used = Math.round((1 - fraction) * 1000) / 10;
      const raw = String(bucket?.displayName ?? bucket?.display_name ?? bucket?.name ?? bucket?.bucketId ?? bucket?.id ?? "quota");
      const window = String(bucket?.window ?? bucket?.windowType ?? "").toLowerCase();
      const label = window === "5h" || window === "five_hour" || /5\s*h|5\s*hours?|five[ _-]?hours?|session/i.test(raw)
        ? "5h"
        : window === "weekly" || window === "7d" || /7\s*d|7\s*days?|week/i.test(raw) ? "7d" : raw;
      const resetsAt = cleanReset(bucket?.resetTime ?? bucket?.reset_time ?? bucket?.resetTimeSeconds ?? null);
      const key = `${pool.toLowerCase()}|${label}`;
      const row = { pool, label, used, resetsAt };
      const previous = seen.get(key);
      // The same pool can report the same window twice; keep the tighter one.
      if (!previous || row.used > previous.used) seen.set(key, row);
    }
  }
  windows.push(...seen.values());

  if (!windows.length) throw new ProbeError("没有可用的 quota 数据", true);
  const five = windows.filter((window) => window.label === "5h");
  const primary = (five.length ? five : windows).slice().sort((a, b) => b.used - a.used)[0];
  return { primary, windows, fetchedAt: new Date().toISOString() };
}

async function fetchUsage(account) {
  const deadline = Date.now() + USAGE_DEADLINE_MS;
  let lastError = null;
  for (let attempt = 0; attempt < USAGE_ATTEMPTS; attempt += 1) {
    if (deadline - Date.now() < 6_000) break;
    try {
      const report = await probeUsage(account, deadline);
      const usage = parseUsageReport(report);
      usageByEmail.set(account.email.toLowerCase(), usage);
      return usage;
    } catch (error) {
      lastError = error;
      if (!(error instanceof ProbeError) || !error.retryable) throw error;
      if (deadline - Date.now() < 15_000) throw error;
      await sleep(800);
    }
  }
  throw lastError ?? new ProbeError("读取用量失败", true);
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

async function probeAccountUsage(email) {
  const { account } = await findAccount(email);
  if (!account) throw new HttpError(400, "没有这个账号");
  return fetchUsage(account);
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
    if (tag !== "pro" && tag !== "disabled") throw new HttpError(400, "未知标签");
    const key = email.toLowerCase();
    const current = tags[key] || { pro: "free", disabled: false };
    if (tag === "pro") current.pro = current.pro === "paid" ? "free" : "paid";
    else current.disabled = !current.disabled;
    if (current.pro === "paid" || current.disabled) tags[key] = current;
    else delete tags[key];
    await queueTagsSave();
    return json(req, res, 200, { ok: true, email, tags: tagsFor(email) });
  }
  if (url.pathname === "/api/usage" && req.method === "POST") {
    const body = await readBody(req);
    const email = String(body.email ?? "").trim();
    if (!email) throw new HttpError(400, "缺少账号");
    const key = email.toLowerCase();
    let pending = usageInFlight.get(key);
    if (!pending) {
      if (usageInFlight.size >= USAGE_CONCURRENCY) {
        throw new HttpError(429, "另一个用量读取正在进行，请稍候");
      }
      pending = probeAccountUsage(email).finally(() => usageInFlight.delete(key));
      usageInFlight.set(key, pending);
    }
    try {
      const usage = await pending;
      return json(req, res, 200, { ok: true, usage });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, error?.message || "读取用量失败");
    }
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
  return { port: actualPort, server };
}
