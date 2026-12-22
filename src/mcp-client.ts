import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { basename, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { pathToFileURL } from "node:url";
import type { SpannerCgCommand } from "./config.ts";
import type { TextContent } from "./pi-types.ts";

const MCP_PROTOCOL_VERSION = "2024-11-05";
const MAX_STDERR_CHARS = 4096;
const SHUTDOWN_GRACE_MS = 1500;

interface JsonRpcResponseMessage {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
  method?: string;
  params?: unknown;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

export interface McpCallToolResult {
  content: TextContent[];
  isError?: boolean;
  rawContent: unknown[];
}

export interface McpInitializeResult {
  protocolVersion?: string;
  instructions?: string;
  serverInfo?: { name?: string; version?: string };
}

export interface McpClientOptions {
  command: SpannerCgCommand;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  clientVersion?: string;
}

/**
 * Lightweight, zero-dependency MCP client over newline-delimited JSON-RPC 2.0 stdio.
 *
 * Used on upstream `@mariozechner/pi-coding-agent` (which has no built-in MCP
 * server registry), when `PI_SPANNERCG_MODE=bridge` is set, and for `/spannercg repos`.
 */
export class SpannerCgMcpClient {
  private readonly command: SpannerCgCommand;
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly clientVersion: string;

  private child: ChildProcessWithoutNullStreams | null = null;
  private reader: Interface | null = null;
  private initPromise: Promise<McpInitializeResult> | null = null;
  private initResult: McpInitializeResult | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private stderrTail = "";
  private closed = false;

  constructor(options: McpClientOptions) {
    this.command = options.command;
    this.cwd = resolve(options.cwd);
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.clientVersion = options.clientVersion ?? "0.1.0";
  }

  get workingDirectory(): string {
    return this.cwd;
  }

  get isConnected(): boolean {
    return this.child !== null && !this.closed && this.initResult !== null;
  }

  get serverInfo(): McpInitializeResult["serverInfo"] {
    return this.initResult?.serverInfo;
  }

  async ensureConnected(signal?: AbortSignal): Promise<McpInitializeResult> {
    if (this.initResult && this.child && !this.closed) {
      return this.initResult;
    }
    if (!this.initPromise) {
      this.closed = false;
      this.initPromise = this.connectInternal(signal).catch((error) => {
        this.initPromise = null;
        this.initResult = null;
        throw error;
      });
    }
    return this.initPromise;
  }

  async listTools(signal?: AbortSignal): Promise<Array<{ name: string; description?: string }>> {
    await this.ensureConnected(signal);
    const result = (await this.sendRequest("tools/list", {}, signal)) as {
      tools?: Array<{ name: string; description?: string }>;
    };
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallToolResult> {
    await this.ensureConnected(signal);
    const result = (await this.sendRequest(
      "tools/call",
      { name, arguments: args },
      signal,
    )) as { content?: unknown[]; isError?: boolean };

    const rawContent = Array.isArray(result?.content) ? result.content : [];
    const textContent: TextContent[] = [];
    for (const item of rawContent) {
      if (item && typeof item === "object" && "type" in item) {
        const entry = item as { type?: unknown; text?: unknown };
        if (entry.type === "text" && typeof entry.text === "string") {
          textContent.push({ type: "text", text: entry.text });
        } else {
          textContent.push({ type: "text", text: JSON.stringify(item) });
        }
      }
    }
    if (textContent.length === 0) {
      textContent.push({ type: "text", text: "(empty response from SpannerCG)" });
    }
    return {
      content: textContent,
      isError: result?.isError === true,
      rawContent,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.child;
    this.child = null;
    this.initPromise = null;
    this.initResult = null;

    if (this.reader) {
      this.reader.close();
      this.reader = null;
    }
    this.rejectAll(new Error("SpannerCG MCP client closed."));

    if (!child) return;

    await new Promise<void>((resolveClose) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolveClose();
      };

      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }

      child.once("exit", finish);
      child.once("error", finish);

      try {
        child.stdin.end();
      } catch {
        // Ignore broken pipe on teardown.
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Child may already be exiting.
      }

      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore if already gone.
        }
        finish();
      }, SHUTDOWN_GRACE_MS);
      killTimer.unref?.();
    });
  }

  private async connectInternal(signal?: AbortSignal): Promise<McpInitializeResult> {
    this.stderrTail = "";
    const child = spawn(this.command.command, this.command.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_CHARS);
    });

    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.reader = reader;
    reader.on("line", (line) => this.handleLine(line));

    child.once("error", (err) => {
      this.handleTransportDeath(new Error(`Failed to start SpannerCG (${this.command.command}): ${err.message}`));
    });

    child.once("exit", (code, exitSignal) => {
      const detail = this.stderrTail.trim();
      const suffix = detail ? `: ${detail}` : "";
      const why = exitSignal ? `signal ${exitSignal}` : `code ${code ?? "unknown"}`;
      this.handleTransportDeath(new Error(`SpannerCG MCP server exited (${why})${suffix}`));
    });

    const rootUri = pathToFileURL(this.cwd).href;
    const init = (await this.sendRequest(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { roots: {} },
        clientInfo: { name: "pi-spannercg", version: this.clientVersion },
        rootUri,
      },
      signal,
    )) as McpInitializeResult;

    this.sendNotification("notifications/initialized", {});
    this.initResult = init ?? {};
    return this.initResult;
  }

  private handleTransportDeath(error: Error): void {
    if (this.closed) return;
    this.child = null;
    this.initPromise = null;
    this.initResult = null;
    if (this.reader) {
      this.reader.close();
      this.reader = null;
    }
    this.rejectAll(error);
  }

  private rejectAll(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(error);
    }
    this.pending.clear();
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: JsonRpcResponseMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcResponseMessage;
    } catch {
      return;
    }

    // Server-initiated JSON-RPC request (e.g. roots/list or ping).
    if (typeof message.method === "string" && message.id !== undefined && message.id !== null) {
      this.handleServerRequest(message.id, message.method);
      return;
    }

    // Response to one of our requests.
    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      if (message.error) {
        const msg = message.error.message || `JSON-RPC error ${message.error.code ?? "unknown"}`;
        pending.reject(new Error(msg));
      } else {
        pending.resolve(message.result);
      }
    }
  }

  private handleServerRequest(id: string | number, method: string): void {
    if (method === "roots/list") {
      this.writeMessage({
        jsonrpc: "2.0",
        id,
        result: {
          roots: [{ uri: pathToFileURL(this.cwd).href, name: basename(this.cwd) }],
        },
      });
      return;
    }
    if (method === "ping") {
      this.writeMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    this.writeMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(new Error(`SpannerCG ${method} aborted.`));
    }
    if (!this.child || this.child.stdin.destroyed) {
      return Promise.reject(new Error("SpannerCG MCP server is not running."));
    }

    const id = this.nextId++;
    return new Promise<unknown>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanupAbort?.();
        rejectReq(new Error(`SpannerCG ${method} timed out after ${Math.round(this.timeoutMs / 1000)}s.`));
      }, this.timeoutMs);
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          rejectReq(new Error(`SpannerCG ${method} aborted.`));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, {
        resolve: resolveReq,
        reject: rejectReq,
        timer,
        cleanupAbort,
      });

      this.writeMessage({ jsonrpc: "2.0", id, method, params });
    });
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (!this.child || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Child exit handler will reject pending requests.
    }
  }
}
