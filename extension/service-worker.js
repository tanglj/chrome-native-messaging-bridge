import { DEFAULT_NATIVE_HOSTS, DEFAULT_WEB_ORIGINS, NATIVE_HOST_NAME, PAGE_JWT_CACHE_KEY } from "./config.js";

const nativeHosts = new Map();
const STORAGE_KEY = "nativeHostManager";
const AUTO_CONNECT_KEY = "nativeHostAutoConnect";
const KEEPALIVE_ALARM = "nativeHostKeepalive";
const MINIMAX_GROUP_ID_KEY = "observedMiniMaxGroupId";

// 观察 MiniMax 页面自身发出的 x-group-id 请求头，作为分组 ID 来源。
chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    const header = (details.requestHeaders || []).find(
      (item) => item.name.toLowerCase() === "x-group-id"
    );
    const value = typeof header?.value === "string" ? header.value.trim() : "";
    if (!value) return;
    void chrome.storage.local.set({
      [MINIMAX_GROUP_ID_KEY]: { value, url: details.url, at: Date.now() }
    });
  },
  { urls: ["https://www.minimax.cn/*", "https://platform.minimax.cn/*"] },
  ["requestHeaders"]
);

async function isAutoConnectEnabled() {
  const result = await chrome.storage.local.get(AUTO_CONNECT_KEY);
  return result[AUTO_CONNECT_KEY] !== false;
}

async function setAutoConnectEnabled(value) {
  await chrome.storage.local.set({ [AUTO_CONNECT_KEY]: value });
}

async function ensureConnected() {
  if (!(await isAutoConnectEnabled())) {
    return;
  }
  const status = getHostStatus(NATIVE_HOST_NAME);
  if (status.connected) {
    return;
  }
  try {
    await connectNative(NATIVE_HOST_NAME);
  } catch (error) {
    // 宿主 manifest 缺失等情况：静默失败，保活闹钟会继续重试。
  }
}

