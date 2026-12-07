import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// No project .env, Motion variable, credentials or network are used here.
// Only a generic non-secret probe is written to an isolated test fixture.
test("native optional env-file loading works and inherited variables take precedence", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "motion-env-probe-"));
  try {
    await writeFile(join(cwd, "probe.env"), "PREFLIGHT_ENV_FILE_PROBE=from-file\n", { mode: 0o600 });
    for (const { file, env, expected } of [
      { file: "probe.env", env: {}, expected: "from-file" },
      { file: "probe.env", env: { PREFLIGHT_ENV_FILE_PROBE: "from-parent" }, expected: "from-parent" },
      { file: "probe.env", env: { PREFLIGHT_ENV_FILE_PROBE: "" }, expected: "" },
      { file: "absent-probe.env", env: {}, expected: undefined },
    ]) {
      const script = `process.exit(process.env.PREFLIGHT_ENV_FILE_PROBE === ${expected === undefined ? "undefined" : JSON.stringify(expected)} ? 0 : 1)`;
      const child = spawnSync(process.execPath, [`--env-file-if-exists=${file}`, "--input-type=module", "-e", script], {
        cwd, env, encoding: "utf8", timeout: 10_000,
      });
      assert.equal(child.error, undefined);
      assert.equal(child.status, 0);
      assert.doesNotMatch(child.stdout + child.stderr, /from-file|from-parent/);
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("only opt-in local commands load .env; unit tests, default start and checks do not", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts.smoke, "node --env-file-if-exists=.env src/cli.ts");
  assert.equal(pkg.scripts["start:local"], "node --env-file-if-exists=.env dist/server.js");
  assert.doesNotMatch(pkg.scripts.test + pkg.scripts.check + pkg.scripts.start, /env-file/);
});
