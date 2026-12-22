import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEFAULT_SPANNERCG_SPEC,
  findSpannerCgRoot,
  formatConnectionSummary,
  formatFooterStatus,
  hasSharedInstance,
  isPluginDisabled,
  readSpannerCgGlobalConfig,
  resolveCodeGraphDirName,
  resolveMcpExposure,
  resolvePluginMode,
  resolveRequestTimeoutMs,
  resolveSpannerCgCommand,
  spannerCgGlobalConfigPath,
} from "../src/config.ts";
import { buildSpannerCgGuidance, toolNameForMode } from "../src/guidance.ts";
import { selectBridgeTools } from "../src/tools.ts";

test("isPluginDisabled honors falsy toggles", () => {
  assert.equal(isPluginDisabled({}), false);
  assert.equal(isPluginDisabled({ PI_SPANNERCG: "on" }), false);
  for (const val of ["off", "OFF", "0", "false", "none"]) {
    assert.equal(isPluginDisabled({ PI_SPANNERCG: val }), true);
  }
});

test("resolvePluginMode picks native when available and bridge on upstream or override", () => {
  assert.equal(resolvePluginMode(true, {}), "native");
  assert.equal(resolvePluginMode(false, {}), "bridge");
  assert.equal(resolvePluginMode(true, { PI_SPANNERCG_MODE: "bridge" }), "bridge");
  assert.equal(resolvePluginMode(false, { PI_SPANNERCG_MODE: "native" }), "bridge");
});

test("resolveMcpExposure and resolveRequestTimeoutMs validate env overrides", () => {
  assert.equal(resolveMcpExposure({}), "direct");
  assert.equal(resolveMcpExposure({ PI_SPANNERCG_EXPOSURE: "deferred" }), "deferred");
  assert.equal(resolveMcpExposure({ PI_SPANNERCG_EXPOSURE: "codemode" }), "codemode");
  assert.equal(resolveMcpExposure({ PI_SPANNERCG_EXPOSURE: "bogus" }), "direct");

  assert.equal(resolveRequestTimeoutMs({}), 120_000);
  assert.equal(resolveRequestTimeoutMs({ PI_SPANNERCG_TIMEOUT_MS: "45000" }), 45_000);
  assert.equal(resolveRequestTimeoutMs({ PI_SPANNERCG_TIMEOUT_MS: "200" }), 120_000);
});

