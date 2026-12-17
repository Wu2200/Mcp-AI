import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

function createMockUpstream({
  supportedVersions = ["2025-03-26", "2024-11-05"],
  capabilities = { tools: {}, resources: {}, prompts: {} },
  tools = [{ name: "search_docs", description: "Search docs", inputSchema: { type: "object", properties: {} } }],
  resources = [],
  resourceTemplates = [],
  prompts = [],
  rejectOptionalWithMethodNotFound = false
}) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (body.id === undefined || body.id === null) {
      res.writeHead(202);
      res.end();
      return;
    }

    const send = (payload, status = 200, extraHeaders = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
      res.end(JSON.stringify(payload));
    };

    if (body.method === "initialize") {
      const requested = body.params?.protocolVersion;
      if (!supportedVersions.includes(requested)) {
        return send({ jsonrpc: "2.0", id: body.id, error: { code: -32602, message: `Unsupported protocol version: ${requested}` } }, 400);
      }
      return send(
        { jsonrpc: "2.0", id: body.id, result: { protocolVersion: requested, capabilities, serverInfo: { name: "mock-upstream", version: "1.0.0" } } },
        200,
        { "MCP-Session-Id": "upstream-session-1" }
      );
    }

    if (body.method === "tools/list") {
      if (tools.length > 1 && !body.params?.cursor) {
        return send({ jsonrpc: "2.0", id: body.id, result: { tools: [tools[0]], nextCursor: "page-2" } });
      }
      if (tools.length > 1 && body.params?.cursor === "page-2") {
        return send({ jsonrpc: "2.0", id: body.id, result: { tools: tools.slice(1) } });
      }
      return send({ jsonrpc: "2.0", id: body.id, result: { tools } });
    }

    if (body.method === "resources/list") {
      if (rejectOptionalWithMethodNotFound) {
        return send({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } });
      }
      return send({ jsonrpc: "2.0", id: body.id, result: { resources } });
    }

    if (body.method === "resources/templates/list") {
      if (rejectOptionalWithMethodNotFound) {
        return send({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } });
      }
      return send({ jsonrpc: "2.0", id: body.id, result: { resourceTemplates } });
    }

    if (body.method === "resources/read") {
      const uri = body.params?.uri;
      if (uri === "skill://cloudflare/SKILL.md" || uri === "skill://workers/SKILL.md") {
        return send({
          jsonrpc: "2.0",
          id: body.id,
          result: { contents: [{ uri, mimeType: "text/markdown", text: `# Content for ${uri}` }] }
        });
      }
      return send({ jsonrpc: "2.0", id: body.id, error: { code: -32002, message: `Resource not found: ${uri}` } });
    }

    if (body.method === "prompts/list") {
      if (rejectOptionalWithMethodNotFound) {
        return send({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } });
      }
      return send({ jsonrpc: "2.0", id: body.id, result: { prompts } });
    }

    if (body.method === "prompts/get") {
      return send({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          description: "Audit prompt",
          messages: [{ role: "user", content: { type: "text", text: `Audit ${body.params?.arguments?.target || "app"}` } }]
        }
      });
    }

    return send({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: `Method not found: ${body.method}` } });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/mcp` });
    });
  });
}

async function rpcCall(url, method, params = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: `${method}-${Date.now()}`, method, params })
  });
  assert.equal(res.status, 200);
  return res.json();
}

test("aggregates and forwards upstream MCP resources, templates, and prompts", async () => {
  const upstreamDocs = await createMockUpstream({
    supportedVersions: ["2025-03-26"],
    capabilities: { tools: {}, resources: {}, prompts: {} },
    tools: [
      { name: "tool_a", description: "Tool A", inputSchema: { type: "object", properties: {} } },
      { name: "tool_b", description: "Tool B", inputSchema: { type: "object", properties: {} } }
    ],
    resources: [
      { uri: "skill://cloudflare/SKILL.md", name: "Cloudflare Skill", description: "CF guide", mimeType: "text/markdown" }
    ],
    resourceTemplates: [
      { uriTemplate: "skill://{slug}/SKILL.md", name: "Skill Template", mimeType: "text/markdown" }
    ],
    prompts: [
      { name: "audit_worker", description: "Audit Worker", arguments: [{ name: "target", required: true }] }
    ]
  });

  const upstreamToolsOnly = await createMockUpstream({
    supportedVersions: ["2024-11-05"],
    capabilities: { tools: {} },
    tools: [{ name: "ping_tool", description: "Ping", inputSchema: { type: "object", properties: {} } }],
    rejectOptionalWithMethodNotFound: true
  });

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ai-e2e-"));
  const repoRoot = path.resolve(import.meta.dirname, "..");
  for (const entry of ["package.json", "server.js", "dashboard.html", "src"]) {
    fs.cpSync(path.join(repoRoot, entry), path.join(tempDir, entry), { recursive: true });
  }
  if (fs.existsSync(path.join(repoRoot, "node_modules"))) {
    fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(tempDir, "node_modules"));
  }

  const port = 18000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ["server.js"], {
    cwd: tempDir,
    env: { ...process.env, PORT: String(port), ACCESS_KEY: "", DATABASE_URL: "" },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const res = await fetch(`${baseUrl}/health`);
        if (res.ok) { ready = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true, "mcp-ai server should start");

    const conn1 = await fetch(`${baseUrl}/api/mcp/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "cloudflare", url: upstreamDocs.url })
    });
    const conn1Data = await conn1.json();
    assert.equal(conn1.status, 200);
    assert.equal(conn1Data.toolCount, 2);
    assert.equal(conn1Data.resourceCount, 1);
    assert.equal(conn1Data.promptCount, 1);

    const conn2 = await fetch(`${baseUrl}/api/mcp/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "toolsonly", url: upstreamToolsOnly.url })
    });
    const conn2Data = await conn2.json();
    assert.equal(conn2.status, 200);
    assert.equal(conn2Data.toolCount, 1);
    assert.equal(conn2Data.resourceCount, 0);
    assert.equal(conn2Data.promptCount, 0);

    const init = await rpcCall(`${baseUrl}/mcp`, "initialize", { protocolVersion: "2025-03-26", capabilities: {} });
    assert.ok(init.result.capabilities.resources);
    assert.ok(init.result.capabilities.prompts);

    const resListAll = await rpcCall(`${baseUrl}/mcp`, "resources/list");
    assert.equal(resListAll.result.resources.length, 1);
    assert.equal(resListAll.result.resources[0].uri, "skill://cloudflare/SKILL.md");

    const resListFiltered = await rpcCall(`${baseUrl}/mcp/toolsonly`, "resources/list");
    assert.equal(resListFiltered.result.resources.length, 0);

    const tplList = await rpcCall(`${baseUrl}/mcp`, "resources/templates/list");
    assert.equal(tplList.result.resourceTemplates.length, 1);
    assert.equal(tplList.result.resourceTemplates[0].uriTemplate, "skill://{slug}/SKILL.md");

    const readListed = await rpcCall(`${baseUrl}/mcp`, "resources/read", { uri: "skill://cloudflare/SKILL.md" });
    assert.equal(readListed.result.contents[0].text, "# Content for skill://cloudflare/SKILL.md");

    const readTemplated = await rpcCall(`${baseUrl}/mcp`, "resources/read", { uri: "skill://workers/SKILL.md" });
    assert.equal(readTemplated.result.contents[0].text, "# Content for skill://workers/SKILL.md");

    const promptList = await rpcCall(`${baseUrl}/mcp`, "prompts/list");
    assert.equal(promptList.result.prompts.length, 1);
    assert.equal(promptList.result.prompts[0].name, "audit_worker");

    const promptGet = await rpcCall(`${baseUrl}/mcp`, "prompts/get", { name: "audit_worker", arguments: { target: "worker-1" } });
    assert.equal(promptGet.result.messages[0].content.text, "Audit worker-1");
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    await Promise.all([
      new Promise((resolve) => upstreamDocs.server.close(resolve)),
      new Promise((resolve) => upstreamToolsOnly.server.close(resolve))
    ]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
