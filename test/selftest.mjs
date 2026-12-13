// Pure-function checks for the usage reader. Run with `node test/selftest.mjs`.
//
// The fixtures are real `agy` output captured on a Windows box, including the
// shapes that used to be misread: a `window` field instead of a name, a bucket
// that is disabled, a 1970 reset time, a banner line before the JSON, and the
// refusals Google answers with (an ineligible account, one it wants verified).

import { parseUsageReport } from "../server/usage.mjs";
import { pickJson } from "../server/usage.mjs";
import { agyHasUsageSubcommand, classifyAgyFailure, resetTime, verifyLinkIn } from "../server/usage.mjs";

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

// What agy 1.5.22 printed on this machine for an account Google refuses.
const ineligible = `Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.

Alternatively, try signing in with another personal Google account.

Please verify your account in your browser to continue:
https://accounts.google.com/v3/signin/continue?plt=MMvprvuD5UqpgDN2soRClEd0YI8VCtJngSVdKeFre93a8OwSfMAs7Wxh733_PE_X-K3hXob-QgYxwigoZ2eSoPhm0o4zdAZTIOf0g9oCAMxHTT4amBtR3nM41uNMz2nX1NLlrhyAUrX&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn`;

group("native agy usage --json", () => {
  const usage = parseUsageReport(JSON.parse(usageJson));
  equal(usage.windows.length, 4, "four slots");
  const geminiWeekly = usage.windows.find((w) => w.pool === "Gemini" && w.label === "7d");
  equal(geminiWeekly.used, 81.7, "Gemini 7d used");
  equal(geminiWeekly.resetsAt, "2026-12-14T16:01:24.000Z", "reset kept");
  const geminiFive = usage.windows.find((w) => w.pool === "Gemini" && w.label === "5h");
  equal(geminiFive.used, 100, "Gemini 5h used");
  // "Claude and GPT models" is named the way magpie's own cards name it.
  const thirdParty = usage.windows.find((w) => w.pool === "Claude & GPT" && w.label === "5h");
  equal(thirdParty.used, 0, "Claude & GPT 5h used");
  equal(thirdParty.resetsAt, null, "1970 reset dropped");
  equal(usage.primary.label, "5h", "primary is a 5h slot");
  equal(usage.primary.used, 100, "primary is the busiest 5h slot");
  ok(typeof usage.fetchedAt === "string", "fetchedAt present");
  equal(usage.windows[0].label, "5h", "5h sorts before 7d inside a pool");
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

group("a report with text and no groups", () => {
  const usage = parseUsageReport({
    status: "SUCCESS",
    command: { name: "usage", data: {} },
    response: "Gemini Models\tWeekly Limit Remaining\t39%\t2026-12-15T19:21:24Z\nGemini Models\tFive Hour Limit Remaining\t100%\t2026-12-13T19:06:34Z\n",
  });
  equal(usage.windows.length, 2, "two slots from the text");
  equal(usage.windows.find((w) => w.label === "7d").used, 61, "weekly used from the text");
});

group("which command this agy has", () => {
  equal(agyHasUsageSubcommand("1.5.22"), true, "1.5.22 has usage");
  equal(agyHasUsageSubcommand("1.5.23"), true, "1.5.23 has usage");
  equal(agyHasUsageSubcommand("1.6.0"), true, "1.6.0 has usage");
  equal(agyHasUsageSubcommand("1.5.21"), false, "1.5.21 has no usage");
  equal(agyHasUsageSubcommand("1.4.9"), false, "1.4.9 has no usage");
  equal(agyHasUsageSubcommand(""), null, "an unknown version is not guessed");
});

group("reset times", () => {
  equal(resetTime("2026-12-14T16:01:24Z"), "2026-12-14T16:01:24.000Z", "ISO stamp");
  equal(resetTime(1765728084), "2025-12-14T16:01:24.000Z", "seconds");
  equal(resetTime(1765728084000), "2025-12-14T16:01:24.000Z", "milliseconds");
  equal(resetTime("1970-01-01T00:00:00Z"), null, "1970 is no reset");
  equal(resetTime(""), null, "empty");
  equal(resetTime(null), null, "null");
});

group("refusals are final and say what to do", () => {
  const refusal = classifyAgyFailure(ineligible);
  equal(refusal.kind, "verify", "a verification refusal is named");
  equal(refusal.retryable, false, "and is not retried");
  ok(/验证/.test(refusal.message), `message says what to do: ${refusal.message}`);
  ok(refusal.link ? refusal.link.startsWith("https://accounts.google.com/") : false, "the verification link is kept");
  equal(verifyLinkIn("nothing to see here"), "", "no link invented");

  const license = classifyAgyFailure("Error: Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product. (#3501).");
  equal(license.kind, "license", "the licence refusal is named");
  ok(/Google/.test(license.message), "and blames Google, not the plugin");

  const disabled = classifyAgyFailure("PERMISSION_DENIED (code 403): This service has been disabled in this account for violation of Terms of Service. Please submit an appeal");
  equal(disabled.kind, "disabled", "a disabled account is named");

  const ineligibleOnly = classifyAgyFailure("Error: Eligibility check failed: Your current account is not eligible for Antigravity. To use Antigravity you must be 18 years old or older.");
  equal(ineligibleOnly.kind, "ineligible", "eligibility is named on its own");
  equal(ineligibleOnly.retryable, false, "eligibility is not retried");

  const auth = classifyAgyFailure("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.");
  equal(auth.kind, "auth", "a signed-out account is named");
  equal(auth.retryable, false, "and is not retried");

  const network = classifyAgyFailure("Error: Eligibility check failed: EOF");
  equal(network.kind, "network", "a network failure is not called eligibility");
  equal(network.retryable, true, "a network failure is worth a second try");

  const empty = classifyAgyFailure("   ");
  equal(empty.kind, "empty", "no output at all");
  equal(empty.retryable, true, "and is worth a second try");
});

group("errors thrown by the parser", () => {
  let message = "";
  let retryable = null;
  try {
    parseUsageReport({ status: "ERROR", response: "Please sign in to continue" });
  } catch (error) {
    message = error.message;
    retryable = error.retryable;
  }
  ok(/重新登录/.test(message), `sign-in message: ${message}`);
  equal(retryable, false, "sign-in errors are not retried");

  let emptyGroups = null;
  try {
    parseUsageReport({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } });
  } catch (error) {
    emptyGroups = error;
  }
  ok(emptyGroups && emptyGroups.retryable === true, "empty groups is retried");
  ok(emptyGroups && /配额/.test(emptyGroups.message), `empty groups message: ${emptyGroups?.message}`);
});

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
