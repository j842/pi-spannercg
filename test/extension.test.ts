import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createSpannerCgExtension } from "../src/index.ts";
import type {
  BeforeAgentStartEvent,
  BeforeAgentStartResult,
  McpStdioServerConfig,
  PiCommandDefinition,
  PiExtensionAPI,
  PiExtensionContext,
  PiToolDefinition,
} from "../src/pi-types.ts";

const mockServer = resolve(dirname(fileURLToPath(import.meta.url)), "mock-spannercg.mjs");

function createHarness(options: { withNativeMcp: boolean; cwd: string }) {
  const tools: PiToolDefinition[] = [];
  const commands = new Map<string, PiCommandDefinition>();
  const mcpServers = new Map<string, McpStdioServerConfig>();
  const handlers: Record<string, Array<(...args: any[]) => any>> = {
    session_start: [],
    before_agent_start: [],
    session_shutdown: [],
  };
  const notifications: Array<{ message: string; level?: string }> = [];
  const statuses: Array<{ key: string; value: string | undefined }> = [];

  const ctx: PiExtensionContext = {
    cwd: options.cwd,
    hasUI: true,
    ui: {
      notify(message, level) {
        notifications.push({ message, level });
      },
      setStatus(key, value) {
        statuses.push({ key, value });
      },
    },
  };

  const api: PiExtensionAPI = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers[event].push(handler);
    },
    registerTool(tool) {
      tools.push(tool);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    ...(options.withNativeMcp
      ? {
          registerMcpServer(name: string, config: McpStdioServerConfig) {
            mcpServers.set(name, config);
          },
          unregisterMcpServer(name: string) {
            mcpServers.delete(name);
          },
        }
      : {}),
  };

  return { api, ctx, tools, commands, mcpServers, handlers, notifications, statuses };
}

