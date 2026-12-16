// Reacts to a quota refusal the desktop app wrote down: wait a random moment
// inside five minutes, then hand the desktop to the next account tagged 付费
// Pro and not 已禁用.
//
// Every guard here leans the same way. A refusal is only acted on when the
// running app answers with the account it reports right now, that account has
// been the same one continuously since before the refusal was written, and the
// refusal is newer than the moment this run first saw that account. When any of
// that does not hold the event is dropped — failing to switch costs one
// exhausted account, while switching on a guess costs the whole rotation.

import fs from "node:fs";
import path from "node:path";
import { TranscriptTail } from "./watch.mjs";

export const DELAY_MIN_MS = 20_000;
export const DELAY_MAX_MS = 250_000;
export const FAILED_WINDOW_MS = 30 * 60_000;
export const COOLDOWN_MS = 60_000;
const TICK_MS = 10_000;
const SAMPLE_FRESH_MS = 45_000;

/** The next account after `fromEmail` that is 付费 Pro and not 已禁用. */
export function pickNextTarget(rows, fromEmail) {
  const wanted = String(fromEmail ?? "").trim().toLowerCase();
  const eligible = rows.filter((row) => row.pro === "paid" && row.disabled !== true
    && row.email.toLowerCase() !== wanted);
  if (!eligible.length) return null;
  const index = rows.findIndex((row) => row.email.toLowerCase() === wanted);
  if (index < 0) return eligible[0].email;
  for (let i = index + 1; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.pro === "paid" && row.disabled !== true && row.email.toLowerCase() !== wanted) {
      return row.email;
    }
  }
  return eligible[0].email;
}

function readState(file) {
  try {
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      enabled: document?.enabled !== false,
      pending: document?.pending ?? null,
      last: document?.last ?? null,
      failed: document?.failed && typeof document.failed === "object" ? document.failed : {},
      lastSwitchAt: Number(document?.lastSwitchAt) || 0,
    };
  } catch {
    return { enabled: true, pending: null, last: null, failed: {}, lastSwitchAt: 0 };
  }
}

function writeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(temporary, file);
  } catch {
    // A state file that cannot be written only costs remembering between runs.
  }
}

/**
 * A claim held in a file, so two plugin hosts (magpie restarts one while the
 * other is still alive) cannot both perform the same switch.
 */
function claimLock(file, ttlMs) {
  const stamp = { pid: process.pid, at: Date.now() };
  try {
    const current = JSON.parse(fs.readFileSync(file, "utf8"));
    if (current?.pid !== process.pid && Date.now() - Number(current?.at || 0) < ttlMs) return false;
  } catch {
    // no lock, or an unreadable one: ours to take
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(stamp), "utf8");
    return true;
  } catch {
    return false;
  }
}

function releaseLock(file) {
  try {
    const current = JSON.parse(fs.readFileSync(file, "utf8"));
    if (current?.pid === process.pid) fs.unlinkSync(file);
  } catch {
    // already gone
  }
}

