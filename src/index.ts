import { readFileSync } from "node:fs";
import {
  DEFAULT_SPANNERCG_SPEC,
  DEFAULT_TIMEOUT_SECONDS,
  findSpannerCgRoot,
  formatConnectionSummary,
  formatFooterStatus,
  hasSharedInstance,
  isPluginDisabled,
  readSpannerCgGlobalConfig,
  resolveMcpExposure,
  resolvePluginMode,
  resolveRequestTimeoutMs,
  resolveSpannerCgCommand,
  spannerCgGlobalConfigPath,
  type PluginMode,
  type SpannerCgCommand,
} from "./config.ts";
import { buildSpannerCgGuidance, toolNameForMode } from "./guidance.ts";
import { SpannerCgMcpClient } from "./mcp-client.ts";
import type { PiExtensionAPI, PiExtensionContext } from "./pi-types.ts";
import { selectBridgeTools } from "./tools.ts";

const SERVER_NAME = "spannercg";
const COMMAND_SUBCOMMANDS = ["status", "repos", "setup", "reconnect"] as const;

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown;
    };
    if (typeof pkg.version === "string" && pkg.version) return pkg.version;
  } catch {
    // Fall back when loaded outside package layout.
  }
  return "0.1.0";
}

function formatCommandPreview(cmd: SpannerCgCommand): string {
  return [cmd.command, ...cmd.args].join(" ");
}

function buildNativeMcpConfig(cmd: SpannerCgCommand, env: NodeJS.ProcessEnv) {
  const timeoutMs = resolveRequestTimeoutMs(env);
  return {
    type: "stdio" as const,
    command: cmd.command,
    args: cmd.args,
    exposure: resolveMcpExposure(env),
    description:
      "SpannerCG shared code graph — query verbatim symbol source, call flows, blast radius, and cross-repo code.",
    timeout: Math.max(10, Math.round(timeoutMs / 1000)) || DEFAULT_TIMEOUT_SECONDS,
  };
}

