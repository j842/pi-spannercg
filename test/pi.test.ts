import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mockSpannerCg = join(root, "test", "mock-spannercg.mjs");

function sseLines(events: unknown[]): string {
  return `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`;
}

async function startMockLlmServer(expectedToolName: string) {
  const requests: any[] = [];
  let turn = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      turn += 1;

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (turn === 1) {
        res.end(
          sseLines([
            {
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "mock-model",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_spanner_1",
                        type: "function",
                        function: {
                          name: expectedToolName,
                          arguments: JSON.stringify({ query: "submitPayment" }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "mock-model",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            },
          ]),
        );
        return;
      }

      res.end(
        sseLines([
          {
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            created: 2,
            model: "mock-model",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  content: "Found submitPayment via SpannerCG.",
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            created: 2,
            model: "mock-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          },
        ]),
      );
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

async function runPiScenario(mode: "native" | "bridge") {
  const expectedToolName = mode === "native" ? "mcp__spannercg__spannercg_explore" : "spannercg_explore";
  const llm = await startMockLlmServer(expectedToolName);
  const work = await mkdtemp(join(tmpdir(), `pi-spannercg-e2e-${mode}-`));

  try {
    await chmod(mockSpannerCg, 0o755);

    // Test the packed package without node_modules, matching npm install behavior.
    const packageDir = process.env.PI_SPANNERCG_PACKAGE_UNDER_TEST ?? join(work, "package");
    if (!process.env.PI_SPANNERCG_PACKAGE_UNDER_TEST) {
      await mkdir(packageDir);
      const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
      for (const path of [...manifest.files, "package.json"]) {
        await cp(join(root, path), join(packageDir, path), { recursive: true });
      }
    }

    const repoDir = join(work, "repo");
    await mkdir(repoDir);
    await writeFile(join(repoDir, "spannercg.json"), JSON.stringify({ repoId: "acme/payments" }));

    const agentDir = join(work, "agent");
    await mkdir(agentDir);
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          mock: {
            baseUrl: llm.baseUrl,
            apiKey: "test-key",
            api: "openai-completions",
            models: [{ id: "mock-model", name: "Mock Model", contextWindow: 65536, maxTokens: 4096 }],
          },
        },
      }),
    );

    const piPkg = await realpath(join(root, "node_modules/@earendil-works/pi-coding-agent"));
    const cli = process.env.PI_SPANNERCG_PI_CLI ?? join(piPkg, "dist/bundle/cli.js");

    const outFile = join(work, "stdout.txt");
    const errFile = join(work, "stderr.txt");
    const out = openSync(outFile, "w");
    const err = openSync(errFile, "w");

    const child = spawn(
      process.execPath,
      [
        cli,
        "-e",
        packageDir,
        "--skill",
        join(packageDir, "skills"),
        "--no-prompt-templates",
        "--no-themes",
        "--no-approve",
        "--provider",
        "mock",
        "--model",
        "mock-model",
        "--no-session",
        "--print",
        "How does submitPayment work?",
      ],
      {
        cwd: repoDir,
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDir,
          PI_SPANNERCG_BIN: mockSpannerCg,
          PI_SPANNERCG_MODE: mode,
          NO_COLOR: "1",
        },
        stdio: ["ignore", out, err],
      },
    );
    closeSync(out);
    closeSync(err);

    const deadline = setTimeout(() => child.kill(), 30_000);
    const [code] = await once(child, "close");
    clearTimeout(deadline);

    const stdout = await readFile(outFile, "utf8");
    const stderr = await readFile(errFile, "utf8");
    assert.equal(code, 0, `Pi exited with ${code}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    assert.doesNotMatch(stderr, /Error loading extension|Failed to load extension/);
    assert.match(stdout, /Found submitPayment via SpannerCG/);

    assert.equal(llm.requests.length, 2);
    const firstReq = llm.requests[0];
    const systemText = JSON.stringify(firstReq.messages.filter((m: any) => m.role === "system"));
    assert.ok(systemText.includes("## SpannerCG"), "system prompt should include SpannerCG guidance");
    assert.ok(systemText.includes(expectedToolName), `system prompt should reference ${expectedToolName}`);
    assert.ok(systemText.includes("spannercg-setup"), "bundled skills should be loaded into system prompt");

    const declaredTools = (firstReq.tools ?? []).map((t: any) => t.function?.name);
    assert.ok(declaredTools.includes(expectedToolName), `expected tool ${expectedToolName} in ${JSON.stringify(declaredTools)}`);

    const secondReq = llm.requests[1];
    const toolMsg = secondReq.messages.find((m: any) => m.role === "tool");
    assert.ok(toolMsg, "second LLM turn should contain tool result");
    assert.match(JSON.stringify(toolMsg), /writeLedgerEntry/);
  } finally {
    await llm.close();
    await rm(work, { recursive: true, force: true });
  }
}

test("real Pi runs pi-spannercg end-to-end in native MCP mode", { timeout: 60_000 }, async () => {
  await runPiScenario("native");
});

test("real Pi runs pi-spannercg end-to-end in upstream-compatible bridge mode", { timeout: 60_000 }, async () => {
  await runPiScenario("bridge");
});
