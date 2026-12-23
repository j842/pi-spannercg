import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SPANNERCG_SPEC } from "../src/config.ts";
import {
  DEFAULT_OMNI_CONTAINER,
  DEFAULT_OMNI_CPUS,
  DEFAULT_OMNI_ENDPOINT,
  DEFAULT_OMNI_IMAGE,
  DEFAULT_OMNI_VOLUME,
  formatOmniStatus,
  getOmniLogs,
  inspectOmniContainer,
  resolveOmniOptions,
  resolveSpannerCgCliInvocation,
  runSpannerCgIndex,
  startOmniContainer,
  stopOmniContainer,
  type ExecRunner,
} from "../src/omni.ts";

test("resolveOmniOptions returns defaults and validates overrides", () => {
  assert.deepEqual(resolveOmniOptions({}), {
    image: DEFAULT_OMNI_IMAGE,
    containerName: DEFAULT_OMNI_CONTAINER,
    volumeName: DEFAULT_OMNI_VOLUME,
    cpus: DEFAULT_OMNI_CPUS,
    endpoint: DEFAULT_OMNI_ENDPOINT,
  });

  assert.deepEqual(
    resolveOmniOptions({
      PI_SPANNERCG_OMNI_IMAGE: "custom/omni:latest",
      PI_SPANNERCG_OMNI_CONTAINER: "my-omni",
      PI_SPANNERCG_OMNI_VOLUME: "my-vol",
      PI_SPANNERCG_OMNI_CPUS: "6",
      PI_SPANNERCG_OMNI_ENDPOINT: "127.0.0.1:15001",
    }),
    {
      image: "custom/omni:latest",
      containerName: "my-omni",
      volumeName: "my-vol",
      cpus: "6",
      endpoint: "127.0.0.1:15001",
    },
  );

  // Invalid CPU strings fall back to default.
  assert.equal(resolveOmniOptions({ PI_SPANNERCG_OMNI_CPUS: "abc" }).cpus, DEFAULT_OMNI_CPUS);
  assert.equal(resolveOmniOptions({ PI_SPANNERCG_OMNI_CPUS: "0" }).cpus, DEFAULT_OMNI_CPUS);
});

test("resolveSpannerCgCliInvocation reuses local binary or npx spec", () => {
  assert.deepEqual(
    resolveSpannerCgCliInvocation(
      { command: "/usr/local/bin/spannercg", args: ["serve", "--mcp"], source: "path" },
      ["index"],
      {},
      "linux",
    ),
    { file: "/usr/local/bin/spannercg", args: ["index"] },
  );

  assert.deepEqual(
    resolveSpannerCgCliInvocation(
      { command: "npx", args: ["-y", DEFAULT_SPANNERCG_SPEC, "serve", "--mcp"], source: "npx" },
      ["setup", "--backend", "omni"],
      {},
      "linux",
    ),
    { file: "npx", args: ["-y", DEFAULT_SPANNERCG_SPEC, "setup", "--backend", "omni"] },
  );
});

test("startOmniContainer creates container, waits for health, and runs spannercg setup", async () => {
  const calls: Array<{ file: string; args: string[] }> = [];
  let created = false;
  let inspectCount = 0;

  const runner: ExecRunner = async (file, args) => {
    calls.push({ file, args });
    if (file === "docker" && args[0] === "info") {
      return { stdout: "27.0.0\n", stderr: "" };
    }
    if (file === "docker" && args[0] === "inspect") {
      if (!created) throw new Error("No such object");
      inspectCount += 1;
      const health = inspectCount >= 2 ? "healthy" : "starting";
      return { stdout: `running\t${health}\t${DEFAULT_OMNI_IMAGE}\n`, stderr: "" };
    }
    if (file === "docker" && args[0] === "volume" && args[1] === "create") {
      return { stdout: "spannercg-omni\n", stderr: "" };
    }
    if (file === "docker" && args[0] === "run") {
      created = true;
      return { stdout: "container123\n", stderr: "" };
    }
    if (file === "docker" && args[0] === "exec") {
      throw new Error("still warming up");
    }
    if (file === "/bin/spannercg" && args[0] === "setup") {
      return { stdout: "Connected to local Spanner Omni\n", stderr: "" };
    }
    throw new Error(`Unexpected command: ${file} ${args.join(" ")}`);
  };

  const progress: string[] = [];
  const opts = resolveOmniOptions({});
  const result = await startOmniContainer(
    opts,
    { command: "/bin/spannercg", args: ["serve", "--mcp"], source: "env" },
    {
      runner,
      env: {},
      cwd: "/repo",
      readyTimeoutMs: 5000,
      pollIntervalMs: 10,
      onProgress: (m) => progress.push(m),
    },
  );

  assert.equal(result.action, "created");
  assert.equal(result.endpoint, "localhost:15000");
  assert.match(result.setupOutput, /Connected to local Spanner Omni/);
  assert.ok(progress.length >= 2);

  const runCall = calls.find((c) => c.file === "docker" && c.args[0] === "run");
  assert.ok(runCall);
  assert.ok(runCall.args.includes("--network"));
  assert.ok(runCall.args.includes("host"));
  assert.ok(runCall.args.includes("--cpus=4"));
  assert.ok(runCall.args.includes("spannercg-omni:/spanner"));
  assert.ok(runCall.args.includes("start-single-server"));

  const setupCall = calls.find((c) => c.file === "/bin/spannercg");
  assert.deepEqual(setupCall?.args, ["setup", "--backend", "omni", "--endpoint", "localhost:15000", "--reconfigure"]);
});

