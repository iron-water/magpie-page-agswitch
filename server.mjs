import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const switchScript = path.join(here, "server", "switch.ps1");
const uiFile = path.join(here, "web", "index.html");
const powershell = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  : "powershell.exe";

const TOKEN = randomBytes(24).toString("hex");
let OWN = new Set();
let html = "";
let cache = null;
let busy = false;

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
    return json(req, res, 200, { ok: true, ...value });
  }
  if (url.pathname === "/api/refresh" && req.method === "POST") {
    cache = null;
    const value = await listAccounts(true);
    return json(req, res, 200, { ok: true, ...value });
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
