import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, parse, resolve } from "node:path";
import type { McpExposure } from "./pi-types.ts";

export const DEFAULT_SPANNERCG_SPEC = "@google-cloud/spannercg@0.1.19";
export const DEFAULT_SPANNERCG_DIR = ".spannercg";
export const DEFAULT_TIMEOUT_SECONDS = 120;

export type PluginMode = "native" | "bridge";
export type SpannerBackendKind = "cloud" | "omni";

export interface SpannerCgCommand {
  command: string;
  args: string[];
  source: "env" | "path" | "npx";
}

export interface SpannerCgGlobalConfig {
  backend?: SpannerBackendKind;
  project?: string;
  instance?: string;
  registryDatabase?: string;
  endpoint?: string;
}

export interface SpannerCgRootInfo {
  root: string;
  hasConfigFile: boolean;
  hasDataDir: boolean;
  repoId?: string;
}

export function isPluginDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const toggle = env.PI_SPANNERCG?.trim().toLowerCase();
  return toggle === "off" || toggle === "0" || toggle === "false" || toggle === "none";
}

export function resolvePluginMode(
  hasNativeMcp: boolean,
  env: NodeJS.ProcessEnv = process.env,
): PluginMode {
  const raw = env.PI_SPANNERCG_MODE?.trim().toLowerCase();
  if (raw === "bridge") return "bridge";
  if (raw === "native") return hasNativeMcp ? "native" : "bridge";
  return hasNativeMcp ? "native" : "bridge";
}

export function resolveMcpExposure(env: NodeJS.ProcessEnv = process.env): McpExposure {
  const raw = env.PI_SPANNERCG_EXPOSURE?.trim().toLowerCase();
  if (raw === "direct" || raw === "deferred" || raw === "codemode" || raw === "hidden") {
    return raw;
  }
  return "direct";
}

export function resolveRequestTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PI_SPANNERCG_TIMEOUT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 1000) return Math.floor(parsed);
  }
  return DEFAULT_TIMEOUT_SECONDS * 1000;
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findOnPath(name: string, pathEnv?: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!pathEnv) return undefined;
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

export function resolveSpannerCgCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): SpannerCgCommand {
  const explicit = env.PI_SPANNERCG_BIN?.trim() || env.SPANNERCG_BIN?.trim();
  if (explicit) {
    return { command: explicit, args: ["serve", "--mcp"], source: "env" };
  }

  const onPath = findOnPath("spannercg", env.PATH, platform);
  if (onPath) {
    return { command: onPath, args: ["serve", "--mcp"], source: "path" };
  }

  const spec = env.PI_SPANNERCG_SPEC?.trim() || DEFAULT_SPANNERCG_SPEC;
  return {
    command: platform === "win32" ? "npx.cmd" : "npx",
    args: ["-y", spec, "serve", "--mcp"],
    source: "npx",
  };
}

/**
 * Resolve the per-project data directory name, matching upstream `codeGraphDirName()`.
 * Invalid overrides (path separators, `..`, `.`, absolute paths) fall back to `.spannercg`.
 */
export function resolveCodeGraphDirName(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.SPANNERCG_DIR?.trim();
  if (!raw) return DEFAULT_SPANNERCG_DIR;
  if (
    raw === "." ||
    raw.includes("..") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    isAbsolute(raw)
  ) {
    return DEFAULT_SPANNERCG_DIR;
  }
  return raw;
}

function readRepoId(configFilePath: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(configFilePath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const repoId = (parsed as { repoId?: unknown }).repoId;
      if (typeof repoId === "string" && repoId.trim()) return repoId.trim();
    }
  } catch {
    // Ignore malformed spannercg.json when probing root state.
  }
  return undefined;
}

