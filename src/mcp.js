import crypto from "node:crypto";
import {
  mcpServers,
  mcpToolRegistry,
  addDebugLog,
  getStoredServers,
  saveServerToStorage
} from "./store.js";
import {
  isGitHubMcpServer,
  buildBuiltInGitHubTools,
  executeBuiltInGitHubTool
} from "./github-edit.js";

export { mcpServers, mcpToolRegistry, buildBuiltInGitHubTools };

const AUTO_SYNC_TIMEOUT_MS = 10000;
const SYNC_COOLDOWN_MS = 5000;
const inflightSyncs = new Map();
const lastSyncTimes = new Map();
const SUPPORTED_UPSTREAM_VERSIONS = ["2025-03-26", "2024-11-05"];

export const mcpResourceRegistry = new Map();
export const mcpResourceTemplateRegistry = new Map();
export const mcpPromptRegistry = new Map();

export function matchesServerFilter(server, targetFilter = "") {
  const filter = String(targetFilter || "").trim().toLowerCase();
  if (!filter || filter === "all") return true;
  const serverName = String(server?.name || "").trim().toLowerCase();
  const serverId = String(server?.id || "").trim().toLowerCase();
  return serverName === filter || serverId === filter || serverName.includes(filter) || filter.includes(serverName);
}

export async function parseMcpResponse(response) {
  const contentType = response.headers.get("Content-Type") || "";
  const text = await response.text();
  if (contentType.includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      try {
        return JSON.parse(trimmed.slice(5).trim());
      } catch {}
    }
    throw new Error("MCP 服务返回了无法解析的事件流");
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error("MCP 服务返回了无效 JSON");
  }
}

export function sanitizeToolSchema(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return { type: "object", properties: {} };
  return schema;
}

function normalizeTool(serverName, tool) {
  const rawName = String(tool?.name || "").trim();
  if (!rawName) return null;
  const safePrefix = String(serverName || "mcp").toLowerCase().replace(/[^a-z0-9_]/g, "_");
  const safeName = rawName.replace(/[^a-zA-Z0-9_-]/g, "_");
  const key = safeName.startsWith(`${safePrefix}_`) ? safeName : `${safePrefix}_${safeName}`;
  return {
    key,
    rawName,
    description: typeof tool.description === "string" ? tool.description : rawName,
    inputSchema: sanitizeToolSchema(tool.inputSchema),
    enabled: true
  };
}

function attachBuiltInTools(serverName, serverUrl, upstreamTools, previousTools = []) {
  const cleanTools = upstreamTools.filter((tool) => tool && !tool.isBuiltIn);
  if (!isGitHubMcpServer({ name: serverName, url: serverUrl, tools: cleanTools })) return cleanTools;
  const preferences = new Map((previousTools || []).map((tool) => [tool.rawName, tool.enabled !== false]));
  const existingNames = new Set(cleanTools.map((tool) => tool.rawName));
  for (const def of buildBuiltInGitHubTools()) {
    if (existingNames.has(def.name)) continue;
    const normalized = normalizeTool(serverName, def);
    if (!normalized) continue;
    normalized.isBuiltIn = true;
    if (preferences.has(normalized.rawName)) normalized.enabled = preferences.get(normalized.rawName);
    cleanTools.push(normalized);
  }
  return cleanTools;
}

function normalizeResource(raw) {
  const uri = String(raw?.uri || "").trim();
  if (!uri) return null;
  const item = {
    uri,
    name: String(raw?.name || "").trim() || uri
  };
  if (typeof raw?.description === "string" && raw.description) item.description = raw.description;
  if (typeof raw?.mimeType === "string" && raw.mimeType) item.mimeType = raw.mimeType;
  if (raw?.annotations && typeof raw.annotations === "object" && !Array.isArray(raw.annotations)) {
    item.annotations = raw.annotations;
  }
  return item;
}

function normalizeResourceTemplate(raw) {
  const uriTemplate = String(raw?.uriTemplate || "").trim();
  if (!uriTemplate) return null;
  const item = {
    uriTemplate,
    name: String(raw?.name || "").trim() || uriTemplate
  };
  if (typeof raw?.description === "string" && raw.description) item.description = raw.description;
  if (typeof raw?.mimeType === "string" && raw.mimeType) item.mimeType = raw.mimeType;
  if (raw?.annotations && typeof raw.annotations === "object" && !Array.isArray(raw.annotations)) {
    item.annotations = raw.annotations;
  }
  return item;
}

