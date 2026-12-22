import { lookup } from "node:dns";
import { request } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export class ModelProviderError extends Error {
  constructor(public readonly code: string, message: string, public readonly status?: number) { super(message); }
}

/** 统一两条传输路径。保留客户端识别网关故障和余额不足所需的标记，不回传供应商原文。 */
export function providerHttpError(status: number) {
  const prefix = `模型返回 HTTP ${status}：`;
  if (status === 402) return new ModelProviderError("provider_balance", prefix + "模型供应商余额不足 (Insufficient Balance)", status);
  if (status === 401 || status === 403) {
    return new ModelProviderError("provider_credentials", prefix + "供应商拒绝访问，请检查 API Key 或模型权限", status);
  }
  if (status === 429) return new ModelProviderError("provider_rate_limit", prefix + "供应商限流，请稍后重试", status);
  return new ModelProviderError("provider_http_error", prefix + "模型服务请求失败", status);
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
        accept: "application/json",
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
        response.destroy();
        if (status === 404 && endpoint === "models") return reject(new ModelProviderError("provider_no_catalog", "供应商未提供模型列表，可手动填写模型 ID 后测试"));
        return reject(providerHttpError(status));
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