// 对账自愈：首次授权时 Chrome 的权限确认框可能关闭 popup，导致 origin 已授权但未入列。
// 这里把 Chrome 已授予但 storage 中缺失的 http/https origin 补进 webOrigins。
async function reconcileGrantedOrigins() {
  const granted = await chrome.permissions.getAll();
  const grantedOrigins = (granted.origins || [])
    .map((pattern) => pattern.replace(/\/\*$/, ""))
    .filter((origin) => {
      try {
        return ["http:", "https:"].includes(new URL(origin).protocol);
      } catch {
        return false;
      }
    });
  if (!grantedOrigins.length) {
    return;
  }
  const state = await getStoredState();
  const current = (state.webOrigins || []).map(normalizeWebOrigin);
  const merged = [...new Set([...current, ...grantedOrigins.map(normalizeWebOrigin)])];
  if (merged.length !== current.length) {
    await chrome.storage.local.set({ [STORAGE_KEY]: { ...state, webOrigins: merged } });
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateNativeHostName(hostName) {
  if (!/^[a-z0-9_]+(\.[a-z0-9_]+)*$/.test(hostName || "")) {
    throw new Error("Invalid native host name.");
  }
}

function normalizeWebOrigin(value) {
  const input = String(value || "").trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`;
  const url = new URL(withScheme);
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only http and https web hosts are supported.");
  }
  return url.origin;
}

function permissionPattern(origin) {
  return `${origin}/*`;
}

async function getStoredState() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  return result[STORAGE_KEY] || {};
}

async function getAllowedWebOrigins() {
  const state = await getStoredState();
  return [...new Set([...(state.webOrigins || []), ...DEFAULT_WEB_ORIGINS].map(normalizeWebOrigin))];
}

async function hasWebOriginPermission(origin) {
  return chrome.permissions.contains({ origins: [permissionPattern(origin)] });
}

async function webOriginStatuses() {
  const origins = await getAllowedWebOrigins();
  const statuses = [];
  for (const origin of origins) {
    statuses.push({
      origin,
      granted: await hasWebOriginPermission(origin)
    });
  }
  return statuses;
}

async function isAllowedUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const origins = await getAllowedWebOrigins();
    return origins.includes(url.origin) && await hasWebOriginPermission(url.origin);
  } catch {
    return false;
  }
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") {
    return undefined;
  }
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) {
      return value;
    }
  }
  return undefined;
}

function sanitizeHeaders(headers) {
  const result = {};
  const allowed = new Set(["accept", "content-type", "x-group-id"]);
  if (!headers || typeof headers !== "object") {
    return result;
  }
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (allowed.has(lower) && typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
}

// 通用 fetch 不接受任意自定义头；只有显式的 jwt 字段才生成固定的鉴权头。
function buildFetchHeaders(headers, jwt) {
  const result = sanitizeHeaders(headers);
  if (typeof jwt === "string" && jwt.trim()) {
    result.Authorization = `Cloud-IDE-JWT ${jwt.trim()}`;
  }
  return result;
}

// 此函数会被序列化后注入目标页面执行，因此必须完全自包含。
function extractJwtFromPageStorage() {
  const looksLikeJwt = (value) => {
    if (typeof value !== "string") return false;
    const parts = value.trim().split(".");
    return parts.length === 3 && parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part));
  };

  const storages = [];
  try { storages.push(window.localStorage); } catch { /* storage may be blocked */ }
  try { storages.push(window.sessionStorage); } catch { /* storage may be blocked */ }

  const candidates = [];
  for (const storage of storages) {
    const keys = [];
    try {
      for (let i = 0; i < storage.length; i += 1) keys.push(storage.key(i));
    } catch { continue; }
    for (const key of keys) {
      let raw;
      try { raw = storage.getItem(key); } catch { continue; }
      if (!raw) continue;
      let value = raw;
      if (/^["']/.test(raw)) {
        try { value = JSON.parse(raw); } catch { /* keep raw */ }
      }
      if (typeof value !== "string") continue;
      const named = /(jwt|token|auth|credential|session)/i.test(key);
      if (looksLikeJwt(value)) {
        candidates.push({ value, score: named ? 3 : 2, key });
      } else if (named && value.length >= 24) {
        candidates.push({ value, score: 1, key });
      }
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].value;
}

// 页面域名只声明在 manifest.json 的 content_scripts.matches 中，这里动态读取，避免两处维护。
function getPageUrlPatterns() {
  const scripts = chrome.runtime.getManifest().content_scripts || [];
  return scripts.flatMap((entry) => entry.matches || []);
}

// pageUrl 属于页面上下文站点，按 manifest 声明的 matches 校验，而非 fetch 目标白名单。
function isAllowedPageUrl(rawUrl) {
  try {
    const origin = new URL(rawUrl).origin;
    return getPageUrlPatterns().some((pattern) => new URL(pattern).origin === origin);
  } catch {
    return false;
  }
}

async function readJwtFromTab(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: extractJwtFromPageStorage
  });
  const jwt = results?.[0]?.result;
  return typeof jwt === "string" && jwt.trim() ? jwt.trim() : null;
}

// 此函数会被序列化后注入目标页面执行，必须完全自包含。
// 只读取调用方显式列出的键，避免把整个页面存储暴露给本地 RPC 调用方。
function extractPageStorage(keys) {
  const result = {};
  const storages = [];
  try { storages.push(["local", window.localStorage]); } catch { /* storage may be blocked */ }
  try { storages.push(["session", window.sessionStorage]); } catch { /* storage may be blocked */ }
  for (const [scope, storage] of storages) {
    for (const key of keys) {
      let raw;
      try { raw = storage.getItem(key); } catch { continue; }
      if (raw === null || raw === undefined) continue;
      let value = raw;
      if (/^["']/.test(raw)) {
        try { value = JSON.parse(raw); } catch { /* keep raw */ }
      }
      result[`${scope}:${key}`] = typeof value === "string" ? value : String(value);
    }
  }
  return result;
}

async function readPageStorage(tabId, keys) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: extractPageStorage,
    args: [keys]
  });
  return results?.[0]?.result || {};
}

async function getPageStorage(request) {
  const url = request.url || "https://www.minimax.cn/";
  if (!isAllowedPageUrl(url)) {
    throw new Error(`Page URL is not allowed: ${url}`);
  }
  const keys = Array.isArray(request.keys)
    ? request.keys.slice(0, 20).map(String).filter(Boolean)
    : [];
  if (!keys.length) {
    throw new Error("No storage keys requested.");
  }
  const tab = await ensurePageTab(url);
  return readPageStorage(tab.id, keys);
}

