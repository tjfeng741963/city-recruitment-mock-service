import type { DatabaseSync } from "node:sqlite";
import { deviceConstraint, type UserScope } from "../../auth/user-scopes.js";

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

type DeviceHour = { device_code: string; hour: number; count: number };
type ConversationCount = { day: string | null; display_state: string; count: number; invited: number; substantive: number };
type DailyCount = { total: number; invited: number };

export function readStatusDashboard(db: DatabaseSync, scope: UserScope, now: Date) {
  const today = new Date(now.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
  const dayStartMs = Date.parse(today) - SHANGHAI_OFFSET_MS;
  const nowIso = now.toISOString();
  const messageScope = deviceConstraint(scope, "m.device_code");
  const deviceHours = db.prepare(`
    SELECT m.device_code, CAST(strftime('%H', m.created_at, '+8 hours') AS INTEGER) AS hour, COUNT(*) AS count
    FROM agent_messages m
    WHERE date(m.created_at, '+8 hours')=? AND julianday(m.created_at)<=julianday(?)
      AND ((m.direction='inbound' AND m.status IN ('received','sent')) OR (m.direction='outbound' AND m.status='sent'))
      ${messageScope.sql}
    GROUP BY m.device_code, hour
  `).all(today, nowIso, ...messageScope.values) as unknown as DeviceHour[];
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }));
  const deviceTotals = new Map<string, number>();
  let total = 0;
  for (const row of deviceHours) {
    hourly[row.hour].count += row.count;
    deviceTotals.set(row.device_code, (deviceTotals.get(row.device_code) ?? 0) + row.count);
    total += row.count;
  }
  const device_ranking = Array.from(deviceTotals, ([device_code, count]) => ({ device_code, count }))
    .sort((a, b) => b.count - a.count || a.device_code.localeCompare(b.device_code));

  const deviceCode = "json_extract(data_json,'$.device_code')";
  const deviceScope = deviceConstraint(scope, deviceCode);
  const configured = db.prepare(`SELECT ${deviceCode} AS device_code FROM agent_devices WHERE 1=1${deviceScope.sql}`)
    .all(...deviceScope.values) as { device_code: string | null }[];
  const heartbeatScope = deviceConstraint(scope, "device_code");
  const active = new Set(deviceTotals.keys());
  for (const row of db.prepare(`SELECT device_code FROM bridge_devices WHERE heartbeat_at BETWEEN ? AND ?${heartbeatScope.sql}`)
    .all(dayStartMs, now.getTime(), ...heartbeatScope.values)) {
    active.add(String(row.device_code));
  }
  const activeToday = new Set(configured.map(row => row.device_code).filter(code => code && active.has(code))).size;

  const conversationScope = deviceConstraint(scope, "c.device_code");
  // Group by first real inbound message so later messages and confirmations never move the conversation to another day.
  // Agent session keys without device provenance can only be attributed when the external ID is globally unique.
  const counts = db.prepare(`
    WITH first_inbound AS (
      SELECT m.device_code, m.customer_id, date(MIN(julianday(m.created_at)), '+8 hours') AS day,
        MAX(trim(m.content)<>'' AND m.content NOT LIKE '[系统]%' AND m.content NOT LIKE '我已经添加了你%') AS substantive
      FROM agent_messages m
      WHERE m.direction='inbound' AND m.status IN ('received','sent') AND julianday(m.created_at)<=julianday(?)
        ${messageScope.sql}
      GROUP BY m.device_code, m.customer_id
    ), private_conversations AS (
      SELECT c.state, c.recruit_status, f.day, f.substantive,
        (SELECT MAX(CASE WHEN a.arrival_status='arrived' THEN 2 ELSE 1 END)
            FROM agent_archive a
            WHERE (a.interview_confirmed=1 OR a.arrival_status='arrived') AND c.external_conversation_id<>''
              AND ((a.dify_conversation_row_id=c.id AND a.dify_device_code=c.device_code
                    AND a.dify_external_session=c.external_conversation_id)
                OR (a.dify_device_code='' AND a.session_key=c.external_conversation_id
                    AND a.session_key NOT LIKE 'dify:%' AND a.session_key NOT LIKE 'manual:%'
                    AND NOT EXISTS (SELECT 1 FROM agent_conversations other
                      WHERE other.external_conversation_id=c.external_conversation_id AND other.id<>c.id)))
        ) AS archive_status,
        EXISTS (SELECT 1 FROM candidate_events e
          WHERE e.device_code=c.device_code AND e.customer_id=CAST(c.customer_id AS TEXT)
            AND e.event_type IN ('invited','checked_in')
        ) AS invited_before
      FROM agent_conversations c
      LEFT JOIN first_inbound f ON f.device_code=c.device_code AND f.customer_id=c.customer_id
      WHERE COALESCE(c.external_conversation_id,'') NOT LIKE 'group:%'
        AND COALESCE(c.external_conversation_id,'') NOT LIKE 'R:%'
        ${conversationScope.sql}
    ), conversations AS (
      SELECT *, (COALESCE(archive_status,0)>0 OR recruit_status IN ('invited','checked_in')
        OR state IN ('silent_invite','followup_invite')) AS invited_now
      FROM private_conversations
    )
    SELECT day, CASE
        WHEN archive_status=2 OR recruit_status='checked_in' THEN 'checked_in'
        WHEN recruit_status='disqualified' OR state='disqualified' THEN 'disqualified'
        WHEN invited_now THEN 'invited'
        WHEN recruit_status='pending_invite' OR state='pending_invite' THEN 'pending_invite'
        WHEN state IN ('new','waiting','silent','timeout_1','timeout_2','timeout_3','ai_abnormal') THEN state
        ELSE 'active'
      END AS display_state,
      COUNT(*) AS count, SUM(invited_now OR invited_before) AS invited, SUM(substantive) AS substantive
    FROM conversations GROUP BY day, display_state
  `).all(nowIso, ...messageScope.values, ...conversationScope.values) as unknown as ConversationCount[];

  const state_distribution: Record<string, number> = {};
  const monthlyCounts = new Map<string, DailyCount>();
  const week = Array.from({ length: 7 }, (_, index) => new Date(
    dayStartMs + (index - 6) * 86_400_000 + SHANGHAI_OFFSET_MS
  ).toISOString().slice(0, 10));
  const recent = new Map(week.map(day => [day, { total: 0, invited: 0 }]));
  const month = today.slice(0, 7);
  for (const row of counts) {
    state_distribution[row.display_state] = (state_distribution[row.display_state] ?? 0) + row.count;
    const recentDay = row.day && recent.get(row.day);
    if (recentDay) {
      recentDay.total += row.count;
      recentDay.invited += row.invited;
    }
    if (row.day?.startsWith(month)) {
      const point = monthlyCounts.get(row.day) ?? { total: 0, invited: 0 };
      point.total += row.count;
      point.invited += row.invited;
      monthlyCounts.set(row.day, point);
    }
  }
  const daily_trend = Array.from({ length: monthlyCounts.size ? Number(today.slice(-2)) : 0 }, (_, index) => {
    const date = `${month}-${String(index + 1).padStart(2, "0")}`;
    const { total, invited } = monthlyCounts.get(date) ?? { total: 0, invited: 0 };
    return { date, total, invited, rate: total ? Math.round(invited * 1000 / total) / 10 : null };
  });
  return {
    devices: { total: configured.length, active_today: activeToday },
    messages: { total, hourly },
    state_distribution, device_ranking, daily_trend,
    substantive_today: counts.reduce((sum, row) => row.day === today ? sum + row.substantive : sum, 0),
    recent_trend: Array.from(recent, ([date, count]) => ({ date, ...count })),
  };
}
