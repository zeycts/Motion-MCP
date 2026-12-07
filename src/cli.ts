import { runCli } from "./preflight.ts";

process.exitCode = await runCli({
  env: process.env,
  fetch: globalThis.fetch,
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
});
