import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { versionOutdated } from "../frontend-vue/src/components/agent/version-drift.js";

const COMMIT = "d8f4e67" + "0".repeat(33);

describe("客户端版本漂移提示", () => {
  let app: FastifyInstance;
  let admin: Record<string, string>;
  const saved = { ...process.env };

  beforeEach(async () => {
    process.env.REA_DATABASE_PATH = ":memory:";
    process.env.REA_SEED_FIXTURES = "1";
    process.env.REA_SERVER_COMMIT = COMMIT;
    app = buildServer();
    await app.ready();
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "local-admin", password: "local-demo-only" },
    });
    expect(login.statusCode).toBe(200);
    admin = { authorization: `Bearer ${login.json().access_token}` };
  });

  afterEach(async () => {
    await app.close();
    process.env = { ...saved };
  });

  it("设备列表带上服务器部署版本，供前端比对", async () => {
    const response = await app.inject({ method: "GET", url: "/api/v1/agent/devices", headers: admin });
    expect(response.statusCode).toBe(200);
    expect(response.json().server_commit).toBe(COMMIT);
    expect(Array.isArray(response.json().items)).toBe(true);
  });

  it("没注入提交号时返回空串，前端不做判断", async () => {
    delete process.env.REA_SERVER_COMMIT;
    const response = await app.inject({ method: "GET", url: "/api/v1/agent/devices", headers: admin });
    expect(response.json().server_commit).toBe("");
  });

  it("只有两边都有版本且不一致才提示需更新", () => {
    expect(versionOutdated(COMMIT, COMMIT)).toBe(false);
    expect(versionOutdated(COMMIT, "b0939ec" + "0".repeat(33))).toBe(true);
    expect(versionOutdated("", COMMIT)).toBe(false);
    expect(versionOutdated(COMMIT, "")).toBe(false);
    expect(versionOutdated(undefined, undefined)).toBe(false);
    expect(versionOutdated(` ${COMMIT} `, COMMIT)).toBe(false);
  });
});