function normalizePrompt(serverName, raw) {
  const rawName = String(raw?.name || "").trim();
  if (!rawName) return null;
  const safePrefix = String(serverName || "mcp").toLowerCase().replace(/[^a-z0-9_]/g, "_");
  const safeName = rawName.replace(/[^a-zA-Z0-9_-]/g, "_");
  const key = safeName.startsWith(`${safePrefix}_`) ? safeName : `${safePrefix}_${safeName}`;
  const item = {
    key,
    rawName,
    name: rawName
  };
  if (typeof raw?.description === "string" && raw.description) item.description = raw.description;
  if (Array.isArray(raw?.arguments)) {
    item.arguments = raw.arguments
      .filter((arg) => arg && typeof arg.name === "string" && arg.name.trim())
      .map((arg) => ({
        name: arg.name.trim(),
        ...(typeof arg.description === "string" && arg.description ? { description: arg.description } : {}),
        required: Boolean(arg.required)
      }));
  }
  return item;
}

function registerServer(server) {
  if (server.status !== "active") return;
  for (const tool of server.tools || []) {
    if (tool.enabled === false) continue;
    const registryItem = {
      serverId: server.id,
      serverName: server.name,
      rawName: tool.rawName,
      isBuiltIn: Boolean(tool.isBuiltIn),
      postEndpoint: server.postEndpoint,
      headers: server.headers,
      serverTools: server.tools
    };
    mcpToolRegistry.set(tool.key, registryItem);
    if (!mcpToolRegistry.has(tool.rawName)) mcpToolRegistry.set(tool.rawName, registryItem);
  }
  for (const resource of server.resources || []) {
    if (!resource?.uri || mcpResourceRegistry.has(resource.uri)) continue;
    mcpResourceRegistry.set(resource.uri, {
      ...resource,
      serverId: server.id,
      serverName: server.name
    });
  }
  for (const template of server.resourceTemplates || []) {
    if (!template?.uriTemplate || mcpResourceTemplateRegistry.has(template.uriTemplate)) continue;
    mcpResourceTemplateRegistry.set(template.uriTemplate, {
      ...template,
      serverId: server.id,
      serverName: server.name
    });
  }
  for (const prompt of server.prompts || []) {
    if (!prompt?.key) continue;
    const promptItem = {
      ...prompt,
      serverId: server.id,
      serverName: server.name
    };
    mcpPromptRegistry.set(prompt.key, promptItem);
    if (!mcpPromptRegistry.has(prompt.rawName)) mcpPromptRegistry.set(prompt.rawName, promptItem);
  }
}

export function rebuildMcpToolRegistry() {
  mcpToolRegistry.clear();
  mcpResourceRegistry.clear();
  mcpResourceTemplateRegistry.clear();
  mcpPromptRegistry.clear();
  for (const server of mcpServers.values()) registerServer(server);
}

async function postMcpRpc(endpoint, headers, method, params = {}, timeoutMs = 20000) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) {
    const text = await response.text();
    const error = new Error(`MCP HTTP ${response.status} (${method}): ${text.slice(0, 300)}`);
    error.status = response.status;
    throw error;
  }
  const data = await parseMcpResponse(response);
  if (data.error) {
    const error = new Error(data.error.message || `MCP ${method} 请求失败`);
    error.rpcCode = data.error.code;
    throw error;
  }
  return data.result !== undefined ? data.result : {};
}

