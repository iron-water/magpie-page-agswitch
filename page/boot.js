// Launcher: magpie's page frame has no network. The only way out is to
// navigate this frame to the plugin's local service. The service port is the
// plugin option magpie passes; magpie web also gives a service URL to use
// instead of 127.0.0.1.
(async () => {
  const DEFAULT_PORT = 3491;
  let port = DEFAULT_PORT;
  let service = "";
  let theme = "";

  try {
    const ready = await window.magpie?.ready;
    if (typeof ready?.dark === "boolean") theme = ready.dark ? "dark" : "light";
  } catch { }
  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch { }
  try {
    const options = await window.magpie?.options?.get?.();
    if (Number.isFinite(Number(options?.port)) && Number(options.port) > 0) port = Number(options.port);
  } catch { }

  const query = new URLSearchParams();
  if (theme) query.set("theme", theme);
  const suffix = query.toString();

  function armTimeout() {
    setTimeout(() => {
      const said = document.getElementById("said");
      if (!said) return;
      said.textContent = `本地切换服务没有在运行（127.0.0.1:${port}）`;
      if (document.getElementById("boot-retry")) return;
      const button = document.createElement("button");
      button.id = "boot-retry";
      button.type = "button";
      button.textContent = "重试";
      button.addEventListener("click", () => location.reload());
      said.appendChild(button);
    }, 5000);
  }

  armTimeout();
  const target = service || `http://127.0.0.1:${port}/`;
  location.replace(target + (suffix ? (target.includes("?") ? "&" : "?") + suffix : ""));
})();
