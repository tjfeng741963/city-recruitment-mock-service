import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { getUserScope } from "../../auth/user-scopes.js";

type Place = { name: string; address: string; lat: number; lng: number };
const PHOTON = "https://photon.komoot.io";
const HOUR = 3600_000;

export function registerPositionMapRoutes(app: FastifyInstance, db: DatabaseSync) {
  const cache = new Map<string, { until: number; items: Place[] }>();
  let nextSearchAt = 0;
  let active = false;
  app.get<{ Querystring: { q?: string; city?: string; lat?: string; lng?: string } }>("/api/v1/position-map/search", async (request, reply) => {
    const scope = request.auth && getUserScope(db, request.auth);
    if (!scope?.isAdmin && !scope?.cityIds.length) {
      return reply.code(403).send({ detail: "需要岗位编辑权限" });
    }
    const q = typeof request.query.q === "string" ? request.query.q.trim() : "";
    const city = typeof request.query.city === "string" ? request.query.city.trim() : "";
    const reverse = request.query.lat !== undefined || request.query.lng !== undefined;
    const lat = Number(request.query.lat), lng = Number(request.query.lng);
    if (city.length > 80 || (reverse ? !validPoint(lng, lat) : q.length < 2 || q.length > 120)) {
      return reply.code(422).send({ detail: "请输入有效的地点名称、地址或地图坐标" });
    }
    const localCity = city.replace(/市$/u, "");
    const query = localCity && !q.includes(localCity) ? `${q} ${localCity}` : q;
    const cacheKey = JSON.stringify(reverse ? [lat.toFixed(5), lng.toFixed(5), localCity] : [query, localCity]);
    const cached = cache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.until > now) return { items: cached.items };
    if (active || now < nextSearchAt) return reply.code(429).send({ detail: "地图搜索繁忙，请稍后重试" });
    nextSearchAt = now + 1100;
    active = true;
    try {
      const url = reverse ? new URL("/reverse", PHOTON) : new URL("/api/", PHOTON);
      url.search = new URLSearchParams(reverse
        ? { lat: String(lat), lon: String(lng), radius: "0.25", limit: "3" }
        : { q: query, countrycode: "CN", limit: "10" }).toString();
      const response = await fetch(url, {
        headers: { "User-Agent": "YuanyiRecruitmentPositionMap/1.0 (https://github.com/tjfeng741963/city-recruitment-mock-service)" },
        signal: AbortSignal.timeout(6000),
        redirect: "error",
      });
      if (!response.ok) return reply.code(503).send({ detail: "地图搜索暂不可用，可在地图上直接选点" });
      const data = await response.json() as { features?: unknown };
      if (!Array.isArray(data?.features)) throw new Error("Invalid map response");
      const items = data.features.flatMap((row): Place[] => {
        const p = row?.properties;
        if (p?.countrycode !== "CN" || !Array.isArray(row.geometry?.coordinates)) return [];
        const [pointLng, pointLat] = row.geometry.coordinates;
        if (!validPoint(pointLng, pointLat) || (reverse && Math.hypot(pointLat - lat, (pointLng - lng) * Math.cos(lat * Math.PI / 180)) > 0.0023)) return [];
        const region = [p.state, p.county, p.city, p.district, p.locality].filter(value => typeof value === "string" && value.trim());
        if (localCity && !region.some(value => value.includes(localCity))) return [];
        const street = typeof p.street === "string" ? p.street.trim() : "";
        const number = typeof p.housenumber === "string" ? p.housenumber.trim() : "";
        const name = (typeof p.name === "string" && p.name.trim() || `${street}${number}`).slice(0, 100);
        if (!name) return [];
        const address = [...new Set([...region, `${street}${number}`, name].filter(Boolean))].join(" ").slice(0, 200);
        return [{ name, address, lat: pointLat, lng: pointLng }];
      }).slice(0, 6);
      if (cache.size >= 300) cache.delete(cache.keys().next().value!);
      cache.set(cacheKey, { until: now + HOUR, items });
      return { items };
    } catch {
      return reply.code(503).send({ detail: "地图搜索暂不可用，可在地图上直接选点" });
    } finally {
      active = false;
    }
  });
}

function validPoint(lng: unknown, lat: unknown): boolean {
  return typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= 17 && lat <= 55 && lng >= 72 && lng <= 136;
}