async function fetchPaginatedMcpList(endpoint, headers, method, arrayKey, timeoutMs = 20000) {
  const items = [];
  let cursor;
  const seenCursors = new Set();
  while (true) {
    const params = cursor ? { cursor } : {};
    const result = await postMcpRpc(endpoint, headers, method, params, timeoutMs);
    const page = Array.isArray(result?.[arrayKey]) ? result[arrayKey] : null;
    if (!page) {
      const error = new Error(`MCP ${method} 响应缺少 ${arrayKey}`);
      error.rpcCode = -32602;
      throw error;
    }
    items.push(...page);
    const nextCursor = typeof result?.nextCursor === "string" ? result.nextCursor : "";
    if (!nextCursor) break;
    if (seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return items;
}

function isOptionalMethodUnsupported(error, hasCapability) {
  if (!hasCapability) return true;
  if (error?.rpcCode === -32601 || error?.rpcCode === -32602) return true;
  if ([400, 404, 405].includes(error?.status)) return true;
  return /method not found|not implemented|unsupported/i.test(String(error?.message || ""));
}

async function fetchOptionalMcpList(endpoint, headers, method, arrayKey, hasCapability, timeoutMs = 20000) {
  try {
    return await fetchPaginatedMcpList(endpoint, headers, method, arrayKey, timeoutMs);
  } catch (error) {
    if (isOptionalMethodUnsupported(error, hasCapability)) return [];
    addDebugLog("ERROR", `获取上游 ${method} 失败，已回退为空列表: ${error?.message || error}`);
    return [];
  }
}

async function connectRemote({
  id = crypto.randomUUID(),
  name,
  url,
  token,
  previousTools = [],
  status = "active",
  timeoutMs = 20000,
  persist = true,
  log = true
}) {
  const cleanName = String(name || "").trim();
  const cleanUrl = String(url || "").trim().replace(/\/+$/, "");
  if (!cleanName || !cleanUrl) throw new Error("名称与 MCP 服务地址不能为空");
  let parsedUrl;
  try {
    parsedUrl = new URL(cleanUrl);
  } catch {
    throw new Error("MCP 服务地址格式无效");
  }
  if (!["http:", "https:"].includes(parsedUrl.protocol)) throw new Error("MCP 服务地址必须使用 HTTP 或 HTTPS");

  const baseHeaders = {
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    "User-Agent": "mcp-ai/1.0.0"
  };
  const normalizedToken = String(token || "").trim();
  if (normalizedToken) baseHeaders.Authorization = /^Bearer\s/i.test(normalizedToken) ? normalizedToken : `Bearer ${normalizedToken}`;

  let headers = null;
  let initData = null;
  let lastInitError = null;
  for (const candidateVersion of SUPPORTED_UPSTREAM_VERSIONS) {
    try {
      const initResponse = await fetch(cleanUrl, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: candidateVersion, capabilities: {}, clientInfo: { name: "mcp-ai", version: "1.0.0" } }
        }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!initResponse.ok) {
        const text = await initResponse.text();
        const error = new Error(`MCP 初始化失败 (${initResponse.status}): ${text.slice(0, 300)}`);
        error.status = initResponse.status;
        throw error;
      }
      const parsed = await parseMcpResponse(initResponse);
      if (parsed.error) throw new Error(parsed.error.message || "MCP 初始化失败");
      initData = parsed;
      const sessionId = initResponse.headers.get("MCP-Session-Id") || "";
      const protocolVersion = parsed.result?.protocolVersion || candidateVersion;
      headers = { ...baseHeaders, "MCP-Protocol-Version": protocolVersion };
      if (sessionId) headers["MCP-Session-Id"] = sessionId;
      break;
    } catch (error) {
      lastInitError = error;
      if (error?.status === 401 || error?.status === 403) throw error;
    }
  }
  if (!headers || !initData) {
    throw lastInitError || new Error("MCP 初始化失败");
  }

  await fetch(cleanUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    signal: AbortSignal.timeout(timeoutMs)
  }).catch(() => {});

  const upstreamCapabilities = initData.result?.capabilities && typeof initData.result.capabilities === "object"
    ? initData.result.capabilities
    : {};
  const hasResourcesCap = Boolean(upstreamCapabilities.resources);
  const hasPromptsCap = Boolean(upstreamCapabilities.prompts);

  const [rawTools, rawResources, rawResourceTemplates, rawPrompts] = await Promise.all([
    fetchPaginatedMcpList(cleanUrl, headers, "tools/list", "tools", timeoutMs).catch((error) => {
      throw new Error(error?.message?.startsWith("MCP HTTP") ? error.message.replace(" (tools/list)", "") : `获取 MCP 工具列表失败: ${error?.message || error}`);
    }),
    fetchOptionalMcpList(cleanUrl, headers, "resources/list", "resources", hasResourcesCap, timeoutMs),
    fetchOptionalMcpList(cleanUrl, headers, "resources/templates/list", "resourceTemplates", hasResourcesCap, timeoutMs),
    fetchOptionalMcpList(cleanUrl, headers, "prompts/list", "prompts", hasPromptsCap, timeoutMs)
  ]);

  const preferences = new Map((previousTools || []).map((tool) => [tool.rawName, tool.enabled !== false]));
  const upstreamTools = rawTools
    .map((tool) => {
      const normalized = normalizeTool(cleanName, tool);
      if (normalized && preferences.has(normalized.rawName)) normalized.enabled = preferences.get(normalized.rawName);
      return normalized;
    })
    .filter(Boolean);
  const resources = rawResources.map(normalizeResource).filter(Boolean);
  const resourceTemplates = rawResourceTemplates.map(normalizeResourceTemplate).filter(Boolean);
  const prompts = rawPrompts.map((prompt) => normalizePrompt(cleanName, prompt)).filter(Boolean);

  if (upstreamTools.length === 0 && resources.length === 0 && resourceTemplates.length === 0 && prompts.length === 0) {
    throw new Error("该 MCP 服务未返回任何工具、资源或模板，请检查认证权限或服务地址。");
  }

  const tools = attachBuiltInTools(cleanName, cleanUrl, upstreamTools, previousTools);

  const server = {
    id,
    name: cleanName,
    url: cleanUrl,
    status,
    postEndpoint: cleanUrl,
    headers,
    toolCount: tools.length,
    tools,
    resourceCount: resources.length,
    resources,
    resourceTemplates,
    promptCount: prompts.length,
    prompts
  };
  lastSyncTimes.set(id, Date.now());
  if (persist) {
    mcpServers.set(id, server);
    rebuildMcpToolRegistry();
    await saveServerToStorage();
  }
  if (log) {
    addDebugLog("MCP_SERVER", `MCP 服务已连接: ${cleanName}`, {
      serverId: id,
      url: cleanUrl,
      toolCount: tools.length,
      resourceCount: resources.length,
      promptCount: prompts.length
    });
  }
  return server;
}

