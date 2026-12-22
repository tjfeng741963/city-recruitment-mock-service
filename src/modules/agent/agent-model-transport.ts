import { lookup } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export class ModelProviderError extends Error {
  traceId?: string;
  constructor(public readonly code: string, message: string, public readonly status?: number) { super(message); }
}

/** 统一两条传输路径。保留客户端识别网关故障和余额不足所需的标记，不回传供应商原文。 */
export function providerHttpError(status: number, body = "") {
  if ([400, 422].includes(status) && /reasoning(?:_effort)?|output_config|adaptive|thinking/i.test(body) &&
      /not supported|unsupported|not allowed|unknown (?:parameter|field)|unrecognized|invalid (?:value|parameter)|extra inputs|不支持/i.test(body)) {
    return new ModelProviderError("unsupported_effort", "该接口不支持轻度推理参数", status);
  }
  const prefix = `模型返回 HTTP ${status}：`;
  if (status === 402) return new ModelProviderError("provider_balance", prefix + "模型供应商余额不足 (Insufficient Balance)", status);
  if (status === 401 || status === 403) {
    return new ModelProviderError("provider_credentials", prefix + "供应商拒绝访问，请检查 API Key 或模型权限", status);
  }
  if (status === 429) return new ModelProviderError("provider_rate_limit", prefix + "供应商限流，请稍后重试", status);
  return new ModelProviderError("provider_http_error", prefix + "模型服务请求失败", status);
}

// Never include raw response text, arbitrary headers or provider-supplied URLs in a diagnostic.
function traceId(headers: IncomingMessage["headers"], key: string) {
  for (const id of [headers["x-request-id"], headers["request-id"], headers["cf-ray"]]) {
    if (typeof id !== "string" || /sk-|bearer/i.test(id) || id.includes(key)) continue;
    if (/^(?:req[_-][\w-]{6,64}|[a-f\d-]{12,48}(?:-[a-z]{3})?)$/i.test(id)) return id;
  }
}

async function httpFailure(response: IncomingMessage, key: string) {
  const status = response.statusCode ?? 502;
  let body = "";
  try {
    for await (const chunk of response) {
      body += chunk.toString("utf8").slice(0, 16384 - body.length);
      if (body.length >= 16384) break;
    }
  } catch { body = ""; }
  const error = providerHttpError(status, body);
  error.traceId = traceId(response.headers, key);
  if (error.code === "unsupported_effort") return error;
  const prefix = "供应商返回 HTTP " + status + "，";
  if (/no available accounts/i.test(body)) {
    error.message = prefix + "当前渠道没有可用账号";
  } else if (/no available channel|model_not_found|no accounts? support/i.test(body)) {
    error.message = prefix + "当前分组没有支持所选型号的渠道";
  } else if (/stream (?:must be|is required)|only supports? streaming/i.test(body)) {
    error.message = prefix + "该接口要求流式请求";
  } else if (status === 502 && (/cloudflare/i.test(body) || response.headers.server === "cloudflare")) {
    error.message = prefix + "Cloudflare 网关返回错误";
  }
  return error;
}

const invalidStream = () => new ModelProviderError("provider_response", "未收到完整的 Responses 流式回复");

// A terminal event is required. Deltas are previews, never a complete recruitment reply.
async function readResponsesStream(response: IncomingMessage, light: boolean) {
  const finished: unknown[] = [];
  let pending = "";
  let bytes = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > 2_000_000) throw new ModelProviderError("provider_response", "模型服务响应过大");
    pending += decoder.decode(chunk, { stream: true });
    const frames = pending.split(/\r?\n\r?\n/);
    pending = frames.pop()!;
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n");
      if (!data) continue;
      if (data === "[DONE]") throw invalidStream();
      let event;
      try { event = JSON.parse(data); } catch { throw invalidStream(); }
      if (typeof event?.type !== "string") throw invalidStream();
      const item = event.item;
      if (event.error || event.type === "error" || /failed|incomplete|refusal|_call/.test(event.type)) throw invalidStream();
      if (light && item?.type === "reasoning") continue;
      if (!light && (/reasoning|thinking/.test(event.type) || item?.type === "reasoning" || item?.reasoning_content ||
          event.reasoning_content || event.response?.usage?.output_tokens_details?.reasoning_tokens > 0)) {
        throw new ModelProviderError("provider_reasoning", "模型返回了思考内容，请选择非思考模型");
      }
      if (item && (item.type !== "message" || item.role !== "assistant")) throw invalidStream();
      if (event.type === "response.output_item.done") {
        if (!item || (item.status && item.status !== "completed")) throw invalidStream();
        finished.push(item);
      }
      if (event.type === "response.completed") {
        const result = event.response;
        if (result?.status !== "completed" || result.error) throw invalidStream();
        return { ...result, output: result.output ?? finished };
      }
    }
  }
  throw invalidStream();
}