async function getObservedMiniMaxGroupId() {
  const result = await chrome.storage.local.get(MINIMAX_GROUP_ID_KEY);
  const entry = result?.[MINIMAX_GROUP_ID_KEY];
  return typeof entry?.value === "string" && entry.value.trim() ? entry.value.trim() : null;
}

// 分组 ID 由 MiniMax 页面自己发请求时带上；若尚未观测到，打开页面等待一次。
async function getMiniMaxGroupId(request) {
  let value = await getObservedMiniMaxGroupId();
  if (value) return { groupId: value };

  const url = request?.url || "https://platform.minimax.cn/console/home";
  if (!isAllowedPageUrl(url)) {
    throw new Error(`Page URL is not allowed: ${url}`);
  }
  await ensurePageTab(url);
  for (let i = 0; i < 20; i += 1) {
    await sleep(500);
    value = await getObservedMiniMaxGroupId();
    if (value) return { groupId: value };
  }
  return { groupId: null };
}

async function clearObservedMiniMaxGroupId() {
  await chrome.storage.local.remove(MINIMAX_GROUP_ID_KEY);
  return { cleared: true };
}

// 只返回键名，用于定位分组 ID 存放在哪个键，不暴露页面存储内容。
function extractPageStorageKeys() {
  const keys = new Set();
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      keys.add(`local:${window.localStorage.key(i)}`);
    }
  } catch { /* storage may be blocked */ }
  try {
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      keys.add(`session:${window.sessionStorage.key(i)}`);
    }
  } catch { /* storage may be blocked */ }
  return [...keys].sort();
}

async function listPageStorageKeys(request) {
  const url = request.url || "https://www.minimax.cn/";
  if (!isAllowedPageUrl(url)) {
    throw new Error(`Page URL is not allowed: ${url}`);
  }
  const tab = await ensurePageTab(url);
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: extractPageStorageKeys
  });
  return results?.[0]?.result || [];
}

// 读取调用方显式列出的页面全局变量，用于页面内存态鉴权信息。
function extractPageGlobals(names) {
  const result = {};
  for (const name of names) {
    try {
      const value = window[name];
      if (value === undefined || value === null) continue;
      if (["string", "number", "boolean"].includes(typeof value)) {
        result[name] = String(value);
      } else {
        result[name] = JSON.stringify(value);
      }
    } catch { continue; }
  }
  return result;
}

async function getPageGlobals(request) {
  const url = request.url || "https://www.minimax.cn/";
  if (!isAllowedPageUrl(url)) {
    throw new Error(`Page URL is not allowed: ${url}`);
  }
  const names = Array.isArray(request.names)
    ? request.names.slice(0, 20).map(String).filter(Boolean)
    : [];
  if (!names.length) {
    throw new Error("No global names requested.");
  }
  const tab = await ensurePageTab(url);
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: extractPageGlobals,
    args: [names]
  });
  return results?.[0]?.result || {};
}

async function readJwtFromOpenTabs() {
  for (const pattern of getPageUrlPatterns()) {
    if (!await chrome.permissions.contains({ origins: [pattern] })) continue;
    const tabs = await chrome.tabs.query({ url: pattern });
    for (const tab of tabs) {
      try {
        const jwt = await readJwtFromTab(tab.id);
        if (jwt) return jwt;
      } catch {
        // 标签页可能跳转或受限，继续尝试其他页面。
      }
    }
  }
  return null;
}

async function cacheJwt(jwt) {
  await chrome.storage.local.set({ [PAGE_JWT_CACHE_KEY]: { jwt, updatedAt: Date.now() } });
}

async function getCachedJwt() {
  const result = await chrome.storage.local.get(PAGE_JWT_CACHE_KEY);
  const entry = result?.[PAGE_JWT_CACHE_KEY];
  return typeof entry?.jwt === "string" && entry.jwt.trim() ? entry.jwt.trim() : null;
}

