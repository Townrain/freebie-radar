import { spawn, spawnSync } from "node:child_process";
import { config } from "./config.ts";

export const MAX_HTTP_RESPONSE_BYTES = 16 * 1024 * 1024;

export class MaxBytesError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`HTTP 响应体超过上限 (${maxBytes} bytes)`);
    this.name = "MaxBytesError";
    this.maxBytes = maxBytes;
  }
}

export type FetchOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  redirect?: RequestRedirect;
  maxResponseBytes?: number;
};

export type HttpResponse = {
  status: number;
  url: string;
  headers: Headers;
  body: string;
  bytes: Buffer;
  contentType: string;
};

export type HttpClient = {
  raw(url: string, opts?: FetchOptions): Promise<HttpResponse>;
  json<T>(url: string, opts?: FetchOptions): Promise<{ status: number; url: string; data: T; response: HttpResponse }>;
  text(url: string, opts?: FetchOptions): Promise<HttpResponse>;
};

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function decode(bytes: Buffer, contentType: string): string {
  const charset = /charset=([\w-]+)/i.exec(contentType)?.[1]?.toLowerCase();
  if (charset && charset !== "utf-8" && charset !== "utf8") {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      /* 落到 utf-8 */
    }
  }
  const head = bytes.subarray(0, 400).toString("utf8");
  const xmlCharset = /encoding=["']([\w-]+)["']/i.exec(head)?.[1]?.toLowerCase();
  if (xmlCharset && xmlCharset !== "utf-8" && xmlCharset !== "utf8") {
    try {
      return new TextDecoder(xmlCharset).decode(bytes);
    } catch {
      /* ignore */
    }
  }
  return bytes.toString("utf8");
}

const dispatchers = new Map<string, Promise<unknown>>();
async function getDispatcher(proxy: string): Promise<unknown> {
  let p = dispatchers.get(proxy);
  if (!p) {
    p = (async () => {
      const undici = (await import("undici")) as unknown as { ProxyAgent: new (url: string) => unknown };
      return new undici.ProxyAgent(proxy);
    })();
    dispatchers.set(proxy, p);
  }
  return p;
}
/**
 * curl 优先：Node 的 undici 有独立 TLS 指纹，Cloudflare 会单独给它 403。
 * 实测 linux.do RSS：curl 200 / 511ms，node fetch 403 / "Just a moment..."。
 * 容器镜像里装了 curl；本地 Windows 开发时 CURL_OK=false，自动走 fetch。
 */
