import { createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { orderedModelChannels, type ModelSlot } from "./model-config.js";

function keyId(db: DatabaseSync, key: string) {
  const { salt } = db.prepare("SELECT salt FROM agent_usage_salt").get() as { salt: Uint8Array };
  return createHmac("sha256", salt).update(key).digest("hex");
}

function tokens(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Counts are taken before reply validation, including billed responses that cannot be sent.
export function recordTokenUsage(db: DatabaseSync, apiKey: string, data: unknown) {
  try {
    const usage = (data as { usage?: Record<string, unknown> } | null)?.usage;
    const input = tokens(usage?.prompt_tokens) ?? tokens(usage?.input_tokens);
    const output = tokens(usage?.completion_tokens) ?? tokens(usage?.output_tokens);
    const total = tokens(usage?.total_tokens) ?? (input !== null && output !== null ? input + output : null);
    db.prepare(`INSERT INTO agent_token_usage
      (key_id,day,input_tokens,output_tokens,total_tokens,requests,missing)
      VALUES (?,date('now','+8 hours'),?,?,?,1,?)
      ON CONFLICT(key_id,day) DO UPDATE SET
        input_tokens=coalesce(input_tokens+excluded.input_tokens,input_tokens,excluded.input_tokens),
        output_tokens=coalesce(output_tokens+excluded.output_tokens,output_tokens,excluded.output_tokens),
        total_tokens=coalesce(total_tokens+excluded.total_tokens,total_tokens,excluded.total_tokens),
        requests=requests+1, missing=missing+excluded.missing`)
      .run(keyId(db, apiKey), input, output, total, Number(total === null));
  } catch {
    // A metering failure must never retry a completed model call.
    console.error("Agent Token 用量写入失败");
  }
}

type Usage = {
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  requests: number;
  missing: number;
};

export function tokenUsage(db: DatabaseSync) {
  const current = new Map<string, ModelSlot[]>();
  const unreadable: ModelSlot[] = [];
  for (const channel of orderedModelChannels(db)) {
    if (!channel.key_configured) continue;
    try {
      const id = keyId(db, channel.resolve().apiKey);
      const slots = current.get(id) ?? [];
      slots.push(channel.slot);
      current.set(id, slots);
    } catch {
      unreadable.push(channel.slot);
    }
  }

  const today = String(db.prepare("SELECT date('now','+8 hours') AS day").get()!.day);
  const totals = db.prepare(`SELECT key_id,
      (SELECT min(id) FROM agent_token_usage first WHERE first.key_id=u.key_id) AS number,
      sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
      sum(total_tokens) AS total_tokens, sum(requests) AS requests, sum(missing) AS missing
    FROM agent_token_usage u WHERE day BETWEEN ? AND ? GROUP BY key_id ORDER BY number`);
  const period = (start: string) => {
    const rows = totals.all(start, today) as Array<Usage & { key_id: string; number: number }>;
    const byId = new Map(rows.map(row => [row.key_id, row]));
    const result = [];
    for (const [id, slots] of current) {
      const row = byId.get(id);
      result.push({ slots, input_tokens: row ? row.input_tokens : 0, output_tokens: row ? row.output_tokens : 0,
        total_tokens: row ? row.total_tokens : 0, requests: row?.requests ?? 0, missing: row?.missing ?? 0 });
    }
    for (const { key_id, number, ...usage } of rows) {
      if (!current.has(key_id)) result.push({ slots: [], legacy: key_id === "legacy", number, ...usage });
    }
    return result;
  };
  return { today: period(today), month: period(today.slice(0, 7) + "-01"), all: period(""), unreadable };
}
