// Finding, starting and stopping the agy CLI, the way magpie's own agy-cli
// plugin does it (packages/agy-cli's platform.mjs and account.mjs):
//
// - an agy the user installed wins over the copy a plugin installed itself, and
//   every folder agy is commonly installed in is looked at, not just one;
// - a `agy.cmd`/`agy.bat` shim (an npm install) is run through cmd.exe with the
//   escaping cmd needs, because Windows cannot start a batch file directly;
// - a read for an account runs agy in that account's home, with SSH_CONNECTION
//   set so agy keeps the sign-in in the account's token file instead of the one
//   keyring entry every account would share;
// - a read that runs out of time is ended as a tree: agy starts helper
//   processes, and killing the parent alone leaves them behind holding the
//   pipes, so the read neither finishes nor frees anything.

import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const WINDOWS = process.platform === "win32";

// The folders agy is installed in, in the order the user's own install is
// preferred over a plugin's copy.
export function agyCandidates(env = process.env, home = os.homedir()) {
  const names = WINDOWS ? ["agy.exe", "agy.cmd", "agy.bat"] : ["agy"];
  const candidates = [];
  if (env.AGY_PATH) candidates.push(env.AGY_PATH);
  if (env.AGSWITCH_AGY) candidates.push(env.AGSWITCH_AGY);
  const search = env.PATH || env.Path || "";
  for (const directory of search.split(WINDOWS ? ";" : ":")) {
    const cleaned = directory.trim().replace(/^"|"$/g, "");
    if (!cleaned) continue;
    for (const name of names) candidates.push(path.join(cleaned, name));
  }
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const directories = WINDOWS
    ? [
        path.join(local, "agy", "bin"),
        path.join(local, "Programs", "Antigravity", "bin"),
        path.join(home, ".local", "bin"),
        path.join(home, ".gemini", "bin"),
        // the copy magpie's agy-cli plugin installs when the machine has none
        path.join(local, "magpie-agy-cli"),
      ]
    : [path.join(home, ".local", "bin"), path.join(home, ".gemini", "bin"), "/usr/local/bin", "/opt/homebrew/bin"];
  for (const directory of directories) for (const name of names) candidates.push(path.join(directory, name));
  return candidates;
}

// The first candidate that exists, or null. A bare "agy" is never returned:
// starting a name that may not resolve reports a spawn failure that looks like
// an agy error instead of "no agy on this machine".
export function findAgy(env = process.env, home = os.homedir()) {
  for (const candidate of agyCandidates(env, home)) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not there; the next one may be
    }
  }
  return null;
}

// cmd.exe's escaping, as node-cross-spawn does it: a batch file cannot be
// started by CreateProcess, and the command line cmd gets needs its quotes and
// metacharacters escaped or the arguments arrive mangled.
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function cmdArgument(value, doubleEscape) {
  let argument = String(value);
  if (/[\0\r\n]/.test(argument)) throw new Error("an agy argument contains a line break");
  argument = argument.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  argument = argument.replace(/(?=(\\+?)?)\1$/, "$1$1");
  const quoted = `"${argument}"`.replace(CMD_META, "^$1");
  return doubleEscape ? quoted.replace(CMD_META, "^$1") : quoted;
}

export function agySpawnSpec(file, args, env = process.env) {
  if (!WINDOWS || !/\.(?:cmd|bat)$/i.test(file)) return { file, args, options: {} };
  if (/[\0\r\n]/.test(file)) throw new Error("the agy path contains a line break");
  const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(file);
  const command = [path.win32.normalize(file).replace(CMD_META, "^$1"), ...args.map((arg) => cmdArgument(arg, doubleEscape))].join(" ");
  return {
    file: env.ComSpec || env.COMSPEC || "cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", `"${command}"`],
    options: { windowsVerbatimArguments: true },
  };
}

// The folders tool managers keep their tools in. An account's agy runs with
// HOME/USERPROFILE in that account's home, and so does every shim it starts; a
// manager that finds its folders from HOME (mise, volta) would look there, find
// nothing and fail. Each folder the parent already names stays as it is.
export function toolHomes(parent = process.env) {
  const named = (name) => {
    const key = Object.keys(parent).find((candidate) => (WINDOWS ? candidate.toUpperCase() === name : candidate === name));
    const value = key == null ? "" : parent[key];
    return typeof value === "string" ? value : "";
  };
  const home = named(WINDOWS ? "USERPROFILE" : "HOME") || os.homedir();
  const out = {
    MISE_CONFIG_DIR: path.join(named("XDG_CONFIG_HOME") || path.join(home, ".config"), "mise"),
    MISE_STATE_DIR: path.join(named("XDG_STATE_HOME") || path.join(home, ".local", "state"), "mise"),
    RUSTUP_HOME: path.join(home, ".rustup"),
    CARGO_HOME: path.join(home, ".cargo"),
  };
  if (!WINDOWS) {
    Object.assign(out, {
      MISE_DATA_DIR: path.join(named("XDG_DATA_HOME") || path.join(home, ".local", "share"), "mise"),
      ASDF_DATA_DIR: path.join(home, ".asdf"),
      VOLTA_HOME: path.join(home, ".volta"),
      PYENV_ROOT: path.join(home, ".pyenv"),
    });
  }
  for (const name of Object.keys(out)) if (named(name)) delete out[name];
  return out;
}

