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
const ACCOUNTS_ROOT = path.join(os.homedir(), ".local", "state", "magpie-agy-bridge", "accounts");
const APP_STORAGE = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Antigravity", "app_storage.json");
let OWN = new Set();
let html = "";
let cache = null;
let busy = false;
let tags = {};
let savingTags = Promise.resolve();
let usageByEmail = new Map();
let usageBusy = false;

class HttpError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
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

function runPowerShell(args, timeout = 120_000) {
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

function lastJson(text) {
  const lines = String(text ?? "").trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // keep looking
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

async function scanAccounts() {
  let entries = [];
  try {
    entries = await fsp.readdir(ACCOUNTS_ROOT, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(ACCOUNTS_ROOT, entry.name, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    try {
      const [raw, stat] = await Promise.all([fsp.readFile(file, "utf8"), fsp.stat(file)]);
      const document = JSON.parse(raw);
      const token = document?.token;
      if (!token?.refresh_token) continue;
      const email = String(document.id_token_email ?? "").trim();
      if (!email) continue;
      rows.push({ email, expiry: String(token.expiry ?? ""), home: entry.name, at: stat.mtimeMs });
    } catch {
      // A half-written home is skipped until it is readable.
    }
  }
  const latest = new Map();
  for (const row of rows) {
    const key = row.email.toLowerCase();
    const previous = latest.get(key);
    if (!previous || row.at > previous.at) latest.set(key, row);
  }
  return [...latest.values()]
    .sort((a, b) => a.email.localeCompare(b.email))
    .map(({ email, expiry, home }) => ({ email, expiry, home }));
}

async function readCurrentEmail() {
  try {
    const document = JSON.parse(await fsp.readFile(APP_STORAGE, "utf8"));
    const key = Object.keys(document).find((name) => /^(agy|jetski)\.onboarding\.lastLoginUsername$/.test(name));
    const email = key ? String(document[key] ?? "").trim() : "";
    if (email) return email;
  } catch {
    // Antigravity has not written its state yet.
  }
  return "";
}

async function listAccounts(force = false) {
  if (!force && cache && Date.now() - cache.at < 2000) return cache.value;
  const accounts = await scanAccounts();
  const email = await readCurrentEmail();
  const value = { accounts, current: email ? { email } : null };
  cache = { at: Date.now(), value };
  return value;
}

function findAgy() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    process.env.AGY_PATH,
    path.join(local, "agy", "bin", "agy.exe"),
    path.join(local, "magpie-agy-cli", "agy.exe"),
    path.join(local, "Programs", "Antigravity", "bin", "agy.exe"),
  ].filter(Boolean);
  return candidates.find((candidate) => {
    try { return fs.existsSync(candidate); } catch { return false; }
  }) || "agy";
}

function runAgyUsage(home) {
  return new Promise((resolve, reject) => {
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
      ["-p", "/usage", "--output-format", "json", "--print-timeout", "60s"],
      { env, windowsHide: true, timeout: 90_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const output = String(stdout ?? "").trim();
        let report = null;
        try { report = output ? JSON.parse(output) : null; } catch { }
        if (report) {
          resolve(report);
          return;
        }
        const detail = String(stderr ?? "").trim() || output || (error?.message ?? "agy usage 没有输出");
        reject(new Error(detail.replace(/\s+/g, " ").slice(0, 500)));
      },
    );
  });
}

export function parseUsageReport(report) {
  if (report?.status !== "SUCCESS" || report?.command?.name !== "usage") {
    const said = String(report?.error || report?.response || "agy 没有返回用量数据");
    if (/authentication|sign in|login|unauthenticated/i.test(said)) {
      throw new Error("该账号需要重新登录，无法读取用量");
    }
    throw new Error(said.replace(/\s+/g, " ").slice(0, 500));
  }
  const groups = Array.isArray(report.command.data?.groups) ? report.command.data.groups : [];
  const windows = [];
  for (const group of groups) {
    const pool = String(group?.displayName ?? group?.display_name ?? group?.name ?? "Quota")
      .replace(/\s+models$/i, "").trim();
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (bucket?.disabled === true) continue;
      const remaining = bucket?.remaining;
      let fraction = bucket?.remainingFraction ?? bucket?.remaining_fraction;
      if (fraction === undefined) fraction = remaining?.remainingFraction ?? remaining?.remaining_fraction;
      if (fraction === undefined && remaining?.case === "remainingFraction") fraction = remaining.value;
      const number = typeof fraction === "number" ? fraction : Number(fraction);
      if (!Number.isFinite(number) || number < 0 || number > 1) continue;
      const used = Math.round((1 - number) * 1000) / 10;
      const raw = String(bucket?.displayName ?? bucket?.display_name ?? bucket?.name ?? bucket?.bucketId ?? bucket?.id ?? "quota");
      const label = /5\s*h|5\s*hours?|five[ _-]?hours?|session/i.test(raw)
        ? "5h"
        : /7\s*d|7\s*days?|week/i.test(raw) ? "7d" : raw;
      const reset = bucket?.resetTime ?? bucket?.reset_time ?? null;
      windows.push({ pool, label, used, resetsAt: reset });
    }
  }
  if (!windows.length) throw new Error("没有可用的 quota 数据");
  const five = windows.filter((window) => window.label === "5h");
  const primary = (five.length ? five : windows).slice().sort((a, b) => b.used - a.used)[0];
  return { primary, windows, fetchedAt: new Date().toISOString() };
}

async function fetchUsage(account) {
  const report = await runAgyUsage(account.home);
  const usage = parseUsageReport(report);
  usageByEmail.set(account.email.toLowerCase(), usage);
  return usage;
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
    const value = await listAccounts(true);
    const target = value.accounts.find((row) => String(row.email).toLowerCase() === email.toLowerCase());
    if (!target) throw new HttpError(400, "没有这个账号");
    if (value.current && String(value.current.email).toLowerCase() === email.toLowerCase()) {
      return { ok: true, already: true, message: "已经是当前账号" };
    }

    const result = await runPowerShell(["-Email", target.email, "-Json"], 180_000);
    const parsed = lastJson(result.stdout);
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
    if (usageBusy) throw new HttpError(409, "另一个用量读取正在进行，请稍候");
    usageBusy = true;
    try {
      const body = await readBody(req);
      const email = String(body.email ?? "").trim();
      if (!email) throw new HttpError(400, "缺少账号");
      const value = await listAccounts(true);
      const target = value.accounts.find((row) => row.email.toLowerCase() === email.toLowerCase());
      if (!target) throw new HttpError(400, "没有这个账号");
      const usage = await fetchUsage(target);
      return json(req, res, 200, { ok: true, usage });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, error?.message || "读取用量失败");
    } finally {
      usageBusy = false;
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
