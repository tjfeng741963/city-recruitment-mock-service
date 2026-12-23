import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";

export interface EnterpriseContext {
  platform: DatabaseSync;
  id: number;
  slug: string;
  name: string;
  root: string;
}

export const enterpriseContext = new AsyncLocalStorage<EnterpriseContext>();
const platforms = new WeakMap<DatabaseSync, DatabaseSync>();

export function usePlatformModels(business: DatabaseSync, platform: DatabaseSync) {
  platforms.set(business, platform);
}

export function modelDatabase(db: DatabaseSync) {
  return platforms.get(db) ?? db;
}