// The environment an agy for the account at home runs with. Windows treats
// environment names case-insensitively, so the caller's PATH spelling wins.
export function accountEnv(home, parent = process.env, extra = {}) {
  const env = {};
  const names = new Map();
  for (const source of [parent, home ? toolHomes(parent) : {}, home ? { HOME: home, ...(WINDOWS ? { USERPROFILE: home } : {}), SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0" } : {}, extra]) {
    for (const [key, value] of Object.entries(source || {})) {
      if (value === undefined) continue;
      const name = WINDOWS ? key.toUpperCase() : key;
      if (names.has(name)) delete env[names.get(name)];
      names.set(name, key);
      env[key] = value;
    }
  }
  const hasUpdate = [...names.keys()].some((name) => name.toUpperCase() === "AGY_CLI_DISABLE_AUTO_UPDATE");
  if (!hasUpdate) env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return env;
}

export class AgyTimeout extends Error {
  constructor(ms, output) {
    super(`agy 超过 ${Math.round(ms / 1000)} 秒没有返回`);
    this.output = String(output ?? "");
  }
}

export class AgySpawnError extends Error {}

// runAgy starts agy and collects its output until it exits or the deadline
// passes. It never throws for a non-zero exit: the caller reads the code. A
// read that runs out of time is ended as a tree, and its caller gets
// AgyTimeout with whatever agy had printed by then.
export function runAgy(file, args, { cwd, env, deadline, maxOutputBytes = 1024 * 1024, onChild } = {}) {
  return new Promise((resolve, reject) => {
    let spec;
    try {
      spec = agySpawnSpec(file, args, env);
    } catch (error) {
      reject(new AgySpawnError(String(error?.message || error)));
      return;
    }
    let child;
    let settled = false;
    let stopped = false;
    let bytes = 0;
    const stdout = [];
    const stderr = [];
    let timer;
    const collected = () => Buffer.concat(stdout).toString("utf8") + "\n" + Buffer.concat(stderr).toString("utf8");

    const killTree = () => {
      let spawned = false;
      try {
        const killer = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
        killer?.unref?.();
        spawned = Boolean(killer);
      } catch {
        // no taskkill; the direct kill below is the fallback
      }
      if (!spawned) {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        return;
      }
      // a windowless child can refuse the first kill; make sure the parent goes
      setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } }, 500).unref?.();
    };

    const stop = () => {
      if (!child?.pid || stopped) return;
      stopped = true;
      if (WINDOWS) killTree();
      else {
        try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
      }
    };

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) stop();
      child?.stdout?.destroy?.();
      child?.stderr?.destroy?.();
      if (error) reject(error);
      else resolve(result);
    };

    if (Date.now() >= deadline) {
      finish(new AgyTimeout(0, ""));
      return;
    }

    try {
      child = spawn(spec.file, spec.args, {
        cwd,
        env,
        ...spec.options,
        windowsHide: true,
        detached: !WINDOWS,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish(new AgySpawnError(String(error?.message || error)));
      return;
    }
    onChild?.(child);

    timer = setTimeout(() => finish(new AgyTimeout(deadline - Date.now(), collected())), Math.max(1, deadline - Date.now()));

    const collect = (chunks) => (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) {
        finish(new Error("agy 的输出超过了大小上限"));
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", (error) => finish(new AgySpawnError(String(error?.message || error))));
    // close, not exit: a helper that inherited the pipes keeps exit from meaning
    // "output finished". exit still ends the tree, so the pipes close promptly.
    child.on("exit", () => { if (!settled) stop(); });
    child.on("close", (code) => finish(null, { code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }));
  });
}

// `agy --version` answers for a binary, not for an account, and it needs no
// sign-in. Its answer is kept per binary (real path, size, modification time),
// so an agy updated in place is asked again while twenty accounts are read.
const versionCache = new Map();

async function binaryKey(file) {
  try {
    const real = await fsp.realpath(file);
    const stat = await fsp.stat(real);
    return `${real}\0${stat.size}\0${stat.mtimeMs}`;
  } catch {
    return "";
  }
}

export async function agyVersion(file, options) {
  const key = await binaryKey(file);
  if (key) {
    const cached = versionCache.get(key);
    if (cached) return cached;
  }
  const result = await runAgy(file, ["--version"], { ...options, maxOutputBytes: 64 * 1024 });
  if (result.code !== 0) {
    throw new AgySpawnError((result.stderr || result.stdout || "").trim().slice(0, 200) || `agy --version 退出码 ${result.code}`);
  }
  const version = result.stdout.trim();
  if (key && /^\d+\.\d+\.\d+$/.test(version)) versionCache.set(key, version);
  return version;
}