const CURL_OK = (() => {
  try {
    return spawnSync("curl", ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
})();

const CREDENTIAL_HEADERS = new Set(["cookie", "authorization", "x-api-key", "itad-api-key", "proxy-authorization"]);
const CTL_OR_NEWLINE_RE = /[\r\n\0]/;

export function buildCurlArgs(
  url: string,
  opts: FetchOptions,
  timeoutMs: number,
  proxy = "",
): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("无效的 HTTP URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`不支持的协议: ${parsed.protocol}`);
  }
  const method = opts.method ?? "GET";
  if (CTL_OR_NEWLINE_RE.test(method) || !/^[A-Z]+$/.test(method)) {
    throw new Error(`无效的 HTTP 方法: ${method}`);
  }

  // 先把默认头与调用方头合并（键统一小写、后写覆盖先写），再一次性交给 curl。
  // 之前是"固定 -H 两个头 + 再 append opts.headers"，同一个头会出现两次：
  // GitHub 的 token 端点在收到两个 accept 时返回 application/x-www-form-urlencoded，
  // 而不是 application/json，导致 json() 里的 JSON.parse 直接失败（登录 #login-failed）。
  const headers: Record<string, string> = {};
  let hasCredentials = false;
  const setHeader = (k: string, v: string) => {
    if (CTL_OR_NEWLINE_RE.test(k) || CTL_OR_NEWLINE_RE.test(v)) {
      throw new Error(`HTTP 请求头包含非法控制字符: ${k}`);
    }
    const lower = k.toLowerCase();
    if (CREDENTIAL_HEADERS.has(lower) && v.trim()) hasCredentials = true;
    headers[lower] = v;
  };
  setHeader("user-agent", DEFAULT_UA);
  setHeader("accept-language", "zh-CN,zh;q=0.9,en;q=0.8");
  setHeader("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8");
  for (const [k, v] of Object.entries(opts.headers ?? {})) setHeader(k, v);

  const args = [
    "-sS",
    "--compressed",
    "--globoff",
    "--proto",
    "=http,https",
    "--proto-redir",
    "=http,https",
    "--max-time",
    String(Math.max(1, Math.round(timeoutMs / 1000))),
    "-w",
    "\n__STATUS__%{http_code}\n__CT__%{content_type}\n__URL__%{url_effective}",
  ];
  const maxBytes = Math.max(1, opts.maxResponseBytes ?? MAX_HTTP_RESPONSE_BYTES);
  // 第一道前置拦截：服务端声明 Content-Length 超限时由 curl 自行中止（exit 63）；
  // 分块传输与 gzip 解压膨胀仍由 viaCurl stdout 字节计数兜底。
  args.push("--max-filesize", String(maxBytes));
  // 携带 Cookie / Authorization / API Key 等凭据头时，若未显式允许，禁止 curl -L 自动跟跳转以防跨站泄密
  const followRedirects = opts.redirect === "follow" || (opts.redirect !== "manual" && !hasCredentials);
  if (followRedirects) args.push("-L", "--max-redirs", "5");
  if (proxy) args.push("-x", proxy);
  if (method !== "GET") args.push("-X", method);
  for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
  if (opts.body) args.push("--data-raw", opts.body);
  args.push("--", url);
  return args;
}

async function viaCurl(url: string, opts: FetchOptions, timeoutMs: number, proxy = ""): Promise<HttpResponse> {
  const args = buildCurlArgs(url, opts, timeoutMs, proxy);
  const maxBytes = Math.max(1, opts.maxResponseBytes ?? MAX_HTTP_RESPONSE_BYTES);
  const hardLimit = maxBytes + 4096;

  return new Promise<HttpResponse>((resolve, reject) => {
    const child = spawn("curl", args);
    const chunks: Buffer[] = [];
    const errs: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      errs.length = 0;
      reject(err);
    };
    child.stdout.on("data", (c: Buffer) => {
      if (settled) return;
      totalBytes += c.length;
      if (totalBytes > hardLimit) {
        child.kill("SIGKILL");
        finishErr(new MaxBytesError(maxBytes));
        return;
      }
      chunks.push(c);
    });
    child.stderr.on("data", (c: Buffer) => {
      if (!settled) errs.push(c);
    });
    child.on("error", (err) => {
      finishErr(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      if (code === 63) {
        finishErr(new MaxBytesError(maxBytes));
        return;
      }
      if (code !== 0) {
        finishErr(new Error("curl exit " + code + ": " + Buffer.concat(errs).toString("utf8").slice(0, 160)));
        return;
      }
      const out = Buffer.concat(chunks);
      const text = out.toString("utf8");
      const m = /\n__STATUS__(\d+)\n__CT__([^\n]*)\n__URL__(.*)$/s.exec(text);
      if (!m) {
        finishErr(new Error("curl 输出无法解析"));
        return;
      }
      const bodyBytes = out.subarray(0, out.length - Buffer.byteLength(m[0], "utf8"));
      if (bodyBytes.length > maxBytes) {
        finishErr(new MaxBytesError(maxBytes));
        return;
      }
      settled = true;
      const contentType = m[2] ?? "";
      resolve({
        status: Number(m[1]),
        url: m[3] || url,
        headers: new Headers(contentType ? { "content-type": contentType } : {}),
        bytes: bodyBytes,
        body: decode(bodyBytes, contentType),
        contentType,
      });
    });
  });
}

export async function readBoundedResponse(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new MaxBytesError(maxBytes);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        throw new MaxBytesError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
}


export function createHttp(options: { proxy?: string; timeoutMs?: number; gapMs?: number; userAgent?: string; maxResponseBytes?: number; disableCurl?: boolean } = {}): HttpClient {
  const proxy = options.proxy ?? "";
  const timeoutMs = options.timeoutMs ?? config.fetchTimeoutMs;
  const gapMs = options.gapMs ?? config.minRequestGapMs;
  const ua = options.userAgent ?? DEFAULT_UA;
  const defaultMaxBytes = Math.max(1, options.maxResponseBytes ?? MAX_HTTP_RESPONSE_BYTES);
  let lastAt = 0;

  async function waitGap() {
    const wait = lastAt + gapMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
  }

  /**
   * 直连抓取。优先用 curl —— 不是图省事，是 Node 的 undici 有自己的 TLS 指纹，
   * 像 linux.do 这种 Cloudflare 站点会给 curl 200、给 node fetch 403。
   * curl 不可用（本地 Windows 开发）时回退到 fetch。
   */
  async function raw(url: string, opts: FetchOptions = {}): Promise<HttpResponse> {
    await waitGap();
    const timeout = opts.timeoutMs ?? timeoutMs;
    const startedAt = Date.now();

    const maxBytes = Math.max(1, opts.maxResponseBytes ?? defaultMaxBytes);
    if (CURL_OK && !options.disableCurl) {
      try {
        return await viaCurl(url, { ...opts, maxResponseBytes: maxBytes }, timeout, proxy);
      } catch (err) {
        if (err instanceof MaxBytesError || (err instanceof Error && err.message.includes("响应体超过上限"))) throw err;
        // curl 已经跑满超时就不再回退 fetch —— 否则同一个慢源要白等两倍超时。
        // 只有"快速失败"（TLS 指纹、curl 不可用）才值得换 fetch 再试一次。
        if (Date.now() - startedAt >= timeout * 0.8) throw err;
      }
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    // 用 Headers.set 大小写无关覆盖（避免 user-agent 与 User-Agent 被拼成两个值），
    // 并与 buildCurlArgs 保持一致：携带凭据头且未显式要求 follow 时禁止自动跟随重定向防跨站泄密。
    const headers = new Headers();
    headers.set("user-agent", ua);
    headers.set("accept-language", "zh-CN,zh;q=0.9,en;q=0.8");
    headers.set("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8");
    let hasCredentials = false;
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      if (CTL_OR_NEWLINE_RE.test(k) || CTL_OR_NEWLINE_RE.test(v)) {
        clearTimeout(timer);
        throw new Error(`HTTP 请求头包含非法控制字符: ${k}`);
      }
      if (CREDENTIAL_HEADERS.has(k.toLowerCase()) && v.trim()) hasCredentials = true;
      headers.set(k, v);
    }
    const followRedirects = opts.redirect === "follow" || (opts.redirect !== "manual" && !hasCredentials);
    const init: RequestInit & { dispatcher?: unknown } = {
      method: opts.method ?? "GET",
      headers,
      redirect: followRedirects ? "follow" : "manual",
      signal: ac.signal,
      body: opts.body,
    };
    let doFetch: typeof fetch = fetch;
    if (proxy) {
      init.dispatcher = await getDispatcher(proxy);
      // 与 ProxyAgent 同源：内置 undici 与包内 undici 版本不同，混用会抛
      // InvalidArgumentError: invalid onRequestStart method
      doFetch = ((await import("undici")) as unknown as { fetch: typeof fetch }).fetch;
    }
    try {
      const res = await doFetch(url, init);
      const bytes = await readBoundedResponse(res, maxBytes);
      const contentType = res.headers.get("content-type") ?? "";
      return {
        status: res.status,
        url: res.url || url,
        headers: res.headers,
        bytes,
        body: decode(bytes, contentType),
        contentType,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    raw,
    text: raw,
    async json<T>(url: string, opts: FetchOptions = {}) {
      const response = await raw(url, { ...opts, headers: { accept: "application/json", ...opts.headers } });
      let data: T;
      try {
        data = JSON.parse(response.body) as T;
      } catch {
        throw new Error(`invalid JSON from ${url}: ${response.body.slice(0, 120)}`);
      }
      return { status: response.status, url: response.url, data, response };
    },
  };
}
