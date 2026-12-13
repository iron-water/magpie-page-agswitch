// Reading an account's quota, following magpie's own agy-cli plugin
// (packages/agy-cli/usage.mjs) instead of guessing at `agy`'s output:
//
// - the agy build decides the command. `agy usage` came in 1.5.22 and is a
//   plain quota read; before it the only way was `agy -p /usage`, a print-mode
//   turn that asks Google a dozen times over 5–20 seconds. Running the turn
//   first and the subcommand second (or both every time) is what made a read
//   take 20 seconds and a refusal take 40;
// - a refusal by Google (eligibility, a verified account, a licence, an
//   account disabled for terms) is final and is reported at once, in a
//   sentence that says what to do about it, not by re-running agy twice and
//   pasting its English at the user;
// - only a network hiccup or an empty answer is worth a second try;
// - agy runs in a scratch folder with instructions that forbid tools, a
//   BROWSER that goes nowhere, and auto-update off, so a read cannot start a
//   model turn, open a sign-in page, or update the binary under itself.

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgySpawnError, AgyTimeout, accountEnv, agyVersion, runAgy } from "./agy.mjs";

// agy 1.5.22 added `agy usage`, which reads the quota without print mode.
const USAGE_SUBCOMMAND_VERSION = "1.5.22";
const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_TIMEOUT_MS = 120_000;
const USAGE_INSTRUCTIONS = "Do not run model prompts or tools.\n";

export class UsageError extends Error {
  constructor(message, { kind = "error", detail = "", link = "", retryable = false } = {}) {
    super(message);
    this.kind = kind;
    this.detail = detail;
    this.link = link;
    this.retryable = retryable;
  }
}

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? "").trim());
  return match ? match.slice(1).map(Number) : null;
}

export function agyHasUsageSubcommand(version) {
  const have = parseVersion(version);
  const need = parseVersion(USAGE_SUBCOMMAND_VERSION);
  if (!have) return null; // unknown: try `usage`, fall back to print mode
  for (let i = 0; i < 3; i += 1) {
    if (have[i] > need[i]) return true;
    if (have[i] < need[i]) return false;
  }
  return true;
}

