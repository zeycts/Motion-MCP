import { loadServerConfig } from "./motion-client.ts";
import { createLocalServer } from "./http-server.ts";

// Only the executable reads environment values. Importable modules/tests do not.
try {
  const config = loadServerConfig(process.env);
  const local = createLocalServer(config);
  local.server.on("error", () => { console.error("Motion MCP could not listen on localhost (details suppressed)."); process.exitCode = 1; });
  local.server.listen(3000, "127.0.0.1", () => console.log("Motion MCP listening at http://127.0.0.1:3000/mcp (local only)."));
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    await local.close();
  };
  process.on("SIGINT", () => { void stop(); });
  process.on("SIGTERM", () => { void stop(); });
} catch {
  console.error("Motion MCP configuration invalid. Set MOTION_API_KEY, MOTION_WORKSPACE_ID and distinct MOTION_MCP_AUTH_TOKEN locally; values are never printed.");
  process.exitCode = 1;
}
