// Live check of the local service: starts it on a spare port, reads the page
// token, then exercises /api/accounts and /api/usage the way the UI does.
//
//   node test/smoke.mjs            # lists accounts, probes the current one
//   node test/smoke.mjs <email>    # probes that account instead
//
// The usage probe really talks to Antigravity's quota endpoint, so it takes
// 5-20 seconds and needs a signed-in account home.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// The service now watches the desktop app for a quota refusal and would switch
// an account when it sees one. This run must never do that, so it gets its own
// empty tags file (nothing is 付费 Pro there) and its own empty brain folder.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "agswitch-smoke-"));
process.env.XDG_CONFIG_HOME = path.join(sandbox, "config");
process.env.AGSWITCH_BRAIN_ROOT = path.join(sandbox, "brain");
fs.mkdirSync(process.env.AGSWITCH_BRAIN_ROOT, { recursive: true });
const { startServer } = await import("../server.mjs");

const PORT = Number(process.env.AGSWITCH_TEST_PORT) || 3499;

function fail(message) {
  console.error(`FAIL  ${message}`);
  process.exitCode = 1;
}

const info = await startServer({ port: PORT });
console.log(`service on http://127.0.0.1:${info.port}`);

const page = await fetch(`http://127.0.0.1:${info.port}/`).then((response) => response.text());
const token = /const TOKEN = "([0-9a-f]{48})"/.exec(page)?.[1];
if (!token) fail("page did not embed a token");
else console.log(`token ${token.slice(0, 8)}…`);

const headers = { "x-agswitch-token": token, "content-type": "application/json" };

const accounts = await fetch(`http://127.0.0.1:${info.port}/api/accounts`, { headers }).then((r) => r.json());
if (accounts.ok !== true) fail(`/api/accounts: ${JSON.stringify(accounts)}`);
console.log(`accounts: ${accounts.accounts.length}`);
if (accounts.current) {
  console.log(`current: ${accounts.current.email} (source ${accounts.current.source})`);
  if (!["live", "stored"].includes(accounts.current.source)) fail("current.source is not live/stored");
} else {
  console.log("current: none");
}

const target = process.argv[2] || accounts.current?.email || accounts.accounts[0]?.email;
if (!target) {
  fail("no account to probe");
} else {
  const started = Date.now();
  const response = await fetch(`http://127.0.0.1:${info.port}/api/usage`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: target }),
  });
  const body = await response.json();
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (!response.ok || body.ok !== true) {
    fail(`/api/usage ${target} after ${seconds}s: ${body.message || response.status}`);
  } else {
    console.log(`usage ${target} in ${seconds}s:`);
    for (const window of body.usage.windows) {
      const reset = window.resetsAt ? ` reset ${window.resetsAt}` : "";
      console.log(`  ${window.pool} · ${window.label}: used ${window.used}%${reset}`);
    }
    if (!body.usage.windows.length) fail("usage had no windows");
  }
}

// A second request for the same account must join the running probe instead of
// answering 429.
const first = fetch(`http://127.0.0.1:${info.port}/api/usage`, {
  method: "POST",
  headers,
  body: JSON.stringify({ email: target }),
});
const second = fetch(`http://127.0.0.1:${info.port}/api/usage`, {
  method: "POST",
  headers,
  body: JSON.stringify({ email: target }),
});
const [a, b] = await Promise.all([first, second]);
if (a.status === 429 || b.status === 429) fail("concurrent probes for one account were rejected");
else console.log(`concurrent probes: ${a.status} / ${b.status}`);

// Guard rails that must not need a switch to check.
const noToken = await fetch(`http://127.0.0.1:${info.port}/api/accounts`);
if (noToken.status !== 403) fail(`missing token answered ${noToken.status}, expected 403`);
else console.log("missing token: 403");

const unknown = await fetch(`http://127.0.0.1:${info.port}/api/switch`, {
  method: "POST",
  headers,
  body: JSON.stringify({ email: "definitely-not-an-account@example.invalid" }),
});
const unknownBody = await unknown.json();
if (unknown.status !== 400) fail(`unknown account answered ${unknown.status}, expected 400`);
else console.log(`unknown account: 400 (${unknownBody.message})`);

// fetch() drops a custom Host header, so the host check needs raw http.
const badHostStatus = await new Promise((resolve) => {
  const request = http.request(
    { host: "127.0.0.1", port: info.port, path: "/api/accounts", headers: { ...headers, host: "evil.example" } },
    (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    },
  );
  request.on("error", () => resolve(0));
  request.end();
});
if (badHostStatus !== 403) fail(`foreign host answered ${badHostStatus}, expected 403`);
else console.log("foreign host: 403");