export async function connectToMcpServer(config) {
  return connectRemote(config || {});
}

export async function updateMcpServer({ id, name, url, token }) {
  const existing = mcpServers.get(id);
  if (!existing) throw new Error("未找到要更新的 MCP 服务");
  const oldToken = existing.headers?.Authorization || "";
  const updated = await connectRemote({
    id,
    name: String(name || "").trim() || existing.name,
    url: String(url || "").trim() || existing.url,
    token: String(token || "").trim() || oldToken,
    previousTools: existing.tools,
    status: existing.status
  });
  addDebugLog("MCP_SERVER", `MCP 服务配置已更新: ${updated.name}`, { serverId: id, url: updated.url, toolCount: updated.toolCount });
  return updated;
}

function getServerCapabilitySignature(server) {
  return JSON.stringify({
    tools: (Array.isArray(server?.tools) ? server.tools : []).map(({ key, rawName, description, inputSchema }) => ({
      key, rawName, description, inputSchema
    })),
    resources: Array.isArray(server?.resources) ? server.resources : [],
    resourceTemplates: Array.isArray(server?.resourceTemplates) ? server.resourceTemplates : [],
    prompts: Array.isArray(server?.prompts) ? server.prompts : []
  });
}

async function syncSingleServer(server, { force = false } = {}) {
  const hasLegacyMissingLists = !Array.isArray(server?.resources) || !Array.isArray(server?.prompts);
  if (!force && !hasLegacyMissingLists && Date.now() - (lastSyncTimes.get(server.id) || 0) < SYNC_COOLDOWN_MS) {
    return false;
  }
  const existingTask = inflightSyncs.get(server.id);
  if (existingTask) return existingTask;

  const task = (async () => {
    const previousTools = Array.isArray(server.tools) ? server.tools : [];
    const previousSignature = getServerCapabilitySignature(server);
    try {
      const refreshed = await connectRemote({
        id: server.id,
        name: server.name,
        url: server.url,
        token: server.headers?.Authorization || "",
        previousTools,
        status: server.status,
        timeoutMs: AUTO_SYNC_TIMEOUT_MS,
        persist: false,
        log: false
      });
      const current = mcpServers.get(server.id);
      if (!current) return false;
      refreshed.status = current.status;
      mcpServers.set(server.id, refreshed);

      const nextSignature = getServerCapabilitySignature(refreshed);
      if (previousSignature !== nextSignature) {
        addDebugLog("MCP_SERVER", `已自动同步最新能力: ${refreshed.name} (工具 ${refreshed.toolCount} · 资源 ${refreshed.resourceCount} · 模板 ${refreshed.promptCount})`, {
          serverId: refreshed.id,
          url: refreshed.url,
          toolCount: refreshed.toolCount,
          resourceCount: refreshed.resourceCount,
          promptCount: refreshed.promptCount
        });
      }
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addDebugLog("ERROR", `自动拉取 MCP 能力失败，继续使用缓存 [${server.name}]: ${message}`, {
        serverId: server.id,
        url: server.url
      });
      return false;
    } finally {
      inflightSyncs.delete(server.id);
    }
  })();

  inflightSyncs.set(server.id, task);
  return task;
}

