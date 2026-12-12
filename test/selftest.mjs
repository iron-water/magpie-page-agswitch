// Pure-function checks for the usage reader. Run with `node test/selftest.mjs`.
// The fixtures are real `agy` output captured on a Windows box, including the
// shapes that used to be misread: a `window` field instead of a name, a bucket
// that is disabled, a 1970 reset time and a banner line before the JSON.

import { parseUsageReport, pickJson } from "../server.mjs";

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
  try {
    body();
  } catch (error) {
    failures += 1;
    console.error(`  FAIL  threw: ${error?.message || error}`);
  }
}

const usageJson = `{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\\tWeekly Limit Remaining\\t18%\\t2026-12-14T16:01:24Z\\n","duration_seconds":0,"num_turns":0,"command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.18261761963367462,"reset_time":"2026-12-14T16:01:24Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0,"reset_time":"2026-12-12T20:44:57Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"},{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}`;

const printJson = `{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\\tWeekly Limit Remaining\\t26%\\n","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","remaining_fraction":0.25904226303100586,"reset_time":"2026-12-13T19:40:06Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","remaining_fraction":1,"reset_time":"2026-12-13T01:14:43Z"}]}]}}}`;

group("native agy usage --json", () => {
  const usage = parseUsageReport(JSON.parse(usageJson));
  equal(usage.windows.length, 4, "four slots");
  const geminiWeekly = usage.windows.find((w) => w.pool === "Gemini" && w.label === "7d");
  equal(geminiWeekly.used, 81.7, "Gemini 7d used");
  equal(geminiWeekly.resetsAt, "2026-12-14T16:01:24.000Z", "reset kept");
  const geminiFive = usage.windows.find((w) => w.pool === "Gemini" && w.label === "5h");
  equal(geminiFive.used, 100, "Gemini 5h used");
  const thirdParty = usage.windows.find((w) => w.pool === "Claude and GPT" && w.label === "5h");
  equal(thirdParty.used, 0, "Claude 5h used");
  equal(thirdParty.resetsAt, null, "1970 reset dropped");
  equal(usage.primary.label, "5h", "primary is a 5h slot");
  equal(usage.primary.used, 100, "primary is the busiest 5h slot");
  ok(typeof usage.fetchedAt === "string", "fetchedAt present");
});

group("print-mode fallback (name without window field)", () => {
  const usage = parseUsageReport(JSON.parse(printJson));
  equal(usage.windows.length, 2, "two slots");
  equal(usage.windows.find((w) => w.label === "7d").used, 74.1, "weekly used");
  equal(usage.primary.label, "5h", "primary prefers 5h");
  equal(usage.primary.used, 0, "primary value");
});

group("banner lines before the payload", () => {
  const noisy = `Update available: 1.5.23 -> run agy update\nMCP server "poker" failed to start\n${usageJson}\n`;
  const parsed = pickJson(noisy);
  ok(parsed && parsed.status === "SUCCESS", "json found after noise");
  equal(parseUsageReport(parsed).windows.length, 4, "still four slots");
});

group("pretty-printed payload", () => {
  const parsed = pickJson(JSON.stringify(JSON.parse(usageJson), null, 2));
  ok(parsed && parsed.status === "SUCCESS", "multi-line json found");
});

group("empty output", () => {
  equal(pickJson(""), null, "empty string");
  equal(pickJson("   \n  "), null, "blank lines");
  equal(pickJson("no json here"), null, "plain text");
});

group("disabled and duplicate buckets", () => {
  const report = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "a", name: "Weekly Limit Remaining", remaining_fraction: 0.5, reset_time: "2026-12-14T16:01:24Z" },
              { id: "b", name: "Weekly Limit Remaining", remaining_fraction: 0.25 },
              { id: "c", name: "Disabled", disabled: true, remaining_fraction: 0 },
              { id: "d", name: "Broken", remaining_fraction: 42 },
            ],
          },
        ],
      },
    },
  };
  const usage = parseUsageReport(report);
  equal(usage.windows.length, 1, "one slot after dedupe and skips");
  equal(usage.windows[0].used, 75, "keeps the tighter duplicate");
});

group("errors", () => {
  const unauthenticated = { status: "ERROR", response: "Please sign in to continue" };
  let message = "";
  try {
    parseUsageReport(unauthenticated);
  } catch (error) {
    message = error.message;
    equal(error.retryable, false, "sign-in errors are not retried");
  }
  ok(/重新登录/.test(message), `sign-in message: ${message}`);

  let retryable = null;
  try {
    parseUsageReport({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } });
  } catch (error) {
    retryable = error;
  }
  ok(retryable && retryable.retryable === true, "empty groups is retried");
  ok(retryable && /quota/.test(retryable.message), `empty groups message: ${retryable?.message}`);
});

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
