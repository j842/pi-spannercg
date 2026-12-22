/**
 * Structural ExtensionAPI types shared by both `@earendil-works/pi-coding-agent`
 * and upstream `@mariozechner/pi-coding-agent`.
 *
 * Keeping these structural (with zero runtime imports from either Pi package or
 * TypeBox) lets the same `.ts` entry point load cleanly under both Pi distributions.
 */

export type McpExposure = "codemode" | "deferred" | "direct" | "hidden";

export interface McpStdioServerConfig {
  type?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  exposure?: McpExposure;
  description?: string;
  toolExposure?: Record<string, McpExposure>;
  enabled?: boolean;
  timeout?: number;
}

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface TextContent {
  type: "text";
  text: string;
}

export interface ToolResult {
  content: TextContent[];
  details?: Record<string, unknown>;
}

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: JsonSchemaObject;
  annotations?: ToolAnnotations;
  executionMode?: "sequential" | "parallel";
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: ToolResult) => void) | undefined,
    ctx: PiExtensionContext | undefined,
  ): Promise<ToolResult>;
}

export interface PiUIContext {
  notify(message: string, level?: "info" | "warning" | "error"): void;
  setStatus(key: string, value: string | undefined): void;
}

export interface PiExtensionContext {
  cwd?: string;
  hasUI?: boolean;
  ui?: PiUIContext;
}

export interface BeforeAgentStartEvent {
  type?: "before_agent_start";
  prompt?: string;
  systemPrompt?: string;
  systemPromptOptions?: {
    sections?: Record<string, string | undefined>;
  };
}

export interface BeforeAgentStartResult {
  systemPrompt?: string;
}

export interface PiCommandDefinition {
  description: string;
  getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }>;
  handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
}

export interface PiExtensionAPI {
  on(
    event: "before_agent_start",
    handler: (
      event: BeforeAgentStartEvent,
      ctx: PiExtensionContext,
    ) => Promise<BeforeAgentStartResult | void> | BeforeAgentStartResult | void,
  ): (() => void) | void;
  on(
    event: "session_start" | "session_shutdown",
    handler: (event: unknown, ctx: PiExtensionContext) => Promise<void> | void,
  ): (() => void) | void;
  registerTool(tool: PiToolDefinition): void;
  registerCommand(name: string, command: PiCommandDefinition): void;
  /** Present on `@earendil-works/pi-coding-agent` 1.0+; absent on upstream `@mariozechner/pi-coding-agent`. */
  registerMcpServer?: (name: string, config: McpStdioServerConfig) => void;
  unregisterMcpServer?: (name: string) => void;
}
