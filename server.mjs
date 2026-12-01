import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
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
const TAG_ORDER = ["recent", "pro", "disabled"];
const TAG_SET = new Set(TAG_ORDER);
let OWN = new Set();
let html = "";
let cache = null;
let busy = false;
let tags = {};
let savingTags = Promise.resolve();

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
    for (const [email, list] of Object.entries(accounts)) {
      if (typeof email !== "string" || !Array.isArray(list)) continue;
      const clean = TAG_ORDER.filter((tag) => list.includes(tag));
      if (clean.length) tags[email.trim().toLowerCase()] = clean;
    }
  } catch {
    // No file yet, or it is unreadable; starting empty is fine.
  }
}

function tagsFor(email) {
  return tags[String(email ?? "").trim().toLowerCase()] || [];
}

function withTags(value) {
  return {
    ...value,
    accounts: value.accounts.map((account) => ({ ...account, tags: tagsFor(account.email) })),
  };
}

function queueTagsSave() {
  const snapshot = JSON.stringify({ version: 1, accounts: tags }, null, 2);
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

async function listAccounts(force = false) {
  if (!force && cache && Date.now() - cache.at < 2000) return cache.value;
  const result = await runPowerShell(["-List", "-Json"], 30_000);
  const parsed = lastJson(result.stdout);
  if (!parsed || !Array.isArray(parsed.accounts)) {
    const detail = (result.stderr || result.stdout || "no output").trim().slice(0, 2000);
    throw new HttpError(500, `读取账号失败：${detail}`);
  }
  cache = { at: Date.now(), value: parsed };
  return parsed;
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
    if (!TAG_SET.has(tag)) throw new HttpError(400, "未知标签");
    const key = email.toLowerCase();
    const next = new Set(tags[key] || []);
    if (next.has(tag)) next.delete(tag);
    else next.add(tag);
    const list = TAG_ORDER.filter((name) => next.has(name));
    if (list.length) tags[key] = list;
    else delete tags[key];
    await queueTagsSave();
    return json(req, res, 200, { ok: true, email, tags: list });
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
