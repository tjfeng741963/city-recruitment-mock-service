import { describe, expect, it } from "vitest";
import { buildServer, redactUrl, shouldLogRequest } from "../src/server.js";

describe("服务端请求日志", () => {
  it("查询串里的 token / api_key 不进日志", () => {
    expect(redactUrl("/api/v1/agent/stream?token=abc123&device_code=pc-win-01")).toBe(
      "/api/v1/agent/stream?token=***&device_code=pc-win-01",
    );
    expect(redactUrl("/api/v1/x?api_key=sk-1&key=sk-2")).toBe("/api/v1/x?api_key=***&key=***");
    expect(redactUrl("/api/v1/agent/chat")).toBe("/api/v1/agent/chat");
  });

  it("只记录 5xx 和慢请求，4xx 不记", () => {
    expect(shouldLogRequest(200, 30)).toBe(false);
    expect(shouldLogRequest(204, 5)).toBe(false);
    expect(shouldLogRequest(401, 5)).toBe(false);
    expect(shouldLogRequest(422, 5)).toBe(false);
    expect(shouldLogRequest(409, 3)).toBe(false);
    expect(shouldLogRequest(500, 12)).toBe(true);
    expect(shouldLogRequest(502, 3)).toBe(true);
    expect(shouldLogRequest(200, 2500)).toBe(true);
  });

  it("上一个请求泄漏的事务会在下一个请求进来时被回滚", async () => {
    const app = buildServer({ logger: { level: "silent" } });
    app.db.exec("BEGIN");
    expect((app.db as unknown as { isTransaction?: boolean }).isTransaction).toBe(true);
    await app.inject({ method: "GET", url: "/api/v1/definitely-not-a-route" });
    expect((app.db as unknown as { isTransaction?: boolean }).isTransaction).toBe(false);
    await app.close();
  });

  it("开启日志后仍能正常建服务（未鉴权接口按原逻辑拦下）", async () => {
    const app = buildServer({ logger: { level: "silent" } });
    const response = await app.inject({ method: "GET", url: "/api/v1/definitely-not-a-route" });
    expect(response.statusCode).toBe(403);
    await app.close();
  });
});
