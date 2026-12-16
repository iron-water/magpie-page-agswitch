// Checks for the quota watcher: which texts count as a refusal, which account
// it may act on, and that a confirmed refusal only ever schedules one switch.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAutoSwitch, pickNextTarget } from "../server/auto.mjs";
import { isQuotaError, readQuotaEvent } from "../server/watch.mjs";

let failures = 0;
let checks = 0;

function ok(condition, what) {
  checks += 1;
  if (condition) return;
  failures += 1;
  console.error(`  FAIL  ${what}`);
}

function equal(actual, expected, what) {
  checks += 1;
  if (Object.is(actual, expected)) return;
  failures += 1;
  console.error(`  FAIL  ${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function group(name, body) {
  console.log(`- ${name}`);
  return Promise.resolve()
    .then(body)
    .catch((error) => {
      failures += 1;
      console.error(`  FAIL  threw: ${error?.stack || error}`);
    });
}

// The exact wording the desktop app wrote down when a subagent hit the quota.
const REFUSAL = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n[Message] timestamp=2026-12-16T10:07:51Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent X (research) with id \"f\" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n</SYSTEM_MESSAGE>";

// Everything that is an error but not a quota refusal: switching on one of
// these is exactly what this feature must never do.
const NOT_REFUSALS = [
  "API error (attempt 1): transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-xhigh on the server: UNAVAILABLE (code 503)",
  "API error (attempt 1): stream reading error: unexpected EOF",
  "API error (attempt 6): failed to get load code assist response: net/http: TLS handshake timeout",
  "An existing connection was forcibly closed by the remote host",
  "API error (attempt 2): request failed: Post \"https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse\": EOF",
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agswitch-auto-"));

function transcript(root, conversation, lines) {
  const dir = path.join(root, conversation, ".system_generated", "logs");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  return file;
}

function append(file, lines) {
  fs.appendFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
}

const OLD = [{ step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-16T10:07:51Z", content: REFUSAL }];

await group("what counts as a quota refusal", () => {
  ok(isQuotaError(REFUSAL), "RESOURCE_EXHAUSTED (code 429) counts");
  ok(isQuotaError("API error: RESOURCE_EXHAUSTED"), "bare RESOURCE_EXHAUSTED counts");
  ok(isQuotaError("HTTP 429 Too Many Requests"), "429 Too Many Requests counts");
  ok(isQuotaError("You have exceeded your quota"), "exceeded quota counts");
  for (const said of NOT_REFUSALS) {
    equal(isQuotaError(said), false, `not a refusal: ${said.slice(0, 48)}`);
  }
  equal(isQuotaError(""), false, "empty text");
  equal(isQuotaError(undefined), false, "missing text");
});

await group("reading a transcript record", () => {
  const event = readQuotaEvent(OLD[0]);
  ok(event, "the refusal record is read");
  equal(event.at, Date.parse("2026-12-16T10:07:51Z"), "created_at parsed as UTC");
  equal(readQuotaEvent({ type: "USER_MESSAGE", content: REFUSAL }), null, "only system/error records count");
  equal(readQuotaEvent({ type: "ERROR_MESSAGE", error: NOT_REFUSALS[0] }), null, "503 is not a refusal");
  ok(readQuotaEvent({ type: "ERROR_MESSAGE", error: "API error: RESOURCE_EXHAUSTED (code 429)" }), "ERROR_MESSAGE refusals count too");
});

await group("which account comes next", () => {
  const rows = [
    { email: "a@x", pro: "paid", disabled: false },
    { email: "b@x", pro: "free", disabled: false },
    { email: "c@x", pro: "paid", disabled: true },
    { email: "d@x", pro: "paid", disabled: false },
    { email: "e@x", pro: "paid", disabled: false },
  ];
  equal(pickNextTarget(rows, "a@x"), "d@x", "skips free and disabled");
  equal(pickNextTarget(rows, "d@x"), "e@x", "next one along");
  equal(pickNextTarget(rows, "e@x"), "a@x", "wraps around");
  equal(pickNextTarget(rows, "b@x"), "d@x", "starts from the next paid one");
  equal(pickNextTarget([{ email: "a@x", pro: "free", disabled: false }], "a@x"), null, "nothing to switch to");
  equal(pickNextTarget([{ email: "a@x", pro: "paid", disabled: false }], "a@x"), null, "never itself");
});

await group("a confirmed refusal schedules exactly one switch", async () => {
  const brain = path.join(tmp, "brain");
  const file = transcript(brain, "conv-1", OLD); // already there before the watch starts
  const stateFile = path.join(tmp, "auto.json");
  let clock = Date.parse("2026-12-17T05:00:00Z");
  const switched = [];
  const rows = [
    { email: "live@x", pro: "paid", disabled: false },
    { email: "next@x", pro: "paid", disabled: false },
    { email: "free@x", pro: "free", disabled: false },
  ];
  const auto = createAutoSwitch({
    stateFile,
    tailRoot: brain,
    now: () => clock,
    random: () => 0,
    deps: {
      readLive: async () => ({ email: "live@x" }),
      candidates: async () => rows,
      switchTo: async (email) => { switched.push(email); return { ok: true, verified: true }; },
      log: () => {},
    },
  });
  await auto.start();
  auto.stop();
  await auto.tick();

  equal(switched.length, 0, "nothing switches before a refusal");
  equal(auto.snapshot().pending, null, "no pending switch yet");

  // The refusal is written down a second after the watch first saw the account.
  clock += 1000;
  append(file, [{ step_index: 2, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(clock).toISOString(), content: REFUSAL }]);
  await auto.tick();

  const pending = auto.snapshot().pending;
  ok(pending, "a switch is pending");
  equal(pending.from, "live@x", "the account that failed");
  equal(pending.to, "next@x", "the next 付费 Pro account");
  const wait = pending.at - clock;
  ok(wait >= 20_000 && wait <= 250_000, `the wait is inside five minutes (${wait} ms)`);

  // Two more refusals must not stack up a second switch.
  append(file, [{ step_index: 3, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(clock + 500).toISOString(), content: REFUSAL }]);
  await auto.tick();
  equal(auto.snapshot().pending.to, "next@x", "still the same single pending switch");
  equal(switched.length, 0, "not switched before the wait is up");

  // Before the moment: still waiting.
  clock = pending.at - 1000;
  await auto.tick();
  equal(switched.length, 0, "still waiting a second early");

  clock = pending.at + 1;
  await auto.tick();
  equal(switched.length, 1, "switched once the wait was up");
  equal(switched[0], "next@x", "to the chosen account");
  equal(auto.snapshot().last.result, "switched", "recorded as switched");
  equal(auto.snapshot().failed["live@x"] !== undefined, true, "the exhausted account is remembered");
});

await group("refusals that cannot be tied to the running account are ignored", async () => {
  const brain = path.join(tmp, "brain2");
  const file = transcript(brain, "conv-2", OLD);
  const stateFile = path.join(tmp, "auto2.json");
  let clock = Date.parse("2026-12-17T06:00:00Z");
  const switched = [];
  let live = { email: "live@x" };
  const auto = createAutoSwitch({
    stateFile,
    tailRoot: brain,
    now: () => clock,
    random: () => 0,
    deps: {
      readLive: async () => live,
      candidates: async () => [{ email: "live@x", pro: "paid", disabled: false }, { email: "next@x", pro: "paid", disabled: false }],
      switchTo: async (email) => { switched.push(email); return { ok: true }; },
      log: () => {},
    },
  });

  // Older than the moment this run first saw the account.
  await auto.start();
  auto.stop();
  await auto.tick();
  append(file, [{ step_index: 5, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(clock - 60_000).toISOString(), content: REFUSAL }]);
  await auto.tick();
  equal(auto.snapshot().pending, null, "a refusal older than the account is ignored");

  // The app stopped answering: nothing can be attributed while it is gone.
  append(file, [{ step_index: 6, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(clock + 1000).toISOString(), content: REFUSAL }]);
  live = null;
  await auto.tick();
  equal(auto.snapshot().pending, null, "no account answering, nothing scheduled");

  // A fresh refusal while it does answer, but the answer changed: the epoch
  // restarts, so the refusal is again older than the account we can vouch for.
  live = { email: "other@x" };
  await auto.tick();
  equal(auto.snapshot().pending, null, "still nothing after the account changed");
  equal(switched.length, 0, "never switched on a guess");
});

await group("no paid pro account: it reports and stops", async () => {
  const brain = path.join(tmp, "brain3");
  const file = transcript(brain, "conv-3", OLD);
  const stateFile = path.join(tmp, "auto3.json");
  let clock = Date.parse("2026-12-17T07:00:00Z");
  const switched = [];
  const auto = createAutoSwitch({
    stateFile,
    tailRoot: brain,
    now: () => clock,
    random: () => 0,
    deps: {
      readLive: async () => ({ email: "live@x" }),
      candidates: async () => [{ email: "live@x", pro: "paid", disabled: false }, { email: "other@x", pro: "paid", disabled: true }],
      switchTo: async (email) => { switched.push(email); return { ok: true }; },
      log: () => {},
    },
  });
  await auto.start();
  auto.stop();
  await auto.tick();
  clock += 1000;
  append(file, [{ step_index: 9, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(clock).toISOString(), content: REFUSAL }]);
  await auto.tick();
  equal(auto.snapshot().pending, null, "nothing scheduled");
  equal(auto.snapshot().last.result, "no-target", "reported as no target");
  equal(switched.length, 0, "no switch attempted");
});

await group("a failed switch is reported once, not retried on another account", async () => {
  const brain = path.join(tmp, "brain4");
  const file = transcript(brain, "conv-4", OLD);
  const stateFile = path.join(tmp, "auto4.json");
  let clock = Date.parse("2026-12-17T08:00:00Z");
  const attempts = [];
  const auto = createAutoSwitch({
    stateFile,
    tailRoot: brain,
    now: () => clock,
    random: () => 0,
    deps: {
      readLive: async () => ({ email: "live@x" }),
      candidates: async () => [
        { email: "live@x", pro: "paid", disabled: false },
        { email: "next@x", pro: "paid", disabled: false },
        { email: "third@x", pro: "paid", disabled: false },
      ],
      switchTo: async (email) => { attempts.push(email); throw new Error("Antigravity 没有退出"); },
      log: () => {},
    },
  });
  await auto.start();
  auto.stop();
  await auto.tick();
  clock += 1000;
  append(file, [{ step_index: 4, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(clock).toISOString(), content: REFUSAL }]);
  await auto.tick();
  const pending = auto.snapshot().pending;
  ok(pending, "scheduled");
  clock = pending.at + 1;
  await auto.tick();
  equal(attempts.length, 1, "one attempt only");
  equal(attempts[0], "next@x", "the chosen target");
  equal(auto.snapshot().last.result, "failed", "recorded as failed");
  ok(/没有退出/.test(auto.snapshot().last.message), "the reason is kept");

  // Long after, the same exhausted account must not start a second rotation.
  clock += 60_000;
  await auto.tick();
  equal(attempts.length, 1, "no second attempt inside the hold-off");
});

await group("the switch is cancelled if the account moved on during the wait", async () => {
  const brain = path.join(tmp, "brain5");
  const file = transcript(brain, "conv-5", OLD);
  const stateFile = path.join(tmp, "auto5.json");
  let clock = Date.parse("2026-12-17T09:00:00Z");
  const attempts = [];
  let liveEmail = "live@x";
  const auto = createAutoSwitch({
    stateFile,
    tailRoot: brain,
    now: () => clock,
    random: () => 0,
    deps: {
      readLive: async () => ({ email: liveEmail }),
      candidates: async () => [
        { email: "live@x", pro: "paid", disabled: false },
        { email: "next@x", pro: "paid", disabled: false },
      ],
      switchTo: async (email) => { attempts.push(email); return { ok: true }; },
      log: () => {},
    },
  });
  await auto.start();
  auto.stop();
  await auto.tick();
  clock += 1000;
  append(file, [{ step_index: 4, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(clock).toISOString(), content: REFUSAL }]);
  await auto.tick();
  const pending = auto.snapshot().pending;
  ok(pending, "scheduled");
  liveEmail = "manual@x"; // the user switched by hand meanwhile
  clock = pending.at + 1;
  await auto.tick();
  equal(attempts.length, 0, "the automatic switch did not run");
  equal(auto.snapshot().last.result, "cancelled", "recorded as cancelled");
});

fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