// agy logs diagnostics of its own (a cache lookup before the keyring loads);
// they are not what happened.
function withoutDiagnostics(output) {
  return String(output ?? "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+[^\]]+\]/.test(line))
    .join("\n");
}

const AUTH_TALK = /not (?:logged|signed) in(?:to)?\b|unauthenticated|authentication required|login required|please (?:log|sign) in|sign in again|to sign in|\binvalid_grant\b/i;
const LICENSE_REFUSAL = /valid license of this product|\(#3501\)/i;
const ACCOUNT_DISABLED = /This\s+service\s+has\s+been\s+disabled\s+in\s+this\s+account\s+for\s+violation\s+of\s+Terms\s+of\s+Service/i;
const VERIFY_REFUSAL = /please verify your account in your browser to continue|verification required\. please complete verification|verify your account to continue/i;
const ELIGIBILITY = /eligibility check failed|not eligible|unsupported (?:country|region)|does not support google tos|must be 18 years/i;
const NETWORK = /\b(?:eof|timeout|timed out|deadline exceeded|no such host|connection (?:refused|reset)|network|proxy|tls|ssl|certificate)\b/i;
const UNKNOWN_COMMAND = /unknown (?:command|subcommand)|unrecognized|invalid (?:command|subcommand)|flags? provided but not defined/i;

// The link Google wants the account verified at, when its answer carries one.
export function verifyLinkIn(output) {
  const said = String(output ?? "").replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
  const named = (key) => new RegExp(`"?${key}"?\\s*[:=]\\s*"?(https://[^\\s"'\\\\<>]+)`, "i").exec(said)?.[1];
  const link = named("validation_?link")
    || named("validation_?url")
    || /in your browser to continue:\s*(https:\/\/[^\s"'\\<>]+)/i.exec(said)?.[1]
    || /(https:\/\/accounts\.google\.com\/[^\s"'\\<>]+)/i.exec(said)?.[1]
    || "";
  const trimmed = link.replace(/[).,;\]}]+$/, "");
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" && url.host ? trimmed : "";
  } catch {
    return "";
  }
}

// What to tell the user when agy's output names a refusal by Google. Each one
// is final for this account: agy itself gets the same answer, so re-running it
// cannot help.
export function classifyAgyFailure(output) {
  const said = withoutDiagnostics(output);
  if (!said.trim()) {
    return { kind: "empty", message: "agy 没有输出任何内容", retryable: true, detail: "" };
  }
  if (LICENSE_REFUSAL.test(said)) {
    return {
      kind: "license",
      message: "Google 拒绝了这个账号使用 Antigravity（403 #3501：没有该产品的有效许可），agy 自己也是同样的答复，读不到用量。",
      retryable: false,
      detail: firstLine(said),
    };
  }
  if (ACCOUNT_DISABLED.test(said)) {
    return {
      kind: "disabled",
      message: "Google 已因违反服务条款停用了这个账号的 Antigravity 访问（403），需要先申诉，读不到用量。",
      retryable: false,
      detail: firstLine(said),
    };
  }
  if (AUTH_TALK.test(said)) {
    return {
      kind: "auth",
      message: "这个账号需要重新登录 agy，登录后才能读取用量。",
      retryable: false,
      detail: firstLine(said),
    };
  }
  if (VERIFY_REFUSAL.test(said)) {
    const link = verifyLinkIn(said);
    return {
      kind: "verify",
      message: link
        ? "Google 要求先验证这个账号才能在 Antigravity 里使用，验证后再读。"
        : "Google 要求先验证这个账号才能在 Antigravity 里使用（在浏览器里登录该账号完成验证），验证后再读。",
      link,
      retryable: false,
      detail: firstLine(said),
    };
  }
  if (ELIGIBILITY.test(said) && !NETWORK.test(said)) {
    return {
      kind: "ineligible",
      message: "Google 判定这个账号没有 Antigravity 的使用资格，agy 读不到它的用量。",
      retryable: false,
      detail: firstLine(said),
    };
  }
  if (NETWORK.test(said)) {
    return {
      kind: "network",
      message: "agy 读取用量时网络请求失败，检查网络或代理后再试。",
      retryable: true,
      detail: firstLine(said),
    };
  }
  return { kind: "error", message: "agy 没能读出这个账号的用量。", retryable: false, detail: firstLine(said) };
}

function firstLine(said) {
  const line = withoutDiagnostics(said)
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value && !/^(?:at |\s*at\s)/.test(value)) || "";
  return line.replace(/\s+/g, " ").slice(0, 300);
}

// agy and its wrappers may print a banner around the payload. The last JSON
// object in the stream is the answer; anything before it is commentary.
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

// The reset time agy gives, as an ISO stamp: seconds or milliseconds since the
// epoch, or an ISO stamp. 1970 (what agy prints for a window that has no reset)
// is not a time, and neither is anything before 2000.
export function resetTime(value) {
  if (value == null || value === "" || typeof value === "boolean") return null;
  const raw = String(value);
  let ms;
  if (/^\d+(?:\.\d+)?$/.test(raw)) ms = Number(raw) * (Number(raw) < 1e11 ? 1000 : 1);
  else if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return date.getFullYear() >= 2000 ? date.toISOString() : null;
}

function poolName(value) {
  return String(value || "Quota")
    .replace(/\s+models$/i, "")
    .replace(/\s+and\s+/gi, " & ")
    .trim() || "Quota";
}

// Which window a bucket is: 5h, 7d, or whatever else agy calls it. The
// explicit `window` field wins; an older agy only names the bucket, so its id
// ("gemini-5h", "3p-weekly") and its display name are read too.
function windowLabel(bucket, id, name) {
  const declared = String(bucket?.window ?? bucket?.windowType ?? "").trim().toLowerCase();
  if (/^(?:5h|five[ _-]?hours?|five_hour|session)$/.test(declared) || /(?:^|[-_])5h$/.test(id)) return "5h";
  if (/^(?:weekly|week|7d|seven[ _-]?days?)$/.test(declared) || /(?:weekly|[-_]7d)$/i.test(id)) return "7d";
  if (declared) return declared;
  const said = `${id} ${name}`;
  if (/5\s*h|five[ _-]?hours?|session/i.test(said)) return "5h";
  if (/7\s*d|seven[ _-]?days?|weekly|week/i.test(said)) return "7d";
  return String(name || id || "quota").trim() || "quota";
}

function fractionOf(bucket) {
  const remaining = bucket?.remaining;
  let fraction = bucket?.remainingFraction ?? bucket?.remaining_fraction;
  if (fraction === undefined) fraction = remaining?.remainingFraction ?? remaining?.remaining_fraction;
  if (fraction === undefined && remaining?.case === "remainingFraction") fraction = remaining.value;
  const number = typeof fraction === "number" ? fraction : Number(fraction);
  return Number.isFinite(number) ? number : Number.NaN;
}

// The `response` line agy prints beside the data: "Gemini Models\tWeekly Limit
// Remaining\t98%\t2026-12-20T08:43:51Z". Only used when a build answers with
// text and no groups.
function windowsFromResponse(response) {
  const windows = [];
  for (const line of String(response ?? "").split(/\r?\n/)) {
    const parts = line.split("\t").map((part) => part.trim());
    if (parts.length < 3) continue;
    const percent = Number(parts[2].replace(/%$/, ""));
    if (!Number.isFinite(percent)) continue;
    const pool = poolName(parts[0]);
    const label = windowLabel({}, "", parts[1]);
    windows.push({ pool, label, used: Math.round((100 - percent) * 10) / 10, resetsAt: resetTime(parts[3]) });
  }
  return windows;
}

const POOL_ORDER = ["Gemini", "Claude & GPT"];

function rankPool(pool) {
  const at = POOL_ORDER.indexOf(pool);
  return at < 0 ? POOL_ORDER.length : at;
}

function rankWindow(label) {
  return label === "5h" ? 0 : label === "7d" ? 1 : 2;
}

// parseUsageReport turns agy's report into the slots this page shows:
// { pool, label, used, resetsAt } per measured bucket, busiest first inside a
// pool, and the 5h window before the weekly one. A bucket agy marks disabled or
// gives no usable fraction for is left out: "no figure" is not "0 % used".
export function parseUsageReport(report) {
  if (!report || typeof report !== "object") throw new UsageError("agy 没有返回用量数据", { kind: "empty", retryable: true });
  const groups = Array.isArray(report.command?.data?.groups) ? report.command.data.groups : [];
  const commandName = String(report.command?.name ?? "");
  if (report.status !== "SUCCESS" || (commandName && commandName !== "usage")) {
    const said = String(report.error || report.response || "");
    const failure = classifyAgyFailure(said);
    throw new UsageError(failure.message, { kind: failure.kind, detail: failure.detail, link: failure.link, retryable: failure.retryable });
  }

  const seen = new Map();
  for (const group of groups) {
    const pool = poolName(group?.displayName ?? group?.display_name ?? group?.name);
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (bucket?.disabled === true) continue;
      const fraction = fractionOf(bucket);
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const id = String(bucket?.bucketId ?? bucket?.bucket_id ?? bucket?.id ?? "");
      const name = String(bucket?.displayName ?? bucket?.display_name ?? bucket?.name ?? "");
      const label = windowLabel(bucket, id.toLowerCase(), name);
      const resetsAt = resetTime(bucket?.resetTime ?? bucket?.reset_time);
      const row = { pool, label, used: Math.round((1 - fraction) * 1000) / 10, resetsAt };
      const key = `${pool}|${label}`;
      const previous = seen.get(key);
      // the same pool can report the same window twice; keep the tighter one
      if (!previous || row.used > previous.used) seen.set(key, row);
    }
  }

  let windows = [...seen.values()];
  if (!windows.length && report.response) windows = windowsFromResponse(report.response);
  if (!windows.length) throw new UsageError("agy 没有给出可用的配额数据", { kind: "empty", retryable: true });
  windows.sort((a, b) => rankPool(a.pool) - rankPool(b.pool) || rankWindow(a.label) - rankWindow(b.label) || b.used - a.used);
  const five = windows.filter((window) => window.label === "5h");
  const primary = (five.length ? five : windows).slice().sort((a, b) => b.used - a.used)[0];
  return { primary, windows, fetchedAt: new Date().toISOString() };
}