async function syncJwtFromTab(tabId) {
  try {
    const jwt = await readJwtFromTab(tabId);
    if (jwt) await cacheJwt(jwt);
  } catch {
    // 页面尚未加载完成或不可注入时保留上一次缓存。
  }
}

async function findPageJwt() {
  const live = await readJwtFromOpenTabs();
  if (live) {
    await cacheJwt(live);
    return live;
  }
  const cached = await getCachedJwt();
  if (cached) return cached;
  throw new Error("尚未获取页面 JWT。请打开并登录目标站点一次，插件会自动同步。");
}

async function listPageTabs() {
  const result = [];
  for (const pattern of getPageUrlPatterns()) {
    if (!await chrome.permissions.contains({ origins: [pattern] })) continue;
    result.push(...await chrome.tabs.query({ url: pattern }));
  }
  return result;
}

// 若没有可用的目标站点标签页，自动在后台创建一个，用户无需手动保持页面打开。
// 指定 pageUrl 时优先复用/打开该精确页面（含 hash），否则退回原有规则。
async function ensurePageTab(pageUrl) {
  if (pageUrl && isAllowedPageUrl(pageUrl)) {
    const base = pageUrl.split("#")[0];
    const tabs = await listPageTabs();
    const found = tabs.find((t) => t.url && t.url.split("#")[0] === base);
    if (found) return found;
    const tab = await chrome.tabs.create({ url: pageUrl, active: false });
    await waitForTabLoad(tab);
    return tab;
  }

  const existing = await listPageTabs();
  if (existing.length) return existing[0];

  const firstPattern = getPageUrlPatterns()[0];
  if (!firstPattern) {
    throw new Error("未配置页面上下文站点，请检查 manifest.json 的 content_scripts.matches。");
  }
  const tab = await chrome.tabs.create({ url: firstPattern.replace(/\/\*$/, "/"), active: false });
  await waitForTabLoad(tab);
  return tab;
}

async function waitForTabLoad(tab) {
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("等待目标页面加载超时。"));
    }, 15000);
    const listener = (tabId, changeInfo) => {
      if (tabId === tab.id && changeInfo.status === "complete") {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
  await sleep(800);
}

// 在已登录的目标站点标签页页面上下文里发起 fetch，使 Origin/Referer/UA/Cookie 全部来自真实页面。
async function pageFetchInContext(request) {
  if (!await isAllowedUrl(request.url)) {
    throw new Error(`URL is not allowed: ${request.url}`);
  }
  const method = (request.method || "GET").toUpperCase();
  if (!["GET", "POST"].includes(method)) {
    throw new Error(`HTTP method is not allowed: ${method}`);
  }
  const tab = await ensurePageTab(request.pageUrl);
  let jwt = null;
  try {
    jwt = await readJwtFromTab(tab.id);
  } catch {
    // 当前标签页不可注入时回退到通用查找（含缓存）。
  }
  jwt = jwt || await findPageJwt();
  const headers = buildFetchHeaders(request.headers, jwt);
  const args = [{
    url: request.url,
    method,
    headers,
    body: method === "GET" ? undefined : request.body
  }];

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: async (options) => {
        try {
          const response = await fetch(options.url, {
            method: options.method,
            headers: options.headers,
            body: options.body,
            credentials: "include"
          });
          const text = await response.text();
          return {
            status: response.status,
            redirected: response.redirected,
            url: response.url,
            location: response.headers.get("location") || "",
            contentType: response.headers.get("content-type") || "",
            body: text
          };
        } catch (error) {
          return { error: String(error?.message || error) };
        }
      },
      args
    });
    const result = results?.[0]?.result;
    if (result && !result.error) return result;
    throw new Error(result?.error || "页面上下文请求失败。");
  } catch (error) {
    throw new Error(`页面上下文请求失败：${String(error?.message || error)}`);
  }
}