function inspectRootCandidate(dir: string, dataDirName: string): SpannerCgRootInfo | null {
  const configPath = join(dir, "spannercg.json");
  const dataDirPath = join(dir, dataDirName);
  const defaultDataDirPath = dataDirName === DEFAULT_SPANNERCG_DIR ? dataDirPath : join(dir, DEFAULT_SPANNERCG_DIR);

  const hasConfigFile = existsSync(configPath);
  const hasDataDir = existsSync(dataDirPath) || existsSync(defaultDataDirPath);

  if (!hasConfigFile && !hasDataDir) return null;

  return {
    root: dir,
    hasConfigFile,
    hasDataDir,
    repoId: hasConfigFile ? readRepoId(configPath) : undefined,
  };
}

/**
 * Walk upward from `startDir` looking for an onboarded SpannerCG repository
 * (`spannercg.json` or `.spannercg/` / `$SPANNERCG_DIR`).
 */
export function findSpannerCgRoot(
  startDir: string,
  env: NodeJS.ProcessEnv = process.env,
): SpannerCgRootInfo | null {
  const dataDirName = resolveCodeGraphDirName(env);
  let current = resolve(startDir);
  const fsRoot = parse(current).root;

  while (true) {
    const found = inspectRootCandidate(current, dataDirName);
    if (found) return found;
    if (current === fsRoot) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function spannerCgGlobalConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (platform === "win32") {
    const base = env.APPDATA || join(home, "AppData", "Roaming");
    return join(base, "spannercg", "config.json");
  }
  const base = env.XDG_CONFIG_HOME || join(home, ".config");
  return join(base, "spannercg", "config.json");
}

/**
 * Read machine-level SpannerCG coordinates with the exact env precedence used
 * by upstream `src/setup/global-config.ts`.
 */
export function readSpannerCgGlobalConfig(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): SpannerCgGlobalConfig {
  let file: SpannerCgGlobalConfig = {};
  const cfgPath = spannerCgGlobalConfigPath(env, platform, home);
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      file = {
        backend: record.backend === "cloud" || record.backend === "omni" ? record.backend : undefined,
        project: typeof record.project === "string" ? record.project : undefined,
        instance: typeof record.instance === "string" ? record.instance : undefined,
        registryDatabase: typeof record.registryDatabase === "string" ? record.registryDatabase : undefined,
        endpoint: typeof record.endpoint === "string" ? record.endpoint : undefined,
      };
    }
  } catch {
    // Missing or unreadable global config is normal before one-time setup.
  }

  const envBackend = env.SPANNERCG_SPANNER_BACKEND?.trim();
  const hasEnvCloud = Boolean(env.SPANNERCG_SPANNER_INSTANCE || env.SPANNERCG_SPANNER_PROJECT);
  const backend: SpannerBackendKind | undefined =
    envBackend === "cloud" || envBackend === "omni"
      ? envBackend
      : hasEnvCloud
        ? "cloud"
        : file.backend;

  return {
    backend,
    project: env.SPANNERCG_SPANNER_PROJECT?.trim() || file.project,
    instance: env.SPANNERCG_SPANNER_INSTANCE?.trim() || file.instance,
    registryDatabase: env.SPANNERCG_REGISTRY_DATABASE?.trim() || file.registryDatabase,
    endpoint: env.SPANNERCG_SPANNER_ENDPOINT?.trim() || file.endpoint,
  };
}

export function hasSharedInstance(config: SpannerCgGlobalConfig): boolean {
  if (config.backend === "omni" || Boolean(config.endpoint)) return true;
  return Boolean(config.project && config.instance);
}

export function formatConnectionSummary(config: SpannerCgGlobalConfig): string {
  if (config.backend === "omni" || (config.endpoint && !config.instance)) {
    const endpoint = config.endpoint || "localhost:15000";
    return config.registryDatabase
      ? `omni (${endpoint}, registry ${config.registryDatabase})`
      : `omni (${endpoint})`;
  }
  if (config.project && config.instance) {
    const base = `cloud (${config.project}/${config.instance})`;
    return config.registryDatabase ? `${base} [registry ${config.registryDatabase}]` : base;
  }
  return "not configured";
}

export function formatFooterStatus(rootInfo: SpannerCgRootInfo | null): string | undefined {
  if (!rootInfo) return undefined;
  if (rootInfo.repoId) return `SpannerCG · ${rootInfo.repoId}`;
  return "SpannerCG · local";
}