// A switch to the account the app already shows must be a no-op, not a restart.
if (accounts.current && accounts.current.source === "live") {
  const already = await fetch(`http://127.0.0.1:${info.port}/api/switch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: accounts.current.email }),
  }).then((r) => r.json());
  if (already.ok !== true || already.already !== true) {
    fail(`switch to the live account should be a no-op: ${JSON.stringify(already)}`);
  } else {
    console.log(`switch to the live account: already (${already.email})`);
  }
} else {
  console.log("switch-to-live check skipped: no live session (Antigravity not running)");
}

// Which browser opens https, and that asking for the one already used is quiet.
const browsers = await fetch(`http://127.0.0.1:${info.port}/api/browsers`, { headers }).then((r) => r.json());
if (browsers.ok !== true) {
  fail(`/api/browsers: ${JSON.stringify(browsers)}`);
} else {
  const listed = browsers.browsers.map((b) => b.name + (b.isCurrent ? "*" : "")).join(", ");
  console.log(`browsers: ${listed} (https: ${browsers.current.name})`);
  console.log(`browser families: ${browsers.browsers.map((b) => `${b.family || "?"}=${b.name}`).join(", ")}`);
  if (!browsers.browsers.some((b) => b.isCurrent)) fail("no browser marks itself as the https handler");
  const known = new Set(["firefox", "edge", "chrome", "brave", ""]);
  for (const browser of browsers.browsers) {
    if (!known.has(String(browser.family ?? ""))) fail(`unknown browser family for ${browser.name}: ${browser.family}`);
  }
  if (!known.has(String(browsers.current.family ?? ""))) fail(`current browser has no family: ${browsers.current.family}`);
  const noop = await fetch(`http://127.0.0.1:${info.port}/api/browsers`, {
    method: "POST",
    headers,
    body: JSON.stringify({ progId: browsers.current.progId }),
  }).then((r) => r.json());
  if (noop.ok !== true || noop.already !== true) fail(`browser no-op switch: ${JSON.stringify(noop)}`);
  else console.log("browser switch to the current one: already (nothing opened)");
}

// The quota watcher: it must be running, see the live account, and have
// scheduled nothing — this run has no 付费 Pro tags, so it never could.
const auto = await fetch(`http://127.0.0.1:${info.port}/api/auto`, { headers }).then((r) => r.json());
if (auto.ok !== true) {
  fail(`/api/auto: ${JSON.stringify(auto)}`);
} else {
  console.log(`auto switch: ${auto.enabled ? "on" : "off"}, watching ${auto.account || "(no account)"}`);
  if (auto.pending) fail(`a switch was scheduled during the smoke test: ${JSON.stringify(auto.pending)}`);
}

// 来自哪个浏览器: a browser tag round-trips per account (this run's tags file is
// its own, so nothing of the user's is touched).
const sample = accounts.accounts[0];
if (sample) {
  const tagged = await fetch(`http://127.0.0.1:${info.port}/api/tags`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: sample.email, tag: "browser", value: "firefox" }),
  }).then((r) => r.json());
  if (tagged.ok !== true || tagged.tags?.browser !== "firefox") {
    fail(`browser tag: ${JSON.stringify(tagged)}`);
  } else {
    console.log(`browser tag: ${sample.email} -> ${tagged.tags.browser}`);
    const listed = await fetch(`http://127.0.0.1:${info.port}/api/accounts`, { headers }).then((r) => r.json());
    const row = listed.accounts.find((a) => a.email === sample.email);
    if (row?.tags?.browser !== "firefox") fail(`browser tag did not come back on the list: ${JSON.stringify(row?.tags)}`);
    const cleared = await fetch(`http://127.0.0.1:${info.port}/api/tags`, {
      method: "POST",
      headers,
      body: JSON.stringify({ email: sample.email, tag: "browser", value: "" }),
    }).then((r) => r.json());
    if (cleared.ok !== true || cleared.tags?.browser !== "") fail(`browser tag clear: ${JSON.stringify(cleared)}`);
    const refused = await fetch(`http://127.0.0.1:${info.port}/api/tags`, {
      method: "POST",
      headers,
      body: JSON.stringify({ email: sample.email, tag: "browser", value: "netscape" }),
    });
    if (refused.status !== 400) fail(`unknown browser tag answered ${refused.status}, expected 400`);
    else console.log("browser tag: set / listed / cleared, unknown refused");
  }
}

info.server.close();
fs.rmSync(sandbox, { recursive: true, force: true });
console.log(process.exitCode ? "smoke test failed" : "smoke test passed");
