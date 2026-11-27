import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootPath = path.resolve(__dirname, "..");
const allowedOrigin = "https://api.trae.cn";
const targetUrl = `${allowedOrigin}/trae/api/v2/pay/user_current_entitlement_list`;
const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature-value";

let source = fs.readFileSync(path.join(rootPath, "extension", "service-worker.js"), "utf8");
source = source.replace(/^import .*from "\.\/config\.js";\s*$/m, "");
source += `
globalThis.__bridgeTest = {
  sanitizeHeaders,
  buildFetchHeaders,
  browserFetch,
  handleHostRequest,
  isBridgeRequest,
  findPageJwt,
  syncJwtFromTab,
  pageFetchInContext,
  extractJwtFromPageStorage
};
`;

assert.ok(!source.includes("TRAE_JWT"), "插件内不应残留任何环境变量读取");

function makeStorageMap(values) {
  return {
    get length() { return Object.keys(values).length; },
    key(index) { return Object.keys(values)[index] ?? null; },
    getItem(key) { return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null; }
  };
}

const pageWindow = {
  localStorage: makeStorageMap({}),
  sessionStorage: makeStorageMap({})
};

let traeTabAvailable = true;
let createdTabUrls = [];
let lastCreatedTabId = 7;
const localStore = { nativeHostManager: { webOrigins: [allowedOrigin] } };
const backgroundFetchCalls = [];
const pageFetchCalls = [];

const mockResponse = (url) => ({
  status: 200,
  redirected: false,
  url,
  headers: { get: (name) => name.toLowerCase() === "content-type" ? "application/json" : "" },
  text: async () => "{}"
});

const context = {
  window: pageWindow,
  URL,
  Set,
  Object,
  String,
  Boolean,
  Number,
  Error,
  Promise,
  Date,
  console,
  setTimeout,
  clearTimeout,
  DEFAULT_WEB_ORIGINS: [],
  DEFAULT_NATIVE_HOSTS: [],
  NATIVE_HOST_NAME: "com.local.native_bridge",
  PAGE_JWT_CACHE_KEY: "pageJwtCache"
};

context.chrome = {
  storage: {
    local: {
      get: async (key) => typeof key === "string" ? { [key]: localStore[key] } : { ...localStore },
      set: async (values) => { Object.assign(localStore, values); }
    }
  },
  permissions: {
    contains: async ({ origins }) => origins.every(
      (origin) => origin === "https://api.trae.cn/*" || origin === "https://www.trae.cn/*"
    ),
    getAll: async () => ({ origins: [] })
  },
  cookies: { getAll: async () => [] },
  tabs: {
    query: async ({ url }) => traeTabAvailable && url.includes("www.trae.cn")
      ? [{ id: 7, url: "https://www.trae.cn/home" }]
      : [],
    create: async (info) => {
      createdTabUrls.push(info.url);
      traeTabAvailable = true;
      lastCreatedTabId = info.url.includes("inject-fail") ? 99 : 7;
      return { id: lastCreatedTabId, url: info.url };
    },
    onUpdated: {
      addListener(listener) { setTimeout(() => listener(lastCreatedTabId, { status: "complete" }), 0); },
      removeListener() {}
    }
  },
  scripting: {
    executeScript: async (details) => {
      const { target, func, args = [] } = details;
      if (target.tabId !== 7 && target.tabId !== 99) return [];
      if (target.tabId === 99 && details.world !== "MAIN") throw new Error("tab not injectable");
      if (details.world === "MAIN") {
        const previousFetch = context.fetch;
        context.fetch = async (url, init) => {
          pageFetchCalls.push({ url, init });
          return mockResponse(url);
        };
        try {
          return [{ result: await func(...args) }];
        } finally {
          context.fetch = previousFetch;
        }
      }
      return [{ result: await func(...args) }];
    }
  },
  runtime: {
    getManifest: () => ({
      content_scripts: [{ matches: ["https://www.trae.cn/*", "https://trae.cn/*"], js: ["page-jwt-sync.js"] }]
    }),
    onMessage: { addListener() {} },
    onStartup: { addListener() {} },
    onInstalled: { addListener() {} },
    connectNative: () => ({
      onMessage: { addListener() {} },
      onDisconnect: { addListener() {} },
      postMessage() {},
      disconnect() {}
    }),
    lastError: null
  },
  alarms: {
    create() {},
    onAlarm: { addListener() {} }
  }
};