export function createSpannerCgExtension(env: NodeJS.ProcessEnv = process.env) {
  return function spannerCgExtension(pi: PiExtensionAPI): void {
    if (isPluginDisabled(env)) return;

    const packageVersion = readPackageVersion();
    const hasNativeMcp = typeof pi.registerMcpServer === "function";
    const mode: PluginMode = resolvePluginMode(hasNativeMcp, env);
    const cmd = resolveSpannerCgCommand(env);
    const timeoutMs = resolveRequestTimeoutMs(env);

    let bridgeClient: SpannerCgMcpClient | null = null;
    let lastCwd = process.cwd();

    const getBridgeClient = (cwd: string): SpannerCgMcpClient => {
      if (bridgeClient && bridgeClient.workingDirectory !== cwd) {
        const previous = bridgeClient;
        bridgeClient = null;
        void previous.close();
      }
      if (!bridgeClient) {
        bridgeClient = new SpannerCgMcpClient({
          command: cmd,
          cwd,
          env,
          timeoutMs,
          clientVersion: packageVersion,
        });
      }
      return bridgeClient;
    };

    const registerNativeServer = () => {
      if (!pi.registerMcpServer) return;
      pi.registerMcpServer(SERVER_NAME, buildNativeMcpConfig(cmd, env));
    };

    if (mode === "native") {
      registerNativeServer();
    } else {
      const bridgeTools = selectBridgeTools(env);
      for (const spec of bridgeTools) {
        pi.registerTool({
          name: spec.name,
          label: spec.label,
          description: spec.description,
          promptSnippet: spec.promptSnippet,
          parameters: spec.parameters,
          annotations: spec.annotations,
          executionMode: "parallel",
          async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            const cwd = ctx?.cwd || lastCwd || process.cwd();
            const client = getBridgeClient(cwd);
            const result = await client.callTool(spec.name, params ?? {}, signal);
            if (result.isError) {
              const message = result.content.map((part) => part.text).join("\n").trim();
              throw new Error(message || `${spec.name} failed.`);
            }
            return {
              content: result.content,
              details: {
                tool: spec.name,
                mode: "bridge",
                cwd,
              },
            };
          },
        });
      }
    }

    const updateStatus = (ctx: PiExtensionContext) => {
      const cwd = ctx?.cwd || process.cwd();
      lastCwd = cwd;
      const rootInfo = findSpannerCgRoot(cwd, env);
      ctx?.ui?.setStatus(SERVER_NAME, formatFooterStatus(rootInfo));
    };

    pi.on("session_start", (_event, ctx) => {
      updateStatus(ctx);
    });

    pi.on("before_agent_start", (event, ctx) => {
      const cwd = ctx?.cwd || lastCwd || process.cwd();
      lastCwd = cwd;
      const rootInfo = findSpannerCgRoot(cwd, env);
      const globalConfig = readSpannerCgGlobalConfig(env);
      const guidance = buildSpannerCgGuidance({ mode, rootInfo, globalConfig });
      if (!guidance) return;

      // Earendil Pi supports sectioned system prompt overrides (preserves KV cache & sibling extensions).
      if (event.systemPromptOptions) {
        event.systemPromptOptions.sections ??= {};
        event.systemPromptOptions.sections.spannercg ??= guidance;
        return;
      }

      // Upstream @mariozechner/pi-coding-agent returns { systemPrompt } from before_agent_start.
      if (typeof event.systemPrompt === "string" && !event.systemPrompt.includes("## SpannerCG")) {
        return { systemPrompt: `${event.systemPrompt}\n\n${guidance}` };
      }
    });

    pi.on("session_shutdown", async () => {
      if (bridgeClient) {
        const current = bridgeClient;
        bridgeClient = null;
        await current.close();
      }
    });

    pi.registerCommand("spannercg", {
      description: "SpannerCG code graph: status, repos, setup, reconnect",
      getArgumentCompletions(prefix) {
        return COMMAND_SUBCOMMANDS.filter((value) => value.startsWith(prefix)).map((value) => ({
          value,
          label: value,
        }));
      },
      async handler(args, ctx) {
        const action = args.trim().toLowerCase() || "status";
        const cwd = ctx?.cwd || lastCwd || process.cwd();
        lastCwd = cwd;

        if (!(COMMAND_SUBCOMMANDS as readonly string[]).includes(action)) {
          ctx?.ui?.notify("Use /spannercg status, repos, setup, or reconnect.", "info");
          return;
        }

        const rootInfo = findSpannerCgRoot(cwd, env);
        const globalConfig = readSpannerCgGlobalConfig(env);

        if (action === "status") {
          const repoSummary = rootInfo
            ? rootInfo.repoId
              ? `onboarded (${rootInfo.repoId} at ${rootInfo.root})`
              : `local index (${rootInfo.root})`
            : "not onboarded (no spannercg.json or .spannercg/)";
          const modeLabel =
            mode === "native"
              ? `native MCP (${resolveMcpExposure(env)})`
              : `stdio bridge (${bridgeClient?.isConnected ? "connected" : "lazy"})`;
          const exploreName = toolNameForMode(mode, "spannercg_explore");
          ctx?.ui?.notify(
            [
              `SpannerCG · ${modeLabel}`,
              `Repo: ${repoSummary}`,
              `Instance: ${formatConnectionSummary(globalConfig)}`,
              `Command: ${formatCommandPreview(cmd)} (${cmd.source})`,
              `Tool: ${exploreName} · Config: ${spannerCgGlobalConfigPath(env)}`,
            ].join("\n"),
            "info",
          );
          return;
        }

        if (action === "setup") {
          const spec = env.PI_SPANNERCG_SPEC?.trim() || DEFAULT_SPANNERCG_SPEC;
          const status = hasSharedInstance(globalConfig)
            ? `Currently connected to ${formatConnectionSummary(globalConfig)}.`
            : "This machine is not connected to a SpannerCG instance yet.";
          ctx?.ui?.notify(
            [
              status,
              `Ask Pi to "Set up SpannerCG" (uses the bundled spannercg-setup skill), or run in a terminal:`,
              `  npx -y ${spec} connect`,
              `For local Spanner Omni:`,
              `  npx -y ${spec} setup --backend omni --reconfigure`,
            ].join("\n"),
            "info",
          );
          return;
        }

        if (action === "reconnect") {
          if (mode === "native" && pi.unregisterMcpServer && pi.registerMcpServer) {
            pi.unregisterMcpServer(SERVER_NAME);
            registerNativeServer();
            ctx?.ui?.notify("SpannerCG MCP server re-registered. Use /mcp to inspect connection status.", "info");
            return;
          }
          if (bridgeClient) {
            const previous = bridgeClient;
            bridgeClient = null;
            await previous.close();
          }
          try {
            const client = getBridgeClient(cwd);
            const info = await client.ensureConnected();
            const label = info.serverInfo?.version ? ` v${info.serverInfo.version}` : "";
            ctx?.ui?.notify(`SpannerCG stdio bridge connected${label}.`, "info");
          } catch (error) {
            ctx?.ui?.notify(error instanceof Error ? error.message : "SpannerCG reconnect failed.", "error");
          }
          return;
        }

        // action === "repos"
        let ephemeralClient: SpannerCgMcpClient | null = null;
        try {
          const client =
            mode === "bridge"
              ? getBridgeClient(cwd)
              : (ephemeralClient = new SpannerCgMcpClient({
                  command: cmd,
                  cwd,
                  env,
                  timeoutMs,
                  clientVersion: packageVersion,
                }));
          const result = await client.callTool("spannercg_list_repos", {});
          const text = result.content.map((part) => part.text).join("\n").trim();
          ctx?.ui?.notify(text || "No repositories returned.", result.isError ? "error" : "info");
        } catch (error) {
          ctx?.ui?.notify(error instanceof Error ? error.message : "Failed to list SpannerCG repos.", "error");
        } finally {
          if (ephemeralClient) await ephemeralClient.close();
        }
      },
    });
  };
}

export default createSpannerCgExtension();
