import type { DatabaseSync } from "node:sqlite";

/** Optional scheduling must neither fail a main reply nor leave a half-written cycle. */
export function optionalRecontact<T>(db:DatabaseSync,task:()=>T,onError:(error:unknown)=>void=error=>console.warn("[recontact] optional operation failed",error)):T|undefined {
  db.exec("SAVEPOINT optional_recontact");
  try {
    const result=task();
    db.exec("RELEASE optional_recontact");
    return result;
  } catch(error) {
    db.exec("ROLLBACK TO optional_recontact; RELEASE optional_recontact");
    onError(error);
    return undefined;
  }
}