async function getCookieHeader(url) {
  if (!await isAllowedUrl(url)) {
    throw new Error(`URL is not allowed: ${url}`);
  }
  // getAll({ url }) 已按 URL 返回适用的 Cookie（含 Domain 级 Cookie），不额外扩大域名范围。
  const cookies = await chrome.cookies.getAll({ url });
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

async function browserFetch(request) {
  const url = request.url;
  if (!await isAllowedUrl(url)) {
    throw new Error(`URL is not allowed: ${url}`);
  }

  const method = (request.method || "GET").toUpperCase();
  if (!["GET", "POST"].includes(method)) {
    throw new Error(`HTTP method is not allowed: ${method}`);
  }

  const response = await fetch(url, {
    method,
    headers: buildFetchHeaders(request.headers, request.jwt),
    body: method === "GET" ? undefined : request.body,
    credentials: "include",
    redirect: "manual"
  });

  const text = await response.text();
  return {
    status: response.status,
    redirected: response.redirected,
    url: response.url,
    location: response.headers.get("location") || "",
    contentType: response.headers.get("content-type") || "",
    body: text
  };
}

async function handleHostRequest(message) {
  if (!message || typeof message !== "object") {
    throw new Error("Invalid message.");
  }
  switch (message.type) {
    case "ping":
      return { pong: true, time: new Date().toISOString() };
    case "fetch":
      return browserFetch(message);
    case "fetchWithJwt":
      return pageFetchInContext(message);
    case "getCookieHeader":
      return { cookieHeader: await getCookieHeader(message.url) };
    case "getPageStorage":
      return getPageStorage(message);
    case "listPageStorageKeys":
      return listPageStorageKeys(message);
    case "getPageGlobals":
      return getPageGlobals(message);
    case "getMiniMaxGroupId":
      return getMiniMaxGroupId(message);
    case "clearObservedMiniMaxGroupId":
      return clearObservedMiniMaxGroupId();
    default:
      throw new Error(`Unsupported message type: ${message.type}`);
  }
}

function isBridgeRequest(message) {
  return Boolean(
    message &&
    typeof message === "object" &&
    typeof message.type === "string" &&
    [
      "ping", "fetch", "fetchWithJwt", "getCookieHeader", "getPageStorage",
      "listPageStorageKeys", "getPageGlobals", "getMiniMaxGroupId",
      "clearObservedMiniMaxGroupId"
    ].includes(message.type) &&
    !("ok" in message)
  );
}

function getHostStatus(hostName) {
  const entry = nativeHosts.get(hostName);
  return {
    hostName,
    connected: Boolean(entry?.connected && entry?.port),
    error: entry?.error || "",
    lastMessage: entry?.lastMessage || null
  };
}

function listHostStatuses() {
  const names = new Set([...DEFAULT_NATIVE_HOSTS, ...nativeHosts.keys()]);
  return [...names].sort().map(getHostStatus);
}

function postToNative(hostName, payload) {
  const entry = nativeHosts.get(hostName);
  if (!entry?.port) {
    throw new Error(`Native host is not connected: ${hostName}`);
  }
  entry.port.postMessage(payload);
}

async function connectNative(hostName = NATIVE_HOST_NAME) {
  validateNativeHostName(hostName);
  await setAutoConnectEnabled(true);
  const existing = nativeHosts.get(hostName);
  if (existing?.port) {
    return getHostStatus(hostName);
  }

  const entry = {
    hostName,
    port: null,
    connected: false,
    error: "",
    lastMessage: null,
    pendingTests: []
  };

  nativeHosts.set(hostName, entry);
  entry.port = chrome.runtime.connectNative(hostName);
  entry.connected = true;

  entry.port.onMessage.addListener(async (message) => {
    const id = message?.id || null;
    try {
      // 只有无 id 的宿主回执才是 testNative 的响应，避免误吞 /rpc 的桥接响应
      const pending = !id ? entry.pendingTests.shift() : null;
      if (pending) {
        clearTimeout(pending.timeout);
        entry.lastMessage = message;
        pending.resolve(message);
        return;
      }

      if (isBridgeRequest(message)) {
        const result = await handleHostRequest(message);
        postToNative(hostName, { id, ok: true, result });
        return;
      }
      entry.lastMessage = message;
    } catch (error) {
      postToNative(hostName, { id, ok: false, error: String(error?.message || error) });
    }
  });

  entry.port.onDisconnect.addListener(() => {
    entry.connected = false;
    entry.error = chrome.runtime.lastError?.message || "Disconnected";
    entry.port = null;
    for (const pending of entry.pendingTests.splice(0)) {
      clearTimeout(pending.timeout);
      pending.reject(new Error(entry.error));
    }
  });

  await sleep(250);
  return getHostStatus(hostName);
}

function disconnectNative(hostName = NATIVE_HOST_NAME) {
  validateNativeHostName(hostName);
  const entry = nativeHosts.get(hostName);
  if (entry?.port) {
    entry.port.disconnect();
  }
  nativeHosts.delete(hostName);
  setAutoConnectEnabled(false);
  return getHostStatus(hostName);
}

async function testNative(hostName, payload, timeoutMs = 5000) {
  const status = await connectNative(hostName);
  if (!status.connected) {
    return { connected: false, error: status.error || "Native host is not connected." };
  }

  const entry = nativeHosts.get(hostName);
  const responsePromise = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      const index = entry.pendingTests.findIndex((item) => item.resolve === resolve);
      if (index >= 0) {
        entry.pendingTests.splice(index, 1);
      }
      reject(new Error(`Timed out waiting for ${hostName}.`));
    }, Math.max(1000, Math.min(Number(timeoutMs) || 5000, 30000)));
    entry.pendingTests.push({ resolve, reject, timeout });
  });

  postToNative(hostName, payload);
  const response = await responsePromise;
  return { connected: true, response };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "defaults") {
      sendResponse({
        nativeHosts: DEFAULT_NATIVE_HOSTS,
        webOrigins: await webOriginStatuses(),
        defaultTestMessage: { type: "ping" }
      });
      return;
    }
    if (message?.type === "webOrigins") {
      sendResponse({ webOrigins: await webOriginStatuses() });
      return;
    }
    if (message?.type === "browserFetch") {
      sendResponse({ ok: true, result: await browserFetch(message) });
      return;
    }
    if (message?.type === "fetchWithJwt") {
      sendResponse({ ok: true, result: await pageFetchInContext(message) });
      return;
    }
    if (message?.type === "syncPageJwt") {
      await syncJwtFromTab(_sender?.tab?.id);
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "getCookieHeader") {
      sendResponse({ ok: true, result: await getCookieHeader(message.url) });
      return;
    }
    if (message?.type === "getPageStorage") {
      sendResponse({ ok: true, result: await getPageStorage(message) });
      return;
    }
    if (message?.type === "listPageStorageKeys") {
      sendResponse({ ok: true, result: await listPageStorageKeys(message) });
      return;
    }
    if (message?.type === "getPageGlobals") {
      sendResponse({ ok: true, result: await getPageGlobals(message) });
      return;
    }
    if (message?.type === "getMiniMaxGroupId") {
      sendResponse({ ok: true, result: await getMiniMaxGroupId(message) });
      return;
    }
    if (message?.type === "clearObservedMiniMaxGroupId") {
      sendResponse({ ok: true, result: await clearObservedMiniMaxGroupId() });
      return;
    }
    if (message?.type === "connectNative") {
      sendResponse(await connectNative(message.hostName || NATIVE_HOST_NAME));
      return;
    }
    if (message?.type === "disconnectNative") {
      sendResponse(disconnectNative(message.hostName || NATIVE_HOST_NAME));
      return;
    }
    if (message?.type === "status") {
      if (message.hostName) {
        sendResponse(getHostStatus(message.hostName));
      } else {
        sendResponse({ hosts: listHostStatuses() });
      }
      return;
    }
    if (message?.type === "testNative") {
      sendResponse(await testNative(message.hostName || NATIVE_HOST_NAME, message.payload || { type: "ping" }, message.timeoutMs));
      return;
    }
    sendResponse({ ok: false, error: "Unsupported popup message." });
  })().catch((error) => {
    sendResponse({ ok: false, error: String(error?.message || error) });
  });
  return true;
});

// 自动连接：Chrome 启动、扩展安装/更新时拉起宿主，让本地 HTTP bridge 常驻可用。
chrome.runtime.onStartup.addListener(() => {
  reconcileGrantedOrigins();
  ensureConnected();
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
});

chrome.runtime.onInstalled.addListener(() => {
  reconcileGrantedOrigins();
  ensureConnected();
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    reconcileGrantedOrigins();
    ensureConnected();
  }
});