context.fetch = async (url, init) => {
  backgroundFetchCalls.push({ url, init });
  return mockResponse(url);
};

vm.createContext(context);
vm.runInContext(source, context);

const {
  browserFetch,
  handleHostRequest,
  isBridgeRequest,
  findPageJwt,
  syncJwtFromTab,
  pageFetchInContext,
  extractJwtFromPageStorage
} = context.__bridgeTest;

function headerOf(init, name) {
  const headers = init?.headers || {};
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return found?.[1];
}

await browserFetch({
  url: targetUrl,
  headers: { Authorization: "Cloud-IDE-JWT raw-token", "X-Evil": "1", Accept: "application/json" }
});
assert.equal(headerOf(backgroundFetchCalls.at(-1).init, "authorization"), undefined, "普通 fetch 仍不允许直接传 Authorization");
assert.equal(headerOf(backgroundFetchCalls.at(-1).init, "x-evil"), undefined, "普通 fetch 仍拒绝其他自定义头");

const sanitized = context.__bridgeTest.sanitizeHeaders({ "X-Group-Id": "g-1", Accept: "application/json" });
assert.equal(sanitized["X-Group-Id"], "g-1", "x-group-id 应在请求头白名单内");

assert.equal(isBridgeRequest({ type: "fetchWithJwt", url: targetUrl }), true);

pageWindow.localStorage = makeStorageMap({ trae_auth_token: fakeJwt });
assert.equal(extractJwtFromPageStorage(), fakeJwt, "应能识别页面存储中的 JWT");

await syncJwtFromTab(7);
assert.equal(localStore.pageJwtCache?.jwt, fakeJwt, "内容脚本触发的同步应写入扩展缓存");

// 关键：fetchWithJwt 必须走页面上下文，而不是扩展后台 fetch。
const backgroundCountBefore = backgroundFetchCalls.length;
const pageResult = await handleHostRequest({ type: "fetchWithJwt", url: targetUrl, method: "GET" });
assert.equal(pageResult.status, 200);
assert.equal(backgroundFetchCalls.length, backgroundCountBefore, "fetchWithJwt 不应从扩展后台发请求");
assert.equal(pageFetchCalls.length, 1, "fetchWithJwt 应在页面上下文发请求");
assert.equal(headerOf(pageFetchCalls.at(-1).init, "authorization"), `Cloud-IDE-JWT ${fakeJwt}`, "页面上下文请求应带上 JWT");

traeTabAvailable = false;
const pageFetchCallsBeforeAutoCreate = pageFetchCalls.length;
const autoCreatedResult = await pageFetchInContext({ url: targetUrl, method: "GET" });
assert.equal(autoCreatedResult.status, 200, "无标签页时应自动创建后台页面并成功请求");
assert.equal(pageFetchCalls.length, pageFetchCallsBeforeAutoCreate + 1, "自动创建后应在页面上下文发请求");

await assert.rejects(
  () => pageFetchInContext({ url: "https://evil.example.com/x", method: "GET" }),
  /URL is not allowed/,
  "未授权域名仍应被拒绝"
);

// 指定 pageUrl 时应精确复用/打开该页面（含 hash）。
createdTabUrls = [];
traeTabAvailable = false;
const pageUrl = "https://www.trae.cn/dashboard#usage";
await pageFetchInContext({ url: targetUrl, method: "GET", pageUrl });
assert.equal(createdTabUrls.at(-1), pageUrl, "指定 pageUrl 时应按原样（含 hash）创建页面");

// 当前标签页不可注入时应回退到 findPageJwt（缓存仍可用）。
localStore.pageJwtCache = { jwt: fakeJwt, updatedAt: Date.now() };
const fallbackCallsBefore = pageFetchCalls.length;
const fallbackResult = await pageFetchInContext({ url: targetUrl, method: "GET", pageUrl: "https://www.trae.cn/inject-fail" });
assert.equal(fallbackResult.status, 200, "读取当前页 JWT 失败时应回退到缓存");
assert.equal(pageFetchCalls.length, fallbackCallsBefore + 1, "回退路径仍应完成页面上下文请求");

console.log("验证通过：fetchWithJwt 在页面上下文发起请求，普通 fetch 边界不变，域名与页面前置条件均生效。");