export async function syncMcpServers(targetFilter = "", options = {}) {
  const candidates = Array.from(mcpServers.values()).filter(
    (server) => server.status === "active" && matchesServerFilter(server, targetFilter)
  );
  if (candidates.length === 0) return;
  const results = await Promise.all(candidates.map((server) => syncSingleServer(server, options)));
  if (results.some(Boolean)) {
    rebuildMcpToolRegistry();
    await saveServerToStorage();
  }
}

export function extractMcpResultContent(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content.map((block) => {
    if (typeof block?.text === "string") return block.text;
    if (block?.resource?.text) return block.resource.text;
    if (block?.type === "image") return "[image content]";
    return "";
  }).filter(Boolean).join("\n\n");
}

function parseRetryAfter(text) {
  const match = String(text || "").match(/(?:retry after|wait)\s+(\d+)\s*(?:s|seconds?)/i);
  if (match) {
    const seconds = Number(match[1]);
    if (seconds > 0 && seconds <= 120) return seconds;
  }
  return /rate limit exceeded|secondary rate limit|too many requests/i.test(String(text || "")) ? 35 : 0;
}

async function invokeUpstreamRpc(server, method, params, timeoutMs = 120000) {
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    const response = await fetch(server.postEndpoint, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) {
      const text = await response.text();
      const wait = parseRetryAfter(text);
      if (wait && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, (wait + 1) * 1000));
        continue;
      }
      const error = new Error(`MCP HTTP ${response.status}: ${text.slice(0, 300)}`);
      error.status = response.status;
      throw error;
    }
    const data = await parseMcpResponse(response);
    if (data.error) {
      const text = data.error.message || JSON.stringify(data.error);
      const wait = parseRetryAfter(text);
      if (wait && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, (wait + 1) * 1000));
        continue;
      }
      const error = new Error(text);
      error.rpcCode = data.error.code;
      throw error;
    }
    const result = data.result !== undefined ? data.result : data;
    const wait = result?.isError ? parseRetryAfter(extractMcpResultContent(result)) : 0;
    if (wait && attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, (wait + 1) * 1000));
      continue;
    }
    return result;
  }
  throw new Error(`MCP ${method} 调用失败`);
}

async function invokeRemoteTool(server, rawName, args) {
  return invokeUpstreamRpc(server, "tools/call", { name: rawName, arguments: args });
}

export function getExportedMcpResources(targetFilter = "") {
  const resources = [];
  const seenUris = new Set();
  for (const server of mcpServers.values()) {
    if (server.status !== "active" || !Array.isArray(server.resources)) continue;
    if (!matchesServerFilter(server, targetFilter)) continue;
    for (const resource of server.resources) {
      if (!resource?.uri || seenUris.has(resource.uri)) continue;
      seenUris.add(resource.uri);
      resources.push({
        ...resource,
        serverId: server.id,
        serverName: server.name
      });
    }
  }
  return resources;
}

export function getExportedMcpResourceTemplates(targetFilter = "") {
  const templates = [];
  const seenTemplates = new Set();
  for (const server of mcpServers.values()) {
    if (server.status !== "active" || !Array.isArray(server.resourceTemplates)) continue;
    if (!matchesServerFilter(server, targetFilter)) continue;
    for (const template of server.resourceTemplates) {
      if (!template?.uriTemplate || seenTemplates.has(template.uriTemplate)) continue;
      seenTemplates.add(template.uriTemplate);
      templates.push({
        ...template,
        serverId: server.id,
        serverName: server.name
      });
    }
  }
  return templates;
}