test("startOmniContainer starts an existing stopped container without recreating it", async () => {
  let running = false;
  const calls: string[] = [];
  const runner: ExecRunner = async (file, args) => {
    calls.push(`${file} ${args[0]}`);
    if (file === "docker" && args[0] === "info") return { stdout: "27.0.0\n", stderr: "" };
    if (file === "docker" && args[0] === "inspect") {
      return { stdout: `${running ? "running" : "exited"}\t${running ? "healthy" : ""}\t${DEFAULT_OMNI_IMAGE}\n`, stderr: "" };
    }
    if (file === "docker" && args[0] === "start") {
      running = true;
      return { stdout: "spannercg-omni\n", stderr: "" };
    }
    if (file === "/bin/spannercg" && args[0] === "setup") {
      return { stdout: "ok\n", stderr: "" };
    }
    throw new Error(`Unexpected: ${file} ${args.join(" ")}`);
  };

  const res = await startOmniContainer(
    resolveOmniOptions({}),
    { command: "/bin/spannercg", args: ["serve", "--mcp"], source: "path" },
    { runner, env: {}, readyTimeoutMs: 2000, pollIntervalMs: 10 },
  );
  assert.equal(res.action, "started");
  assert.ok(calls.includes("docker start"));
  assert.ok(!calls.includes("docker run"));
});

test("inspect, stop, logs, and index helpers handle running and error states", async () => {
  let running = true;
  const runner: ExecRunner = async (file, args) => {
    if (file === "docker" && args[0] === "info") return { stdout: "27.0.0\n", stderr: "" };
    if (file === "docker" && args[0] === "inspect") {
      return { stdout: `${running ? "running" : "exited"}\thealthy\t${DEFAULT_OMNI_IMAGE}\n`, stderr: "" };
    }
    if (file === "docker" && args[0] === "stop") {
      running = false;
      return { stdout: "spannercg-omni\n", stderr: "" };
    }
    if (file === "docker" && args[0] === "logs") {
      return { stdout: "serving on 15000\n", stderr: "" };
    }
    if (file === "/bin/spannercg" && args[0] === "index") {
      return { stdout: "Indexed 42 files\n", stderr: "" };
    }
    throw new Error(`Unexpected: ${file} ${args.join(" ")}`);
  };

  const opts = resolveOmniOptions({});
  const state = await inspectOmniContainer(opts, runner, {});
  assert.equal(state.running, true);
  assert.match(formatOmniStatus(state, opts), /running \(healthy\)/);

  const logs = await getOmniLogs(opts, 25, runner, {});
  assert.match(logs, /serving on 15000/);

  assert.equal(await stopOmniContainer(opts, runner, {}), "stopped");
  assert.equal(await stopOmniContainer(opts, runner, {}), "already-stopped");

  const idxOut = await runSpannerCgIndex(
    { command: "/bin/spannercg", args: ["serve", "--mcp"], source: "path" },
    "/repo",
    runner,
    {},
  );
  assert.match(idxOut, /Indexed 42 files/);
});
