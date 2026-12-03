import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/server.js";
import { toMapCoordinate, toPositionCoordinate } from "../frontend-vue/src/components/basic/position-map-coordinates.js";

describe("position map picker", () => {
  let app: ReturnType<typeof buildServer>;
  let admin: Record<string, string>;
  beforeAll(async () => {
    vi.stubEnv("REA_DATABASE_PATH", ":memory:");
    try { app = buildServer(); } finally { vi.unstubAllEnvs(); }
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login",
      payload: { username: "local-admin", password: "local-demo-only" } });
    admin = { authorization: `Bearer ${login.json().access_token}` };
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => app?.close());

  it("only returns verified search results within the selected city and reuses cached results", async () => {
    const url = `/api/v1/position-map/search?${new URLSearchParams({ q: "测试园区", city: "广州市" })}`;
    const item = (city: string, lng: unknown, countrycode = "CN") => ({
      properties: { name: "测试园区", state: "广东省", city, street: "兴业路", housenumber: "18 号", countrycode },
      geometry: { coordinates: [lng, 23.2] },
    });
    const network = vi.fn(async () => new Response(JSON.stringify({ features: [
      item("广州市", 113.5), item("深圳市", 113.6), item("广州市", null), item("广州市", 113.7, "US"),
    ] })));
    vi.stubGlobal("fetch", network);
    expect((await app.inject(url)).statusCode).toBe(403);
    const response = await app.inject({ url, headers: admin });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().items).toEqual([{ name: "测试园区", address: "广东省 广州市 兴业路18 号 测试园区", lng: 113.5, lat: 23.2 }]);
    expect((await app.inject({ url, headers: admin })).json()).toEqual(response.json());
    expect(network).toHaveBeenCalledTimes(1);
  });

  it("restores the original map pin after converting the saved navigation coordinate", () => {
    const point = { lng: 113.39114, lat: 23.117692 };
    const navigation = toPositionCoordinate(point);
    expect(navigation.lng).not.toEqual(point.lng);
    const reopened = toMapCoordinate(navigation);
    expect(reopened.lng).toBeCloseTo(point.lng, 6);
    expect(reopened.lat).toBeCloseTo(point.lat, 6);
  });

  it("suggests only addresses close to the pressed pin", async () => {
    const near = { properties: { name: "东门", city: "广州市", countrycode: "CN" }, geometry: { coordinates: [113.5, 23.2] } };
    const far = { ...near, geometry: { coordinates: [113.6, 23.2] } };
    const network = vi.fn(async () => new Response(JSON.stringify({ features: [far, near] })));
    vi.stubGlobal("fetch", network);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2000);
    try {
      expect((await app.inject({ url: "/api/v1/position-map/search?lat=23.2", headers: admin })).statusCode).toBe(422);
      const response = await app.inject({ url: "/api/v1/position-map/search?lat=23.2&lng=113.5", headers: admin });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().items).toEqual([{ name: "东门", address: "广州市 东门", lng: 113.5, lat: 23.2 }]);
      expect(network).toHaveBeenCalledOnce();
    } finally { clock.mockRestore(); }
  });
});