// A scratch folder for one read: agy reads AGENTS.md as a workspace rule, so a
// prompt a build might run gets told to stay away from tools. BROWSER points at
// a stub that exits 1, so a failed renewal can never open a Google sign-in in
// the user's browser (agy-cli plugins#1234).
async function withWorkspace(fn) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "agswitch-usage-"));
  try {
    await fsp.writeFile(path.join(directory, "AGENTS.md"), USAGE_INSTRUCTIONS, { encoding: "utf8", mode: 0o600 });
    const browser = path.join(directory, process.platform === "win32" ? "open.cmd" : "open");
    await fsp.writeFile(browser, process.platform === "win32" ? "@exit /b 1\r\n" : "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    return await fn(directory, browser);
  } finally {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await fsp.rm(directory, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 3 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(error?.code)) break;
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
  }
}

function timeoutOf(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(number, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
}

// readUsage reads one account's quota.
//
//   file     the agy binary (findAgy)
//   home     the account's home folder (accounts/<id>)
//   timeoutMs the whole read, version check included (default 45 s)
//
// It returns what parseUsageReport gives, with `source` naming the command that
// answered ("usage" or "print"). A refusal by Google throws UsageError with
// retryable false; a network failure or an empty answer throws with true.
export async function readUsage({ file, home, timeoutMs, deadline: given } = {}) {
  const limit = timeoutOf(timeoutMs);
  const deadline = given ?? Date.now() + limit;
  const left = () => Math.max(0, deadline - Date.now());
  if (!left()) throw new UsageError("读取用量的时间已经用完", { kind: "timeout", retryable: true });

  return withWorkspace(async (cwd, browser) => {
    const childEnv = accountEnv(home, process.env, { BROWSER: browser });
    // One version check per binary, not per read: it also says which command
    // this agy has. A version that cannot be read is not fatal — `usage` is
    // tried, and an "unknown command" answer falls back to print mode.
    let version = null;
    try {
      version = await agyVersion(file, { cwd, env: childEnv, deadline: deadline - 1 });
    } catch (error) {
      if (error instanceof AgyTimeout) throw new UsageError("agy 连版本号都没在时限内返回，稍后重试", { kind: "timeout", retryable: true });
      // an agy that cannot say its version may still read a quota; continue
    }
    const hasSubcommand = agyHasUsageSubcommand(version);

    const run = (args, ms) => runAgy(file, args, { cwd, env: childEnv, deadline: Date.now() + Math.max(5_000, ms) });
    const subcommand = () => run(["usage", "--output-format", "json"], Math.min(left() || limit, limit));
    const print = () => run(["-p", "/usage", "--output-format", "json", "--print-timeout", `${Math.max(5, Math.ceil(left() / 1000))}s`], left() || limit);

    let result = null;
    let source = "";

    if (hasSubcommand !== false) {
      source = "usage";
      result = await timed(subcommand(), "agy 读取用量超时（agy 需要连续向 Google 请求十几次，网络慢或走代理时会更久）");
      const answered = result.code === 0 && pickJson(result.stdout);
      if (answered) return { ...parseUsageReport(answered), source };
      const failure = classify(result);
      // only "this agy has no usage subcommand" is worth another command; a
      // refusal by Google is final, and print mode gives the same one
      if (hasSubcommand === true || !UNKNOWN_COMMAND.test(`${result.stderr}\n${result.stdout}`)) throw failure;
    }

    source = "print";
    if (left() < 8_000) {
      throw new UsageError("剩余时间不够再试一次 agy", { kind: "timeout", retryable: true });
    }
    result = await timed(print(), "agy 读取用量超时（print 模式要跑完一轮才给出配额）");
    const answeredPrint = pickJson(result.stdout);
    if (result.code === 0 && answeredPrint) return { ...parseUsageReport(answeredPrint), source };
    throw classify(result);
  });
}

function classify(result) {
  const failure = classifyAgyFailure(`${result.stderr}\n${result.stdout}`);
  return new UsageError(failure.message, {
    kind: failure.kind,
    detail: failure.detail,
    link: failure.link,
    retryable: failure.retryable,
  });
}

async function timed(promise, message) {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof AgyTimeout) throw new UsageError(message, { kind: "timeout", retryable: true, detail: error.output?.trim().slice(0, 300) || "" });
    if (error instanceof AgySpawnError) throw new UsageError(`无法启动 agy：${error.message}`, { kind: "spawn", retryable: false });
    throw error;
  }
}
