#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.MOCK_SPANNERCG_LOG;
const log = (entry) => {
  if (logPath) appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
};

const send = (payload) => {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
};

const tools = [
  {
    name: "spannercg_explore",
    description: "Explore code graph",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        maxFiles: { type: "number" },
        projectPath: { type: "string" },
        repo: { type: "string" },
      },
      required: ["query"],
    },
  },
  {
    name: "spannercg_list_repos",
    description: "List indexed repos",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

let receivedRoots = null;
const pendingClientRequests = new Map();
let nextServerId = 1;

function requestFromClient(method) {
  const id = `srv-${nextServerId++}`;
  return new Promise((resolve) => {
    pendingClientRequests.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params: {} });
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to a server-initiated request (e.g. roots/list).
  if (!msg.method && msg.id !== undefined && pendingClientRequests.has(msg.id)) {
    const resolve = pendingClientRequests.get(msg.id);
    pendingClientRequests.delete(msg.id);
    resolve(msg.result);
    return;
  }

  log({ pid: process.pid, cwd: process.cwd(), method: msg.method, params: msg.params });

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "spannercg", version: "0.1.19-mock" },
        instructions: "Mock SpannerCG server instructions.",
      },
    });
    if (process.env.MOCK_SPANNERCG_REQUEST_ROOTS === "1") {
      receivedRoots = await requestFromClient("roots/list");
      log({ event: "roots_received", roots: receivedRoots });
    }
    return;
  }

  if (msg.method === "notifications/initialized" || msg.method === "initialized") {
    return;
  }

  if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
    return;
  }

  if (msg.method === "tools/call") {
    const { name, arguments: args = {} } = msg.params ?? {};

    if (args.query === "__CRASH__") {
      process.stderr.write("simulated crash\n");
      process.exit(42);
    }

    if (args.query === "__SLOW__") {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "slow done" }] },
        });
      }, 2000);
      return;
    }

    if (args.query === "__ERROR__") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: "text", text: "Path refused by policy" }],
        },
      });
      return;
    }

    if (name === "spannercg_list_repos") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [
            {
              type: "text",
              text: "- acme/payments (built 5m ago · abc12345 · typescript)\n- acme/ledger (built 1h ago · def67890 · go)",
            },
          ],
        },
      });
      return;
    }

    if (name === "spannercg_explore") {
      const rootNote = receivedRoots ? ` roots=${JSON.stringify(receivedRoots.roots)}` : "";
      const repoNote = args.repo ? ` repo=${args.repo}` : "";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [
            {
              type: "text",
              text: `src/payments.ts\n1\texport function submitPayment() { return writeLedgerEntry(); }\n# query=${args.query}${repoNote}${rootNote}`,
            },
          ],
        },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Unknown tool: ${name}` },
    });
    return;
  }

  if (msg.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    });
  }
});