function isPublicAddress(address: string): boolean {
  return ipaddr.isValid(address) && ipaddr.process(address).range() === "unicast";
}

function unsafeUrl() {
  return new ModelProviderError("invalid_provider_url", "请填写可从公网访问的 HTTPS 模型 API 地址");
}

export function modelBaseUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw unsafeUrl(); }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (isIP(hostname) ? !isPublicAddress(hostname) : !hostname.includes("."))) throw unsafeUrl();
  return url.href.replace(/\/+$/, "");
}

export function providerRequest(
  baseUrl: string,
  key: string,
  endpoint: "models" | "messages-models" | "chat/completions" | "messages" | "responses",
  timeout: number,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const path = endpoint === "messages-models" ? "models" : endpoint;
  const url = new URL(modelBaseUrl(baseUrl) + "/" + path);
  const native = endpoint === "messages" || endpoint === "messages-models";
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: payload === undefined ? "GET" : "POST",
      agent: false,
      signal: AbortSignal.timeout(timeout),
      headers: {
        ...(native ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { authorization: "Bearer " + key }),
        accept: body?.stream ? "text/event-stream" : "application/json",
        ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
      },
      // Validate DNS answers on the lookup used by the socket itself.
      lookup(host, options, callback) {
        lookup(host, { all: true, family: options.family }, (error, addresses) => {
          if (error) return callback(error, "", 0);
          if (!addresses.length || addresses.some(row => !isPublicAddress(row.address))) {
            reject(unsafeUrl());
            return callback(new Error("Invalid model destination"), "", 0);
          }
          const selected = addresses[0];
          if (options.all) return callback(null, addresses);
          callback(null, selected.address, selected.family);
        });
      },
    }, response => {
      const status = response.statusCode ?? 502;
      if (status < 200 || status >= 300) {
        httpFailure(response, key).then(reject, reject);
        return;
      }
      if (/^text\/html\b/i.test(response.headers["content-type"] ?? "")) {
        const error = new ModelProviderError("provider_response", "地址返回了网页，请核对 API 路径", status);
        error.traceId = traceId(response.headers, key);
        response.destroy();
        reject(error);
        return;
      }
      if (endpoint === "responses" && /^text\/event-stream\b/i.test(response.headers["content-type"] ?? "")) {
        readResponsesStream(response, Boolean(body?.reasoning)).then(resolve, error => reject(
          error instanceof ModelProviderError ? error : new ModelProviderError("provider_unavailable", "模型流式响应中断"),
        ));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 2_000_000) {
          reject(new ModelProviderError("provider_response", "模型服务响应过大"));
          response.destroy();
        } else chunks.push(chunk);
      });
      response.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { reject(new ModelProviderError("provider_response", "模型服务未返回有效 JSON")); }
      });
      response.on("error", () => reject(new ModelProviderError("provider_unavailable", "模型服务响应中断")));
      response.on("aborted", () => reject(new ModelProviderError("provider_unavailable", "模型服务响应中断")));
    });
    req.on("error", error => reject(error.name === "AbortError"
      ? new ModelProviderError("provider_timeout", "请求模型服务超时")
      : new ModelProviderError("provider_unavailable", "无法连接模型服务，请检查地址或证书")));
    req.end(payload);
  });
}