export function getExportedMcpPrompts(targetFilter = "") {
  const prompts = [];
  const seenNames = new Set();
  for (const server of mcpServers.values()) {
    if (server.status !== "active" || !Array.isArray(server.prompts)) continue;
    if (!matchesServerFilter(server, targetFilter)) continue;
    for (const prompt of server.prompts) {
      if (!prompt?.key) continue;
      let name = prompt.rawName || prompt.key;
      if (seenNames.has(name)) name = prompt.key;
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      prompts.push({
        name,
        rawName: prompt.rawName || name,
        key: prompt.key,
        ...(prompt.description ? { description: prompt.description } : {}),
        ...(Array.isArray(prompt.arguments) ? { arguments: prompt.arguments } : {}),
        serverId: server.id,
        serverName: server.name
      });
    }
  }
  return prompts;
}

function uriMatchesTemplate(uri, uriTemplate) {
  const prefix = String(uriTemplate || "").split("{")[0];
  return Boolean(prefix) && uri.startsWith(prefix);
}

export async function readMcpResource(uri, targetFilter = "") {
  const cleanUri = String(uri || "").trim();
  if (!cleanUri) {
    const error = new Error("缺少资源 URI");
    error.rpcCode = -32602;
    throw error;
  }
  const exported = getExportedMcpResources(targetFilter).find((item) => item.uri === cleanUri);
  let candidates = [];
  if (exported) {
    const server = mcpServers.get(exported.serverId);
    if (server) candidates = [server];
  } else {
    const activeMatching = Array.from(mcpServers.values()).filter(
      (server) => server.status === "active" && matchesServerFilter(server, targetFilter)
    );
    const templateMatches = activeMatching.filter((server) =>
      (server.resourceTemplates || []).some((tpl) => uriMatchesTemplate(cleanUri, tpl.uriTemplate))
    );
    candidates = templateMatches.length > 0
      ? templateMatches
      : activeMatching.filter((server) => (server.resourceTemplates || []).length > 0);
  }
  if (candidates.length === 0) {
    const error = new Error(`未找到 MCP 资源：${cleanUri}`);
    error.rpcCode = -32002;
    throw error;
  }

  const startTime = Date.now();
  let lastError = null;
  for (const server of candidates) {
    try {
      const result = await invokeUpstreamRpc(server, "resources/read", { uri: cleanUri }, 30000);
      addDebugLog("MCP_RESOURCE", `读取 MCP 资源 [${cleanUri}] (${server.name}) - ${Date.now() - startTime}ms`, {
        uri: cleanUri,
        serverId: server.id,
        contentBlocks: Array.isArray(result?.contents) ? result.contents.length : 0
      });
      return result;
    } catch (error) {
      lastError = error;
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError || "读取失败");
  addDebugLog("ERROR", `读取 MCP 资源 [${cleanUri}] 失败 - ${Date.now() - startTime}ms`, { uri: cleanUri, error: message });
  throw lastError || new Error(`未找到 MCP 资源：${cleanUri}`);
}

export async function getMcpPrompt(name, args = {}, targetFilter = "") {
  const requestedName = String(name || "").trim();
  if (!requestedName) {
    const error = new Error("缺少提示词模板名称");
    error.rpcCode = -32602;
    throw error;
  }
  const prompt = getExportedMcpPrompts(targetFilter).find(
    (item) => item.name === requestedName || item.rawName === requestedName || item.key === requestedName
  );
  const server = prompt ? mcpServers.get(prompt.serverId) : null;
  if (!prompt || !server) {
    const error = new Error(`未找到 MCP 提示词模板：${requestedName}`);
    error.rpcCode = -32602;
    throw error;
  }
  const normalizedArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const startTime = Date.now();
  try {
    const result = await invokeUpstreamRpc(server, "prompts/get", { name: prompt.rawName, arguments: normalizedArgs }, 30000);
    addDebugLog("MCP_PROMPT", `获取 MCP 模板 [${prompt.rawName}] (${server.name}) - ${Date.now() - startTime}ms`, {
      prompt: prompt.rawName,
      serverId: server.id,
      messageCount: Array.isArray(result?.messages) ? result.messages.length : 0
    });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    addDebugLog("ERROR", `获取 MCP 模板 [${prompt.rawName}] 失败 - ${Date.now() - startTime}ms`, {
      prompt: prompt.rawName,
      error: message
    });
    throw error;
  }
}

export async function callMcpTool(toolKey, args) {
  const info = mcpToolRegistry.get(toolKey) || Array.from(mcpToolRegistry.entries())
    .find(([key]) => key.toLowerCase() === String(toolKey).toLowerCase())?.[1];
  if (!info) throw new Error(`未找到工具：${toolKey}`);
  const startTime = Date.now();
  try {
    const result = info.isBuiltIn
      ? await executeBuiltInGitHubTool({
          rawName: info.rawName,
          args,
          headers: info.headers,
          serverTools: info.serverTools,
          invokeUpstream: (rawName, toolArgs) => invokeRemoteTool(info, rawName, toolArgs)
        })
      : await invokeRemoteTool(info, info.rawName, args);
    addDebugLog(result?.isError ? "ERROR" : "TOOL", `MCP 工具 [${info.rawName}] ${result?.isError ? "返回错误" : "调用完成"} - ${Date.now() - startTime}ms`, {
      arguments: args,
      outputPreview: extractMcpResultContent(result).slice(0, 500)
    });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    addDebugLog("ERROR", `MCP 工具 [${info.rawName}] 调用失败 - ${Date.now() - startTime}ms`, { arguments: args, error: message });
    throw error;
  }
}

export async function callStandaloneGitHubTool(rawName, args) {
  const startTime = Date.now();
  try {
    const result = await executeBuiltInGitHubTool({ rawName, args });
    addDebugLog(result?.isError ? "ERROR" : "TOOL", `内置工具 [${rawName}] ${result?.isError ? "返回错误" : "调用完成"} - ${Date.now() - startTime}ms`, {
      arguments: args,
      outputPreview: extractMcpResultContent(result).slice(0, 500)
    });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    addDebugLog("ERROR", `内置工具 [${rawName}] 调用失败 - ${Date.now() - startTime}ms`, { arguments: args, error: message });
    throw error;
  }
}

export async function loadMcpServersFromStorage() {
  const storedServers = await getStoredServers();
  let changed = false;
  for (const stored of storedServers) {
    if (!stored || !stored.id || !stored.url || !Array.isArray(stored.tools)) continue;
    const baseTools = stored.tools.filter((tool) => tool && !tool.isVirtual && !tool.isBuiltIn && tool.rawName !== "edit_file");
    if (baseTools.length !== stored.tools.filter((t) => t && !t.isBuiltIn).length) changed = true;
    for (const tool of baseTools) {
      if (typeof tool.enabled !== "boolean") tool.enabled = true;
      delete tool.isVirtual;
      delete tool.openAiTool;
      delete tool.status;
      delete tool.statusMessage;
    }
    const headers = stored.headers && typeof stored.headers === "object" ? stored.headers : { Accept: "application/json, text/event-stream", "Content-Type": "application/json" };
    if (!headers.Authorization && stored.rawToken) {
      headers.Authorization = /^Bearer\s/i.test(stored.rawToken) ? stored.rawToken : `Bearer ${stored.rawToken}`;
      changed = true;
    }
    const name = stored.name || stored.id;
    const tools = attachBuiltInTools(name, stored.url, baseTools, stored.tools);
    if (tools.length !== stored.tools.length) changed = true;
    const resources = Array.isArray(stored.resources) ? stored.resources.map(normalizeResource).filter(Boolean) : undefined;
    const resourceTemplates = Array.isArray(stored.resourceTemplates)
      ? stored.resourceTemplates.map(normalizeResourceTemplate).filter(Boolean)
      : undefined;
    const prompts = Array.isArray(stored.prompts)
      ? stored.prompts.map((prompt) => normalizePrompt(name, prompt)).filter(Boolean)
      : undefined;
    const server = {
      id: stored.id,
      name,
      url: stored.url,
      status: stored.status || "active",
      postEndpoint: stored.postEndpoint || stored.url,
      headers,
      toolCount: tools.length,
      tools,
      ...(resources ? { resourceCount: resources.length, resources } : {}),
      ...(resourceTemplates ? { resourceTemplates } : {}),
      ...(prompts ? { promptCount: prompts.length, prompts } : {})
    };
    delete stored.rawToken;
    mcpServers.set(server.id, server);
  }
  rebuildMcpToolRegistry();
  if (changed) await saveServerToStorage();
}
