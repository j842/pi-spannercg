import type { PluginMode, SpannerCgGlobalConfig, SpannerCgRootInfo } from "./config.ts";
import { hasSharedInstance } from "./config.ts";

export interface GuidanceOptions {
  mode: PluginMode;
  rootInfo: SpannerCgRootInfo | null;
  globalConfig: SpannerCgGlobalConfig;
}

export function toolNameForMode(mode: PluginMode, tool: "spannercg_explore" | "spannercg_list_repos"): string {
  return mode === "native" ? `mcp__spannercg__${tool}` : tool;
}

/**
 * Conditional system-prompt guidance mirroring upstream `plugin/SPANNERCG.md`
 * and `SERVER_INSTRUCTIONS_NO_ROOT_INDEX`.
 *
 * Returns `undefined` when the workspace is neither onboarded nor connected to
 * a shared instance so non-SpannerCG sessions incur zero prompt token overhead.
 */
export function buildSpannerCgGuidance(options: GuidanceOptions): string | undefined {
  const { mode, rootInfo, globalConfig } = options;
  const explore = toolNameForMode(mode, "spannercg_explore");
  const listRepos = toolNameForMode(mode, "spannercg_list_repos");
  const connected = hasSharedInstance(globalConfig);

  if (rootInfo) {
    const repoNote = rootInfo.repoId ? ` (repo \`${rootInfo.repoId}\`)` : "";
    return [
      "## SpannerCG",
      "",
      `This repository${repoNote} is onboarded to SpannerCG. Reach for \`${explore}\` BEFORE grep, find, or reading source files:`,
      "",
      `- **Questions, call flows, and blast radius**: call \`${explore}\` with a natural-language question or symbol/file names. One call returns verbatim line-numbered source (safe to edit from), call paths including dynamic dispatch, and dependents. Treat returned source as already read unless a staleness warning flags a specific file.`,
      `- **Other repositories on the shared instance**: pass \`repo\` to \`${explore}\`, or call \`${listRepos}\` to list available repositories.`,
      "- **Not configured yet**: if SpannerCG reports this machine is not connected to an instance, use the `spannercg-setup` skill to guide the user through one-time setup.",
      "- **Never index on the user's behalf**: if a sub-project is unindexed, fall back to built-in tools rather than running `spannercg index`.",
    ].join("\n");
  }

  if (connected) {
    return [
      "## SpannerCG",
      "",
      `The current directory has neither \`spannercg.json\` nor \`.spannercg/\` — skip SpannerCG and use your built-in tools for local files here. When asked about another repository served on the shared SpannerCG instance, call \`${listRepos}\` or \`${explore}\` with \`repo\`; for another local onboarded checkout, pass its path as \`projectPath\`.`,
    ].join("\n");
  }

  return undefined;
}
