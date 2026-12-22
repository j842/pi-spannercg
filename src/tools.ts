import type { JsonSchemaObject, ToolAnnotations } from "./pi-types.ts";

export interface SpannerCgToolSpec {
  name: string;
  shortName: string;
  label: string;
  description: string;
  promptSnippet: string;
  parameters: JsonSchemaObject;
  annotations: ToolAnnotations;
}

const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const projectPathProperty: Record<string, unknown> = {
  type: "string",
  description:
    "Absolute path to the project to query (or any directory inside it) — SpannerCG uses the nearest spannercg.json or .spannercg/ index at or above that path. Omit to use this session's default project.",
};

const repoProperty: Record<string, unknown> = {
  type: "string",
  description:
    'Name of another repo indexed on the shared SpannerCG instance to query instead of the local project (e.g. "acme/payments"). A short name resolves leniently; an unknown name returns the list of served repos. Omit for the local project.',
};

export const ALL_SPANNERCG_TOOLS: readonly SpannerCgToolSpec[] = [
  {
    name: "spannercg_explore",
    shortName: "explore",
    label: "SpannerCG Explore",
    description:
      "PRIMARY TOOL — call FIRST in onboarded repositories (spannercg.json or .spannercg/) or for cross-repo queries. Returns verbatim line-numbered source grouped by file (Read-equivalent, safe to edit from), call paths including dynamic dispatch, and blast-radius dependents in one call.",
    promptSnippet: "Query the SpannerCG code graph for verbatim source, call paths, and blast radius in one call.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            'Symbol names, file names, flow endpoints (e.g. "submitPayment writeLedgerEntry"), or a natural-language question.',
        },
        maxFiles: {
          type: "number",
          description: "Maximum number of files to include source code from (default: 12).",
        },
        projectPath: projectPathProperty,
        repo: repoProperty,
      },
      required: ["query"],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "spannercg_list_repos",
    shortName: "list_repos",
    label: "SpannerCG List Repos",
    description:
      "List repositories indexed on the shared SpannerCG instance with freshness and languages. Use to discover repo names for cross-repo `repo` queries or verify connection.",
    promptSnippet: "List repositories indexed on the shared SpannerCG instance.",
    parameters: {
      type: "object",
      properties: {},
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "spannercg_search",
    shortName: "search",
    label: "SpannerCG Search",
    description:
      "Quick symbol search by name returning locations only (no source). Prefer spannercg_explore for source and context in one call.",
    promptSnippet: "Search SpannerCG symbol names and locations.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Symbol name or partial name." },
        kind: {
          type: "string",
          description: "Filter by node kind.",
          enum: ["function", "method", "class", "interface", "type", "variable", "route", "component"],
        },
        limit: { type: "number", description: "Maximum results (default: 10)." },
        projectPath: projectPathProperty,
        repo: repoProperty,
      },
      required: ["query"],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "spannercg_node",
    shortName: "node",
    label: "SpannerCG Node",
    description:
      "Read a single indexed file (pass `file` without `symbol`) or inspect one symbol with optional body and caller/callee trail.",
    promptSnippet: "Inspect one SpannerCG symbol or indexed file.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "Name of the symbol to inspect." },
        includeCode: { type: "boolean", description: "Symbol mode: include full body (default: false)." },
        file: { type: "string", description: "File path or basename to read or disambiguate." },
        offset: { type: "number", description: "File mode: 1-based starting line." },
        limit: { type: "number", description: "File mode: maximum lines to return." },
        symbolsOnly: { type: "boolean", description: "File mode: return only symbol map and dependents." },
        line: { type: "number", description: "Symbol mode: disambiguate to definition near this line." },
        projectPath: projectPathProperty,
        repo: repoProperty,
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "spannercg_callers",
    shortName: "callers",
    label: "SpannerCG Callers",
    description: "List functions that call a symbol. Prefer spannercg_explore for full call flows.",
    promptSnippet: "List callers of a symbol in the SpannerCG graph.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "Symbol name to find callers for." },
        file: { type: "string", description: "Optional file path or suffix to disambiguate." },
        limit: { type: "number", description: "Maximum callers to return (default: 20)." },
        projectPath: projectPathProperty,
        repo: repoProperty,
      },
      required: ["symbol"],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "spannercg_callees",
    shortName: "callees",
    label: "SpannerCG Callees",
    description: "List functions called by a symbol. Prefer spannercg_explore for full call flows.",
    promptSnippet: "List callees of a symbol in the SpannerCG graph.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "Symbol name to find callees for." },
        file: { type: "string", description: "Optional file path or suffix to disambiguate." },
        limit: { type: "number", description: "Maximum callees to return (default: 20)." },
        projectPath: projectPathProperty,
        repo: repoProperty,
      },
      required: ["symbol"],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "spannercg_impact",
    shortName: "impact",
    label: "SpannerCG Impact",
    description: "List symbols affected by changing a symbol.",
    promptSnippet: "Analyze blast radius of changing a symbol in the SpannerCG graph.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "Symbol name to analyze impact for." },
        file: { type: "string", description: "Optional file path or suffix to disambiguate." },
        depth: { type: "number", description: "Dependency traversal depth (default: 2)." },
        projectPath: projectPathProperty,
        repo: repoProperty,
      },
      required: ["symbol"],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "spannercg_files",
    shortName: "files",
    label: "SpannerCG Files",
    description: "Indexed file tree with language and symbol counts.",
    promptSnippet: "List indexed files in the SpannerCG graph.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Filter to files under this directory path." },
        pattern: { type: "string", description: "Filter files matching this glob pattern." },
        format: { type: "string", enum: ["tree", "flat", "grouped"], description: "Output format (default: tree)." },
        includeMetadata: { type: "boolean", description: "Include language and symbol counts (default: true)." },
        maxDepth: { type: "number", description: "Maximum directory depth to show." },
        projectPath: projectPathProperty,
        repo: repoProperty,
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "spannercg_status",
    shortName: "status",
    label: "SpannerCG Status",
    description: "Index health check (files, nodes, edges).",
    promptSnippet: "Check SpannerCG index health.",
    parameters: {
      type: "object",
      properties: {
        projectPath: projectPathProperty,
        repo: repoProperty,
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

const DEFAULT_BRIDGE_TOOLS = new Set(["explore", "list_repos"]);

/**
 * Select the tools registered in stdio-bridge mode.
 * Defaults to `spannercg_explore` and `spannercg_list_repos`, and honors
 * `SPANNERCG_MCP_TOOLS` (comma-separated short or full names) just like upstream.
 */
export function selectBridgeTools(env: NodeJS.ProcessEnv = process.env): SpannerCgToolSpec[] {
  const raw = env.SPANNERCG_MCP_TOOLS?.trim();
  if (!raw) {
    return ALL_SPANNERCG_TOOLS.filter((tool) => DEFAULT_BRIDGE_TOOLS.has(tool.shortName));
  }
  const allow = new Set(
    raw
      .split(",")
      .map((entry) => entry.trim().replace(/^spannercg_/, ""))
      .filter(Boolean),
  );
  if (allow.size === 0) return [...ALL_SPANNERCG_TOOLS];
  return ALL_SPANNERCG_TOOLS.filter((tool) => allow.has(tool.shortName));
}
