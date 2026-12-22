import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { SpannerCgMcpClient } from "../src/mcp-client.ts";

const mockServer = resolve(dirname(fileURLToPath(import.meta.url)), "mock-spannercg.mjs");

function makeCommand() {
  return {
    command: process.execPath,
    args: [mockServer],
    source: "env" as const,
  };
}

test("SpannerCgMcpClient connects, answers roots/list, lists tools, and calls tools", async () => {
  const work = await mkdtemp(join(tmpdir(), "pi-spannercg-mcp-"));
  const logFile = join(work, "mcp.jsonl");
  const client = new SpannerCgMcpClient({
    command: makeCommand(),
    cwd: work,
    env: { ...process.env, MOCK_SPANNERCG_LOG: logFile, MOCK_SPANNERCG_REQUEST_ROOTS: "1" },
    timeoutMs: 10_000,
  });

  try {
    const init = await client.ensureConnected();
    assert.equal(init.serverInfo?.name, "spannercg");
    assert.equal(client.isConnected, true);

    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["spannercg_explore", "spannercg_list_repos"],
    );

    const explore = await client.callTool("spannercg_explore", { query: "submitPayment" });
    assert.equal(explore.isError, false);
    assert.match(explore.content[0].text, /submitPayment/);
    assert.match(explore.content[0].text, /roots=\[/);

    const repos = await client.callTool("spannercg_list_repos", {});
    assert.match(repos.content[0].text, /acme\/payments/);

    const errResult = await client.callTool("spannercg_explore", { query: "__ERROR__" });
    assert.equal(errResult.isError, true);
    assert.match(errResult.content[0].text, /Path refused/);

    const logged = (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(logged.some((entry) => entry.event === "roots_received"));
  } finally {
    await client.close();
    await rm(work, { recursive: true, force: true });
  }
});

test("SpannerCgMcpClient supports abort, timeout, and crash recovery", async () => {
  const work = await mkdtemp(join(tmpdir(), "pi-spannercg-mcp-err-"));
  const client = new SpannerCgMcpClient({
    command: makeCommand(),
    cwd: work,
    env: process.env,
    timeoutMs: 400,
  });

  try {
    // AbortSignal cancels an in-flight tool call.
    const ac = new AbortController();
    const slowPromise = client.callTool("spannercg_explore", { query: "__SLOW__" }, ac.signal);
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(slowPromise, /aborted/i);

    // Timeout rejects when server exceeds timeoutMs.
    await assert.rejects(client.callTool("spannercg_explore", { query: "__SLOW__" }), /timed out/i);

    // Server crash rejects the call and automatically respawns on the next call.
    await assert.rejects(client.callTool("spannercg_explore", { query: "__CRASH__" }), /exited \(code 42\)/);
    assert.equal(client.isConnected, false);

    const recovered = await client.callTool("spannercg_explore", { query: "afterCrash" });
    assert.equal(recovered.isError, false);
    assert.match(recovered.content[0].text, /query=afterCrash/);
  } finally {
    await client.close();
    await rm(work, { recursive: true, force: true });
  }
});
