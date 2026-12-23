import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DEFAULT_SPANNERCG_SPEC, type SpannerCgCommand } from "./config.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_OMNI_IMAGE = "us-docker.pkg.dev/spanner-omni/images/spanner-omni:2026.r4-lts.1";
export const DEFAULT_OMNI_CONTAINER = "spannercg-omni";
export const DEFAULT_OMNI_VOLUME = "spannercg-omni";
export const DEFAULT_OMNI_CPUS = "4";
export const DEFAULT_OMNI_ENDPOINT = "localhost:15000";

const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_READY_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

export interface OmniOptions {
  image: string;
  containerName: string;
  volumeName: string;
  cpus: string;
  endpoint: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type ExecRunner = (
  file: string,
  args: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<ExecResult>;

export interface OmniContainerState {
  dockerAvailable: boolean;
  dockerError?: string;
  exists: boolean;
  running: boolean;
  status: string;
  health: string;
  image?: string;
}

export interface OmniStartResult {
  action: "created" | "started" | "already-running";
  endpoint: string;
  containerName: string;
  setupOutput: string;
}

export const defaultExecRunner: ExecRunner = async (file, args, options = {}) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: MAX_BUFFER_BYTES,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
};

export function resolveOmniOptions(env: NodeJS.ProcessEnv = process.env): OmniOptions {
  const rawCpus = env.PI_SPANNERCG_OMNI_CPUS?.trim() || DEFAULT_OMNI_CPUS;
  const cpus = /^[0-9]+(\.[0-9]+)?$/.test(rawCpus) && Number(rawCpus) > 0 ? rawCpus : DEFAULT_OMNI_CPUS;
  return {
    image: env.PI_SPANNERCG_OMNI_IMAGE?.trim() || DEFAULT_OMNI_IMAGE,
    containerName: env.PI_SPANNERCG_OMNI_CONTAINER?.trim() || DEFAULT_OMNI_CONTAINER,
    volumeName: env.PI_SPANNERCG_OMNI_VOLUME?.trim() || DEFAULT_OMNI_VOLUME,
    cpus,
    endpoint: env.PI_SPANNERCG_OMNI_ENDPOINT?.trim() || DEFAULT_OMNI_ENDPOINT,
  };
}

/**
 * Derive the CLI command prefix (everything before `serve --mcp`) for running
 * non-MCP SpannerCG subcommands like `setup` or `index`.
 */
export function resolveSpannerCgCliInvocation(
  mcpCommand: SpannerCgCommand,
  subcommandArgs: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } {
  if (mcpCommand.source === "env" || mcpCommand.source === "path") {
    return { file: mcpCommand.command, args: subcommandArgs };
  }
  const spec = env.PI_SPANNERCG_SPEC?.trim() || DEFAULT_SPANNERCG_SPEC;
  return {
    file: platform === "win32" ? "npx.cmd" : "npx",
    args: ["-y", spec, ...subcommandArgs],
  };
}

function formatExecError(error: unknown, fallback: string): string {
  const err = error as Error & { stderr?: string; stdout?: string; code?: string | number };
  const detail = err.stderr?.trim() || err.stdout?.trim();
  if (detail) return detail;
  return err.message || fallback;
}

export async function inspectOmniContainer(
  opts: OmniOptions,
  runner: ExecRunner = defaultExecRunner,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OmniContainerState> {
  try {
    await runner("docker", ["info", "--format", "{{.ServerVersion}}"], { env, timeoutMs: 10_000 });
  } catch (error) {
    return {
      dockerAvailable: false,
      dockerError: formatExecError(error, "Docker is not available or the daemon is not running."),
      exists: false,
      running: false,
      status: "unavailable",
      health: "",
    };
  }

  try {
    const { stdout } = await runner(
      "docker",
      [
        "inspect",
        "--format",
        "{{.State.Status}}\t{{if .State.Health}}{{.State.Health.Status}}{{end}}\t{{.Config.Image}}",
        opts.containerName,
      ],
      { env, timeoutMs: 10_000 },
    );
    const [status = "unknown", health = "", image = ""] = stdout.trim().split("\t");
    return {
      dockerAvailable: true,
      exists: true,
      running: status === "running",
      status,
      health,
      image: image || undefined,
    };
  } catch {
    return {
      dockerAvailable: true,
      exists: false,
      running: false,
      status: "not created",
      health: "",
    };
  }
}

export function formatOmniStatus(state: OmniContainerState, opts: OmniOptions): string {
  if (!state.dockerAvailable) {
    return `Spanner Omni · Docker unavailable (${state.dockerError ?? "install/start Docker first"})`;
  }
  if (!state.exists) {
    return [
      `Spanner Omni · not created (${opts.containerName})`,
      `Run /spannercg omni start to pull ${opts.image} and configure ${opts.endpoint}.`,
    ].join("\n");
  }
  const healthTag = state.health ? ` (${state.health})` : "";
  return [
    `Spanner Omni · ${state.status}${healthTag} · ${opts.endpoint}`,
    `Container: ${opts.containerName} · Volume: ${opts.volumeName} · CPUs: ${opts.cpus}`,
    `Image: ${state.image || opts.image}`,
  ].join("\n");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export interface StartOmniDependencies {
  runner?: ExecRunner;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  onProgress?: (message: string) => void;
  readyTimeoutMs?: number;
  pollIntervalMs?: number;
}

export async function startOmniContainer(
  opts: OmniOptions,
  mcpCommand: SpannerCgCommand,
  deps: StartOmniDependencies = {},
): Promise<OmniStartResult> {
  const runner = deps.runner ?? defaultExecRunner;
  const env = deps.env ?? process.env;
  const readyTimeoutMs = deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  const state = await inspectOmniContainer(opts, runner, env);
  if (!state.dockerAvailable) {
    throw new Error(`Docker is required to run local Spanner Omni: ${state.dockerError ?? "daemon unreachable"}`);
  }

  let action: OmniStartResult["action"];
  if (state.exists) {
    if (state.running) {
      action = "already-running";
    } else {
      deps.onProgress?.(`Starting existing Spanner Omni container "${opts.containerName}"...`);
      try {
        await runner("docker", ["start", opts.containerName], { env, timeoutMs: 30_000 });
      } catch (error) {
        throw new Error(`Failed to start ${opts.containerName}: ${formatExecError(error, "docker start failed")}`);
      }
      action = "started";
    }
  } else {
    deps.onProgress?.(`Creating volume "${opts.volumeName}" and starting Spanner Omni (${opts.image})...`);
    try {
      await runner("docker", ["volume", "create", opts.volumeName], { env, timeoutMs: 15_000 });
      await runner(
        "docker",
        [
          "run",
          "-d",
          "--name",
          opts.containerName,
          "--restart",
          "unless-stopped",
          "--network",
          "host",
          `--cpus=${opts.cpus}`,
          "-v",
          `${opts.volumeName}:/spanner`,
          opts.image,
          "start-single-server",
        ],
        { env, timeoutMs: 600_000 },
      );
    } catch (error) {
      throw new Error(`Failed to start Spanner Omni container: ${formatExecError(error, "docker run failed")}`);
    }
    action = "created";
  }

  // Wait for Spanner Omni to report healthy or answer a database list probe.
  deps.onProgress?.(`Waiting for Spanner Omni to become ready on ${opts.endpoint}...`);
  const deadline = Date.now() + readyTimeoutMs;
  let ready = false;
  while (Date.now() <= deadline) {
    const current = await inspectOmniContainer(opts, runner, env);
    if (!current.running) {
      throw new Error(`Spanner Omni container "${opts.containerName}" stopped during startup (status: ${current.status}). Check /spannercg omni logs.`);
    }
    if (current.health === "healthy") {
      ready = true;
      break;
    }
    try {
      await runner("docker", ["exec", opts.containerName, "/google/spanner/bin/spanner", "databases", "list"], {
        env,
        timeoutMs: 5_000,
      });
      ready = true;
      break;
    } catch {
      // Still warming up.
    }
    if (Date.now() + pollIntervalMs > deadline) break;
    await sleep(pollIntervalMs);
  }

  if (!ready) {
    throw new Error(
      `Spanner Omni did not become ready within ${Math.round(readyTimeoutMs / 1000)}s. Check /spannercg omni logs.`,
    );
  }

  // Bootstrap the SpannerCG catalog DB and persist ~/.config/spannercg/config.json.
  deps.onProgress?.(`Connecting SpannerCG to local Spanner Omni (${opts.endpoint})...`);
  const cli = resolveSpannerCgCliInvocation(
    mcpCommand,
    ["setup", "--backend", "omni", "--endpoint", opts.endpoint, "--reconfigure"],
    env,
  );
  let setupOutput = "";
  try {
    const res = await runner(cli.file, cli.args, { cwd: deps.cwd, env, timeoutMs: 120_000 });
    setupOutput = (res.stdout || res.stderr).trim();
  } catch (error) {
    throw new Error(
      `Spanner Omni is running, but SpannerCG setup failed: ${formatExecError(error, "spannercg setup failed")}`,
    );
  }

  return {
    action,
    endpoint: opts.endpoint,
    containerName: opts.containerName,
    setupOutput,
  };
}

export async function stopOmniContainer(
  opts: OmniOptions,
  runner: ExecRunner = defaultExecRunner,
  env: NodeJS.ProcessEnv = process.env,
): Promise<"stopped" | "already-stopped" | "not-found"> {
  const state = await inspectOmniContainer(opts, runner, env);
  if (!state.dockerAvailable) {
    throw new Error(`Docker is unavailable: ${state.dockerError ?? "daemon unreachable"}`);
  }
  if (!state.exists) return "not-found";
  if (!state.running) return "already-stopped";
  try {
    await runner("docker", ["stop", opts.containerName], { env, timeoutMs: 30_000 });
  } catch (error) {
    throw new Error(`Failed to stop ${opts.containerName}: ${formatExecError(error, "docker stop failed")}`);
  }
  return "stopped";
}

export async function getOmniLogs(
  opts: OmniOptions,
  lines = 40,
  runner: ExecRunner = defaultExecRunner,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const safeLines = Math.min(Math.max(1, Math.floor(lines)), 500);
  const state = await inspectOmniContainer(opts, runner, env);
  if (!state.dockerAvailable) {
    throw new Error(`Docker is unavailable: ${state.dockerError ?? "daemon unreachable"}`);
  }
  if (!state.exists) {
    throw new Error(`Container "${opts.containerName}" does not exist. Run /spannercg omni start first.`);
  }
  const { stdout, stderr } = await runner("docker", ["logs", "--tail", String(safeLines), opts.containerName], {
    env,
    timeoutMs: 15_000,
  });
  return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n") || "(no logs yet)";
}

export async function runSpannerCgIndex(
  mcpCommand: SpannerCgCommand,
  cwd: string,
  runner: ExecRunner = defaultExecRunner,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const cli = resolveSpannerCgCliInvocation(mcpCommand, ["index"], env);
  try {
    const res = await runner(cli.file, cli.args, { cwd, env, timeoutMs: 600_000 });
    return (res.stdout || res.stderr).trim() || `Indexed ${cwd}.`;
  } catch (error) {
    throw new Error(`SpannerCG index failed: ${formatExecError(error, "spannercg index failed")}`);
  }
}
