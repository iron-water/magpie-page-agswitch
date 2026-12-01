// Antigravity account switch page for magpie.
//
// The page magpie hosts is only a launcher (sandboxed, no network). It
// navigates to this plugin's local service, which lists the accounts stored by
// magpie's agy-cli plugin and runs the switch helper.

import { startServer } from "./server.mjs";

let started = null;

function start(options) {
  if (!started) {
    const port = Number(options?.port);
    started = startServer({ port: Number.isFinite(port) && port > 0 ? port : 3491 })
      .then((info) => {
        console.log(`[agswitch] listening on http://127.0.0.1:${info.port}`);
        return info;
      })
      .catch((error) => {
        console.error("[agswitch] could not start:", error?.message || error);
        return null;
      });
  }
  return started;
}

export default {
  id: "page-agswitch",
  server: async (_input, options) => {
    await start(options);
    return {};
  },
};