test("resolveSpannerCgCommand prefers env bin, then PATH bin, then npx fallback", async () => {
  const work = await mkdtemp(join(tmpdir(), "pi-spannercg-cmd-"));
  try {
    const fakeBin = join(work, "spannercg");
    await writeFile(fakeBin, "#!/bin/sh\necho ok\n");
    await chmod(fakeBin, 0o755);

    const fromEnv = resolveSpannerCgCommand({ PI_SPANNERCG_BIN: "/custom/spannercg", PATH: work }, "linux");
    assert.deepEqual(fromEnv, { command: "/custom/spannercg", args: ["serve", "--mcp"], source: "env" });

    const fromPath = resolveSpannerCgCommand({ PATH: work }, "linux");
    assert.deepEqual(fromPath, { command: fakeBin, args: ["serve", "--mcp"], source: "path" });

    const fromNpx = resolveSpannerCgCommand({ PATH: "" }, "linux");
    assert.deepEqual(fromNpx, {
      command: "npx",
      args: ["-y", DEFAULT_SPANNERCG_SPEC, "serve", "--mcp"],
      source: "npx",
    });

    const fromCustomSpec = resolveSpannerCgCommand(
      { PATH: "", PI_SPANNERCG_SPEC: "@google-cloud/spannercg@latest" },
      "win32",
    );
    assert.deepEqual(fromCustomSpec, {
      command: "npx.cmd",
      args: ["-y", "@google-cloud/spannercg@latest", "serve", "--mcp"],
      source: "npx",
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("resolveCodeGraphDirName rejects traversal or path separators", () => {
  assert.equal(resolveCodeGraphDirName({}), ".spannercg");
  assert.equal(resolveCodeGraphDirName({ SPANNERCG_DIR: ".spannercg-wsl" }), ".spannercg-wsl");
  for (const invalid of [".", "..", "a/b", "a\\b", "/tmp/cg"]) {
    assert.equal(resolveCodeGraphDirName({ SPANNERCG_DIR: invalid }), ".spannercg");
  }
});

test("findSpannerCgRoot walks upward to spannercg.json or .spannercg", async () => {
  const work = await mkdtemp(join(tmpdir(), "pi-spannercg-root-"));
  try {
    const nested = join(work, "packages", "api", "src");
    await mkdir(nested, { recursive: true });
    assert.equal(findSpannerCgRoot(nested, {}), null);

    await writeFile(join(work, "spannercg.json"), JSON.stringify({ repoId: "acme/payments" }));
    const found = findSpannerCgRoot(nested, {});
    assert.deepEqual(found, {
      root: work,
      hasConfigFile: true,
      hasDataDir: false,
      repoId: "acme/payments",
    });
    assert.equal(formatFooterStatus(found), "SpannerCG · acme/payments");

    const localOnly = join(work, "local-repo");
    await mkdir(join(localOnly, ".spannercg-wsl"), { recursive: true });
    const foundLocal = findSpannerCgRoot(localOnly, { SPANNERCG_DIR: ".spannercg-wsl" });
    assert.deepEqual(foundLocal, {
      root: localOnly,
      hasConfigFile: false,
      hasDataDir: true,
      repoId: undefined,
    });
    assert.equal(formatFooterStatus(foundLocal), "SpannerCG · local");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("readSpannerCgGlobalConfig reads XDG config and overlays env vars", async () => {
  const work = await mkdtemp(join(tmpdir(), "pi-spannercg-global-"));
  try {
    const cfgDir = join(work, "spannercg");
    await mkdir(cfgDir, { recursive: true });
    await writeFile(
      join(cfgDir, "config.json"),
      JSON.stringify({ backend: "cloud", project: "my-gcp-proj", instance: "cg-inst" }),
    );

    const cfgPath = spannerCgGlobalConfigPath({ XDG_CONFIG_HOME: work }, "linux", "/home/nobody");
    assert.equal(cfgPath, join(work, "spannercg", "config.json"));

    const fromFile = readSpannerCgGlobalConfig({ XDG_CONFIG_HOME: work }, "linux", "/home/nobody");
    assert.equal(hasSharedInstance(fromFile), true);
    assert.equal(formatConnectionSummary(fromFile), "cloud (my-gcp-proj/cg-inst)");

    const overridden = readSpannerCgGlobalConfig(
      {
        XDG_CONFIG_HOME: work,
        SPANNERCG_SPANNER_BACKEND: "omni",
        SPANNERCG_SPANNER_ENDPOINT: "127.0.0.1:15000",
      },
      "linux",
      "/home/nobody",
    );
    assert.equal(formatConnectionSummary(overridden), "omni (127.0.0.1:15000)");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("buildSpannerCgGuidance adapts tool names and stays quiet when unconfigured", () => {
  assert.equal(toolNameForMode("native", "spannercg_explore"), "mcp__spannercg__spannercg_explore");
  assert.equal(toolNameForMode("bridge", "spannercg_explore"), "spannercg_explore");

  const quiet = buildSpannerCgGuidance({ mode: "native", rootInfo: null, globalConfig: {} });
  assert.equal(quiet, undefined);

  const crossRepo = buildSpannerCgGuidance({
    mode: "bridge",
    rootInfo: null,
    globalConfig: { backend: "cloud", project: "p", instance: "i" },
  });
  assert.ok(crossRepo?.includes("skip SpannerCG"));
  assert.ok(crossRepo?.includes("`spannercg_list_repos`"));

  const onboardedNative = buildSpannerCgGuidance({
    mode: "native",
    rootInfo: { root: "/repo", hasConfigFile: true, hasDataDir: false, repoId: "acme/core" },
    globalConfig: {},
  });
  assert.ok(onboardedNative?.includes("acme/core"));
  assert.ok(onboardedNative?.includes("`mcp__spannercg__spannercg_explore`"));
});

test("selectBridgeTools defaults to explore + list_repos and honors SPANNERCG_MCP_TOOLS", () => {
  assert.deepEqual(
    selectBridgeTools({}).map((t) => t.name),
    ["spannercg_explore", "spannercg_list_repos"],
  );
  assert.deepEqual(
    selectBridgeTools({ SPANNERCG_MCP_TOOLS: "explore, spannercg_impact, node" }).map((t) => t.name),
    ["spannercg_explore", "spannercg_node", "spannercg_impact"],
  );
});