export function createAutoSwitch({ stateFile, tailRoot, deps, random = Math.random, now = Date.now }) {
  const lockFile = `${stateFile}.lock`;
  const tail = new TranscriptTail(tailRoot);
  let state = readState(stateFile);
  let epochEmail = "";
  let epochStart = 0;
  let lastSampleAt = 0;
  let timer = null;
  let ticking = false;

  function save() {
    writeState(stateFile, state);
  }

  function note(entry) {
    state.last = { at: new Date(entry.at || now()).toISOString(), ...entry };
    save();
  }

  function snapshot() {
    return {
      enabled: state.enabled,
      pending: state.pending,
      last: state.last,
      failed: state.failed,
      watching: Boolean(epochEmail),
      account: epochEmail,
      accountSince: epochStart ? new Date(epochStart).toISOString() : null,
      delayMinMs: DELAY_MIN_MS,
      delayMaxMs: DELAY_MAX_MS,
      target: state.pending?.to ?? null,
    };
  }

  function setEnabled(enabled) {
    state.enabled = enabled === true;
    if (!state.enabled && state.pending) {
      note({ at: now(), from: state.pending.from, to: state.pending.to, result: "cancelled", message: "自动切换已关闭" });
      state.pending = null;
    }
    save();
    return snapshot();
  }

  async function sample() {
    let live = null;
    try {
      live = await deps.readLive();
    } catch {
      live = null;
    }
    const stamp = now();
    const email = String(live?.email ?? "").trim();
    if (!email) {
      // The app is gone or not answering: nothing can be attributed right now.
      epochEmail = "";
      epochStart = 0;
      return;
    }
    if (email.toLowerCase() !== epochEmail.toLowerCase()) {
      epochEmail = email;
      epochStart = stamp;
    }
    lastSampleAt = stamp;
  }

  async function schedule(from, event) {
    const stamp = now();
    const rows = await deps.candidates();
    const blocked = new Set(Object.entries(state.failed)
      .filter(([, at]) => stamp - Number(at) < FAILED_WINDOW_MS)
      .map(([email]) => email.toLowerCase()));
    const usable = rows.filter((row) => !blocked.has(row.email.toLowerCase()));
    const target = pickNextTarget(usable, from);
    state.failed[from.toLowerCase()] = stamp;
    if (!target) {
      note({ at: stamp, from, to: null, result: "no-target", message: "没有可用的付费 Pro 账号（未禁用、且不在冷却里）" });
      deps.log(`quota on ${from}, but no paid pro target to switch to`);
      return;
    }
    const delay = stamp + DELAY_MIN_MS + Math.floor(random() * (DELAY_MAX_MS - DELAY_MIN_MS));
    state.pending = { from, to: target, at: delay, seenAt: stamp, reason: "quota", text: event?.text ?? "" };
    save();
    deps.log(`quota on ${from}; switching to ${target} in ${Math.round((delay - stamp) / 1000)}s`);
  }

  async function handleEvents() {
    const events = tail.poll();
    for (const event of events) {
      const at = Number(event.at) || now();
      const live = epochEmail;
      const stamp = now();
      if (!live || epochStart === 0) {
        deps.log("quota text seen, but no running account is answering");
        continue;
      }
      if (at < epochStart) {
        deps.log(`quota text at ${new Date(at).toISOString()} is older than the running account (${new Date(epochStart).toISOString()}); ignored`);
        continue;
      }
      if (stamp - lastSampleAt > SAMPLE_FRESH_MS) {
        deps.log("quota text seen, but the running account could not be confirmed right now");
        continue;
      }
      if (state.pending) continue;
      if (stamp - state.lastSwitchAt < COOLDOWN_MS) continue;
      const known = state.failed[live.toLowerCase()];
      if (known && stamp - Number(known) < FAILED_WINDOW_MS) continue;
      await schedule(live, event);
    }
  }

  async function firePending() {
    const pending = state.pending;
    if (!pending) return;
    if (now() < Number(pending.at)) return;
    state.pending = null;
    save();

    if (!claimLock(lockFile, 120_000)) {
      note({ at: now(), from: pending.from, to: pending.to, result: "cancelled", message: "另一个插件实例正在处理" });
      deps.log("another instance holds the switch lock");
      return;
    }
    try {
      // The account has to still be the one that failed. If the app moved on
      // (a manual switch, a restart into another account) the reason is gone.
      let live = null;
      try {
        live = await deps.readLive();
      } catch {
        live = null;
      }
      const liveEmail = String(live?.email ?? "").trim();
      if (!liveEmail || liveEmail.toLowerCase() !== pending.from.toLowerCase()) {
        note({ at: now(), from: pending.from, to: pending.to, result: "cancelled", message: "账号已经变了，取消这次自动切换" });
        deps.log("cancelled: the running account changed before the switch");
        return;
      }

      const rows = await deps.candidates();
      const target = rows.find((row) => row.email.toLowerCase() === pending.to.toLowerCase());
      if (!target || target.pro !== "paid" || target.disabled === true) {
        note({ at: now(), from: pending.from, to: pending.to, result: "cancelled", message: "目标账号的标记变了，取消这次自动切换" });
        deps.log("cancelled: the target is no longer 付费 Pro / 未禁用");
        return;
      }

      const result = await deps.switchTo(pending.to);
      state.lastSwitchAt = now();
      note({
        at: now(),
        from: pending.from,
        to: pending.to,
        result: "switched",
        message: result?.verified === false ? "已切到新账号，但没能确认登录结果" : "已切到新账号",
      });
      deps.log(`switched ${pending.from} -> ${pending.to}`);
    } catch (error) {
      // One failure, one report: never walk on to another account on our own.
      note({ at: now(), from: pending.from, to: pending.to, result: "failed", message: String(error?.message || error).slice(0, 300) });
      deps.log(`switch failed: ${error?.message || error}`);
    } finally {
      releaseLock(lockFile);
    }
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      await sample();
      if (state.enabled) {
        await handleEvents();
        await firePending();
      }
    } catch (error) {
      deps.log(`tick: ${error?.message || error}`);
    } finally {
      ticking = false;
    }
  }

  async function start() {
    tail.start();
    timer = setInterval(() => {
      void tick();
    }, TICK_MS);
    timer.unref?.();
    // The first sample is taken before the interval waits its turn, so the
    // moment this run first saw the account is as early as it can be.
    await tick();
    return snapshot();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { start, stop, tick, snapshot, setEnabled };
}