test("upstream Pi (no registerMcpServer) uses stdio bridge, registers tools, and appends systemPrompt", async () => {
  const work = await mkdtemp(join(tmpdir(), "pi-spannercg-upstream-"));
  const xdg = join(work, "xdg");
  try {
    await chmod(mockServer, 0o755);
    await writeFile(join(work, "spannercg.json"), JSON.stringify({ repoId: "acme/payments" }));

    const harness = createHarness({ withNativeMcp: false, cwd: work });
    const ext = createSpannerCgExtension({
      ...process.env,
      XDG_CONFIG_HOME: xdg,
      PI_SPANNERCG_BIN: mockServer,
      SPANNERCG_SPANNER_PROJECT: undefined,
      SPANNERCG_SPANNER_INSTANCE: undefined,
      SPANNERCG_SPANNER_BACKEND: undefined,
      SPANNERCG_SPANNER_ENDPOINT: undefined,
    });
    ext(harness.api);

    assert.equal(harness.mcpServers.size, 0);
    assert.deepEqual(
      harness.tools.map((t) => t.name),
      ["spannercg_explore", "spannercg_list_repos"],
    );

    await harness.handlers.session_start[0]({}, harness.ctx);
    assert.deepEqual(harness.statuses.at(-1), { key: "spannercg", value: "SpannerCG · acme/payments" });

    // Upstream Pi passes event.systemPrompt (no systemPromptOptions) and expects { systemPrompt } back.
    const beforeEvent: BeforeAgentStartEvent = { systemPrompt: "Base prompt." };
    const result = (await harness.handlers.before_agent_start[0](
      beforeEvent,
      harness.ctx,
    )) as BeforeAgentStartResult;
    assert.ok(result?.systemPrompt?.startsWith("Base prompt.\n\n## SpannerCG"));
    assert.ok(result?.systemPrompt?.includes("`spannercg_explore`"));

    const exploreTool = harness.tools.find((t) => t.name === "spannercg_explore")!;
    const out = await exploreTool.execute("call-1", { query: "submitPayment" }, undefined, undefined, harness.ctx);
    assert.match(out.content[0].text, /submitPayment/);

    const cmd = harness.commands.get("spannercg")!;
    await cmd.handler("status", harness.ctx);
    assert.match(harness.notifications.at(-1)!.message, /stdio bridge \(connected\)/);

    await cmd.handler("repos", harness.ctx);
    assert.match(harness.notifications.at(-1)!.message, /acme\/payments/);

    await harness.handlers.session_shutdown[0]({}, harness.ctx);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("Earendil Pi (with registerMcpServer) registers native MCP server and populates systemPromptOptions.sections", async () => {
  const work = await mkdtemp(join(tmpdir(), "pi-spannercg-native-"));
  const xdg = join(work, "xdg");
  try {
    await chmod(mockServer, 0o755);
    await writeFile(join(work, "spannercg.json"), JSON.stringify({ repoId: "acme/core" }));

    const harness = createHarness({ withNativeMcp: true, cwd: work });
    const ext = createSpannerCgExtension({
      ...process.env,
      XDG_CONFIG_HOME: xdg,
      PI_SPANNERCG_BIN: mockServer,
      SPANNERCG_SPANNER_PROJECT: undefined,
      SPANNERCG_SPANNER_INSTANCE: undefined,
      SPANNERCG_SPANNER_BACKEND: undefined,
      SPANNERCG_SPANNER_ENDPOINT: undefined,
    });
    ext(harness.api);

    assert.equal(harness.tools.length, 0);
    const server = harness.mcpServers.get("spannercg");
    assert.ok(server);
    assert.equal(server.command, mockServer);
    assert.deepEqual(server.args, ["serve", "--mcp"]);
    assert.equal(server.exposure, "direct");

    const beforeEvent: BeforeAgentStartEvent = { systemPromptOptions: { sections: {} } };
    const result = await harness.handlers.before_agent_start[0](beforeEvent, harness.ctx);
    assert.equal(result, undefined);
    assert.ok(beforeEvent.systemPromptOptions?.sections?.spannercg?.includes("mcp__spannercg__spannercg_explore"));

    const cmd = harness.commands.get("spannercg")!;
    await cmd.handler("status", harness.ctx);
    assert.match(harness.notifications.at(-1)!.message, /native MCP \(direct\)/);

    await cmd.handler("reconnect", harness.ctx);
    assert.ok(harness.mcpServers.has("spannercg"));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("PI_SPANNERCG=off disables extension and unindexed workspaces stay quiet", async () => {
  const work = await mkdtemp(join(tmpdir(), "pi-spannercg-quiet-"));
  const xdg = join(work, "xdg");
  await mkdir(xdg, { recursive: true });
  try {
    const disabled = createHarness({ withNativeMcp: true, cwd: work });
    createSpannerCgExtension({ ...process.env, PI_SPANNERCG: "off" })(disabled.api);
    assert.equal(disabled.mcpServers.size, 0);
    assert.equal(disabled.tools.length, 0);
    assert.equal(disabled.commands.size, 0);

    const quiet = createHarness({ withNativeMcp: false, cwd: work });
    createSpannerCgExtension({
      ...process.env,
      XDG_CONFIG_HOME: xdg,
      PI_SPANNERCG_BIN: mockServer,
      SPANNERCG_SPANNER_PROJECT: undefined,
      SPANNERCG_SPANNER_INSTANCE: undefined,
      SPANNERCG_SPANNER_BACKEND: undefined,
      SPANNERCG_SPANNER_ENDPOINT: undefined,
    })(quiet.api);

    const beforeEvent: BeforeAgentStartEvent = { systemPrompt: "Base." };
    const res = await quiet.handlers.before_agent_start[0](beforeEvent, quiet.ctx);
    assert.equal(res, undefined);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("/spannercg omni start|status|logs|stop and /spannercg index invoke lifecycle helpers", async () => {
  const work = await mkdtemp(join(tmpdir(), "pi-spannercg-omni-cmd-"));
  let running = false;
  let exists = false;
  try {
    const harness = createHarness({ withNativeMcp: true, cwd: work });
    const ext = createSpannerCgExtension(
      { ...process.env, PI_SPANNERCG_BIN: "/bin/fake-spannercg" },
      {
        omniReadyTimeoutMs: 2000,
        omniPollIntervalMs: 10,
        execRunner: async (file, args) => {
          if (file === "docker" && args[0] === "info") return { stdout: "27.0.0\n", stderr: "" };
          if (file === "docker" && args[0] === "inspect") {
            if (!exists) throw new Error("not found");
            return { stdout: `${running ? "running" : "exited"}\thealthy\timg\n`, stderr: "" };
          }
          if (file === "docker" && args[0] === "volume") return { stdout: "spannercg-omni\n", stderr: "" };
          if (file === "docker" && args[0] === "run") {
            exists = true;
            running = true;
            return { stdout: "cid\n", stderr: "" };
          }
          if (file === "docker" && args[0] === "logs") return { stdout: "omni ready\n", stderr: "" };
          if (file === "docker" && args[0] === "stop") {
            running = false;
            return { stdout: "spannercg-omni\n", stderr: "" };
          }
          if (file === "/bin/fake-spannercg" && args[0] === "setup") return { stdout: "connected\n", stderr: "" };
          if (file === "/bin/fake-spannercg" && args[0] === "index") return { stdout: "indexed 10 files\n", stderr: "" };
          throw new Error(`Unexpected: ${file} ${args.join(" ")}`);
        },
      },
    );
    ext(harness.api);

    const cmd = harness.commands.get("spannercg")!;
    await cmd.handler("omni status", harness.ctx);
    assert.match(harness.notifications.at(-1)!.message, /not created/);

    await cmd.handler("omni start", harness.ctx);
    assert.match(harness.notifications.at(-1)!.message, /created and started on localhost:15000/);

    await cmd.handler("omni logs 10", harness.ctx);
    assert.match(harness.notifications.at(-1)!.message, /omni ready/);

    await cmd.handler("index", harness.ctx);
    assert.match(harness.notifications.at(-1)!.message, /indexed 10 files/);

    await cmd.handler("omni stop", harness.ctx);
    assert.match(harness.notifications.at(-1)!.message, /Stopped spannercg-omni/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
