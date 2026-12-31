import { enterpriseContext } from "../../enterprise-context.js";
import { accountExpired } from "../../enterprise.js";
import { replyModePending, replyModeRow } from "../dify/reply-mode-transition.js";
import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { cloudAgentStatus, isAssignedCloudAgent, isCloudAgentPoolMachine } from "./cloud-agent-assignment.js";
import { difyDashboard } from "../dify/dify-context.js";
import { serializeAgentDevice, serializeStatusDashboard } from "../../shared/response-serializers.js";
import { canAccessDevice, deviceConstraint, getUserScope } from "../../auth/user-scopes.js";
import { createHash, randomUUID } from "node:crypto";
import { MessageEventService } from "../messaging/message-events.js";
import { createMessageChannelProvider } from "../messaging/message-channel-provider.js";
import { BridgeError, DeviceBridgeStore } from "../messaging/device-bridge.js";
import { isDirectRecipient, issueRecipientRemark, readRecipientBinding, recipientBindings } from "../messaging/recipient-binding.js";
import { NOOP_NOTIFIER, type StreamNotifier } from "../messaging/stream-events.js";
import { readWeComConfig } from "../wecom/wecom-config.js";
import { listReminderTasks } from "./followup.js";
import { cancelInvalidRecontacts, conversationRecontactStatus } from "../recontact/recontact.js";
import { devicePositionId, loadFactories, parseDeviceData, readDeviceFactoryIds, receptionFactoryIds, resolveDevicePosition } from "../../shared/device-factories.js";
import { resolveDeviceInviteGroup, selectableDeviceInviteGroups } from "../../shared/invite-group.js";
import { activationIssues } from "../../template-checks.js";
import { validateAppointmentSettings } from "./appointment-dispatch.js";
import { readStatusDashboard } from "./status-dashboard.js";
import { accountPaused, replyOwner } from "./reply-owner.js";
import { conversationAttachments, type AttachmentChoice } from "./conversation-attachments.js";
import { receptionSummary, requestRestartResume } from "./client-reply-queue.js";

const ADMIN_REQUIRED = { detail: "Admin access required" } as const;
const manualEventId = (device: string, customer: number, key: string) =>
  `manual-reply:${createHash("sha256").update(`${device}\0${customer}\0${key}`).digest("hex")}`;

/**
 * 服务端自身部署的提交号。镜像构建时由 CI 以 build-arg 传入（Dockerfile →
 * compose → workflow），前端拿它和设备的 client_commit 比对，提示"客户端该更新了"。
 * 本地开发/测试没有这个变量，返回空串，前端不做判断。
 * 每次请求时读取而不是模块加载时固化，测试才能用环境变量覆盖。
 */
const serverCommit = () => (process.env.REA_SERVER_COMMIT ?? "").trim();

const MERGE_DELAY_DEFAULT = 8;
const MERGE_DELAY_MAX = 30;

/**
 * 为什么默认是 8 而不是 0：合并窗口为 0 秒时，客户分两条发来的姓名和手机号
 * 永远进不了同一批（扫描间隔 20 秒，连发两条会落在不同批次），模型只能看到
 * 最后一条，于是反复追问同一个字段。8 秒小于一个扫描周期，能覆盖常见的连发。
 * 非法值回退 8 而不是报错：老配置/脏数据不该让设备保存失败；0 是合法值，
 * 表示运营主动关闭合并等待。
 */
function normalizeMergeDelay(value: unknown): number {
  if (value === undefined || value === null || value === "") return MERGE_DELAY_DEFAULT;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > MERGE_DELAY_MAX) return MERGE_DELAY_DEFAULT;
  return seconds;
}

/**
 * 「重启会话」可以安全解除的 held：只处理发送失败/生成失败导致的暂停。
 *
 * 发送对象待核验、备注冲突这类 held 必须由运营先确认收件人，单纯重置 phase 会让
 * 客户端继续撞同一道拦截，还可能把未确认的消息重发出去，所以这里明确排除。
 */
function restartableHeldError(lastError: string): boolean {
  const error = String(lastError ?? "").trim();
  if (!error) return false;
  if (/待确认发送对象|发送对象|备注|核验|recipient/i.test(error)) return false;
  return /发送|送达|回读|出站|结果未知|超时|timeout|网络|模型输出|生成|messages|llm/i.test(error);
}

function normalizeDevicePosition(
  db: DatabaseSync,
  data: Record<string, unknown>,
  factoryIds: number[],
  positionWasSubmitted: boolean,
): void {
  const raw = data.position_id;
  const requested = raw === null || raw === "" || raw === undefined ? 0 : Number(raw);
  if (!Number.isSafeInteger(requested) || requested < 0) {
    if (positionWasSubmitted) throw new Error("position_id 必须是正整数或留空");
    delete data.position_id;
    return;
  }
  let positionId = requested;
  if (positionId > 0) {
    const position = db.prepare("SELECT factory_id FROM service_positions WHERE id=? AND status='enabled'")
      .get(positionId) as { factory_id: number | null } | undefined;
    if (!position) throw new Error("绑定的岗位不存在或已停用");
    if (factoryIds.length && position.factory_id !== null && !factoryIds.includes(Number(position.factory_id))) {
      if (positionWasSubmitted) throw new Error("绑定岗位必须属于已绑定工厂");
      positionId = 0;
    }
  }
  if (!positionId && factoryIds.length) {
    const placeholders = factoryIds.map(() => "?").join(",");
    const replacement = db.prepare(
      `SELECT id FROM service_positions WHERE status='enabled' AND factory_id IN (${placeholders}) ORDER BY id LIMIT 1`,
    ).get(...factoryIds) as { id: number } | undefined;
    positionId = Number(replacement?.id ?? 0);
  }
  if (positionId > 0) data.position_id = positionId;
  else delete data.position_id;
}

const VERIFY_CODE_TTL_MS = 120_000;
const VERIFY_LOGIN_WAIT_MS = 60_000;
type LoginVerification = {
  code?: string;
  submittedAt: number;
  receivedAt?: number;
  cleanup: ReturnType<typeof setTimeout>;
};

export function registerAgentRoutes(app: FastifyInstance, db: DatabaseSync, notifier: StreamNotifier = NOOP_NOTIFIER) {
  const messageChannel = createMessageChannelProvider(undefined, db);
  const messageEvents = new MessageEventService(db, { webhookSecret: process.env.REA_WEBHOOK_SECRET ?? "local-webhook-secret" });
  const bridgeStore = new DeviceBridgeStore(db, Date.now, notifier);
  const loginVerifications = new Map<string, LoginVerification>();
  function clearLoginVerification(deviceCode: string): void {
    clearTimeout(loginVerifications.get(deviceCode)?.cleanup);
    loginVerifications.delete(deviceCode);
  }
  app.addHook("onClose", async () => {
    for (const code of loginVerifications.keys()) clearLoginVerification(code);
  });
  // 生产配置 REA_MESSAGE_CHANNEL_PROVIDER=bridge 时，人工回复不能再走
  // DeviceBridgeChannelProvider 的「入队后同步等 30 秒回执」——键鼠客户端不是
  // 常驻 claim 的，等待必然超时并回 502，消息看着像失败。改成入队即返回
  // 202，由客户端 claim → 键鼠发送 → receipts 回执把状态推进到 sent。
  // 配了微信客服（WeCom）时保持原通道，不能把客服消息塞进设备队列。
  const queueBridge = (() => {
    // 默认 bridge（2026-11-18 青冥实测）：本系统只有设备桥接一种真实发送
    // 通道，env 丢失/未设时也必须走 bridge——mock 只在显式设置时用，
    // 否则 manual-reply 会静默落到 mock 死信（线上「指令不动」的根因）。
    if ((process.env.REA_MESSAGE_CHANNEL_PROVIDER ?? "bridge") !== "bridge") return null;
    try { return readWeComConfig() ? null : bridgeStore; } catch { return null; }
  })();
  // 人工作为 Outbound 入队：写 message_events/message_deliveries/bridge_commands，
  // 同时先把 agent_messages(status=queued) 与会话 last_msg 落库，界面立刻可见。
  // 设备回执成功后再由 DeviceBridgeStore.receipt 推进为 sent。
  const enqueueManualMessage = (deviceCode: string, customerId: number, content: string, suppliedKey: string,
    options: { attachmentJson?: string; afterCommandId?: string; batch?: boolean } = {}) => {
    const account = bridgeStore.status(deviceCode)?.account_id ?? "";
    const contact = db.prepare("SELECT contact_id FROM bridge_contacts WHERE device_code=? AND customer_id=?")
      .get(deviceCode, customerId);
    const binding = account && contact?.contact_id
      ? readRecipientBinding(db, deviceCode, account, String(contact.contact_id)) : undefined;
    if (binding && binding.status !== "verified") {
      throw new BridgeError("请先确认企微发送对象", 409);
    }
    const idempotencyKey = suppliedKey.trim() || randomUUID();
    const eventId = manualEventId(deviceCode, customerId, idempotencyKey);
    const sourceEventId = `${eventId}:outbound`;
    messageEvents.recordEvent({ eventId, eventType: "agent.manual_reply", direction: "outbound", deviceCode, customerId, payload: { device_code: deviceCode, customer_id: customerId, content } });

    let delivery = db.prepare("SELECT id,status,content FROM message_deliveries WHERE event_id=? AND customer_id=? ORDER BY id LIMIT 1").get(eventId, customerId) as { id: number; status: string; content: string } | undefined;
    if (delivery && delivery.content !== content) throw new BridgeError("Idempotency key was already used with different content", 409);
    if (!delivery) {
      const created = messageEvents.createDelivery({ eventId, deviceCode, customerId, content });
      delivery = db.prepare("SELECT id,status,content FROM message_deliveries WHERE id=?").get(created.delivery_id) as { id: number; status: string; content: string };
    }

    let command = bridgeStore.enqueue({ deviceCode, customerId, content, idempotencyKey: eventId }, options);
    // 上一次设备回执 failed（没发出去）时，同一个幂等键应允许重新入队，
    // 否则界面重试会永远停在失败状态。unknown 表示可能已经发出，不自动重发。
    const retrying = !options.batch && command.status === "failed";
    if (retrying) {
      db.prepare("UPDATE bridge_commands SET status='queued',lease_token='',lease_until=0,message_id='',receipt_at=NULL WHERE id=?").run(command.id);
      command = bridgeStore.command(command.id)!;
    }

    const now = new Date().toISOString();
    const inserted = db.prepare("INSERT OR IGNORE INTO agent_messages(device_code,customer_id,direction,content,status,created_at,source_event_id) VALUES (?,?,'outbound',?,?,?,?)")
      .run(deviceCode, customerId, content, "queued", now, sourceEventId);
    if (command.status === "queued") db.prepare("UPDATE agent_messages SET status='queued' WHERE source_event_id=?").run(sourceEventId);
    const message = db.prepare("SELECT id,device_code,customer_id,direction,content,status,created_at FROM agent_messages WHERE source_event_id=? AND direction='outbound'").get(sourceEventId);
    if (Number(inserted.changes) === 1 || retrying) db.prepare("UPDATE agent_conversations SET last_msg=?,last_msg_at=?,updated_at=? WHERE device_code=? AND customer_id=? AND (last_msg_at IS NULL OR julianday(last_msg_at)<=julianday(?))")
      .run(content, now, now, deviceCode, customerId, now);
    // Push the queued command so the sender's other tabs (and the injected
    // client's UI) see "sending" immediately instead of on the next poll. A
    // retried idempotency key re-uses the message row, so only a fresh insert
    // produces message.created — no duplicated bubbles on replay.
    const publish = () => {
      notifier.commandUpdated(deviceCode, { id: command.id, customer_id: customerId, status: command.status, error: command.error || null });
      if (Number(inserted.changes) === 1) notifier.messageCreated(deviceCode, customerId, sourceEventId);
    };
    if (!options.batch) publish();
    return { command, message: message as Record<string, unknown>, publish };
  };
  const canControlConversation = (request: import("fastify").FastifyRequest<{ Params: { id: string } }>, deviceCode: string) => {
    const company = enterpriseContext.getStore();
    if (company) {
      const account = company.platform.prepare("SELECT expires_on FROM enterprise_account WHERE enterprise_id=? AND account_code=?")
        .get(company.id, deviceCode);
      if (!account || accountExpired(account.expires_on)) return false;
    }
    if (request.auth) return canAccessDevice(getUserScope(db, request.auth), deviceCode);
    const header = request.headers.authorization;
    if (!header?.startsWith("Bearer ") || !bridgeStore.authenticate(deviceCode, header.slice(7))) return false;
    return Boolean(db.prepare(`SELECT 1 FROM agent_conversations c JOIN bridge_devices b
      ON b.device_code=c.device_code AND b.account_id=c.account_id AND b.account_id<>''
      JOIN agent_devices d ON d.data_json->>'device_code'=c.device_code AND d.status='enabled'
      WHERE c.device_code=? AND c.customer_id=?`).get(deviceCode, Number(request.params.id)));
  };
  // Target envelope has no `total`; each item carries the Dify config fields:
  // id, device_code, name, dify_url, dify_key, recruiter_id, status, online,
  // mode, config, last_online, created_at, last_offline, queue_depth, queue_stale
  app.get<{ Querystring: { my?: string } }>("/api/v1/agent/devices", async (request) => {
    const rows = db.prepare("SELECT * FROM agent_devices ORDER BY id DESC").all() as Array<Record<string, unknown>>;
    const scope = getUserScope(db, request.auth!);
    return {
      // 过滤必须放在 serializeAgentDevice() 之后：表里没有 device_code 列，
      // 它是 serialize 时从 data_json 里提出来的。直接过滤原始 row 会拿到
      // undefined，把受限用户的设备列表整片滤空（CI 实测 expected [] 即此因）。
      // serialize 的声明类型不含 device_code，故显式放宽为字典以通过 typecheck。
      items: rows
        .map((row) => {
          const data = parseDeviceData(row.data_json);
          const serialized = serializeAgentDevice(row) as Record<string, unknown>;
          const deviceCode = String(serialized.device_code ?? "");
          // 队列积压：ConversationView 的「队列 N」直接读 queue_depth，但 agent_devices
          // 没有这一列，必须在列表接口里按设备实时统计，否则永远显示 0、运营看不到积压。
          // 设备量少，逐台子查询即可，不做 JOIN 优化。
          const queueDepth = db.prepare(
            "SELECT COUNT(*) AS n FROM bridge_commands WHERE device_code=? AND status IN ('queued','claimed')",
          ).get(deviceCode) as { n: number };
          serialized.queue_depth = Number(queueDepth.n);
          const clientQueue=db.prepare(`SELECT q.total,q.received_at,q.observed_at FROM client_reply_queue q
            JOIN bridge_devices b ON b.device_code=q.device_code AND b.account_id=q.account_id WHERE q.device_code=?`).get(deviceCode);
          if (clientQueue) {
            serialized.client_queue_depth=Number(clientQueue.total);
            serialized.client_queue_stale=Date.now()-Number(clientQueue.received_at)>60_000 || Date.now()-Number(clientQueue.observed_at)>90_000;
          }
          const mode = replyModeRow(db, String(serialized.device_code ?? ""));
          if (mode) serialized.reply_provider = mode.effective;
          const factoryIds = receptionFactoryIds(db, data, serialized.reply_provider);
          serialized.position_id = resolveDevicePosition(db, data, serialized.reply_provider);
          const bridge = bridgeStore.status(String(serialized.device_code ?? ""));
          if (bridge) {
            const health = bridgeStore.runtimeHealth(String(serialized.device_code ?? ""));
            if (health) serialized.windows_runtime = health;
            serialized.reception = receptionSummary(db, deviceCode, bridge.account_id, Date.now(), bridgeStore.receptionBlock(deviceCode));
            const fresh = bridge.heartbeat_at > 0 && Date.now() - bridge.heartbeat_at <= 60_000;
            const online = row.status === "enabled" && fresh && bridge.state === "online";
            Object.assign(serialized, {
              status: online, online,
              bridge_state: fresh && row.status === "enabled" ? bridge.state : "offline",
              last_heartbeat_at: bridge.heartbeat_at > 0 ? new Date(bridge.heartbeat_at).toISOString() : null,
              // 客户端上报的安装版本；空串表示旧版客户端还没上报
              client_commit: bridge.client_commit ?? "",
            });
          }
          return { ...serialized, is_enabled: row.status === "enabled",
            cloud_assignment: cloudAgentStatus(db, Number(row.id), String(serialized.device_code ?? ""), row.status === "enabled"),
            factory_ids: factoryIds, factories: loadFactories(db, factoryIds) };
        })
        // 过滤参数用显式断言：展开后的对象类型不带索引签名，
        // 直接取 device_code 会报 TS2339（与运行时无关，纯粹是类型推断的坑）。
        .filter((row) => {
          const code = String((row as Record<string, unknown>).device_code ?? "");
          return !isCloudAgentPoolMachine(code) && canAccessDevice(scope, code);
        }),
      // 设备页据此判断"客户端版本与服务器不一致"，避免运营把"功能没生效"
      // 误当成后端问题。空串表示当前镜像没有注入提交号（本地/测试）。
      server_commit: serverCommit(),
    };
  });
  app.post<{ Body: Record<string, unknown> }>("/api/v1/agent/devices", async (request, reply) => {
    if (request.auth?.role !== "admin") return reply.code(403).send({ detail: "Admin required to create devices" });
    const deviceName = String(request.body?.device_name ?? request.body?.name ?? "").trim() || `device-${Date.now()}`;
    // observe_only 默认 true：服务端 automation 只负责「记录 + 可选生成指令」，
    // 真正能把消息发出去的是客户端键鼠。两者同时开 = 客户收到两条回复
    // （同一会话状态被推进两次，左边一句右边一句），11-13 实机踩过。
    // 与 /bridge/devices/:code/register 的自注册路径保持一致：那里也写 true。
    // 只有调用方明确传 observe_only:false 时（企微官方客服 API 通道）才放行。
    const data = { observe_only: true, ...(request.body ?? {}) } as Record<string, unknown>;
    delete data.config_sync; // 仅对应设备令牌的专用上报接口可生成配置同步证据。
    delete data.agent_position_id;
    delete data.expected_reply_provider;
    delete data.position_ids;
    const factoryIds = readDeviceFactoryIds(db, data.factory_ids);
    if (factoryIds.length > 1) return reply.code(422).send({ detail: "系统 Agent 只能绑定一个岗位" });
    try {
      normalizeDevicePosition(db, data, factoryIds, "position_id" in (request.body ?? {}));
    } catch (error) {
      return reply.code(422).send({ detail: error instanceof Error ? error.message : String(error) });
    }
    if ("factory_ids" in (request.body ?? {})) data.factory_ids = factoryIds;
    delete data.reply_provider; // 来源只能经专用管理员接口设置
    // 新设备也把合并窗口落库：缺省 8 秒，避免老逻辑里「没配 = 0 秒」。
    data.merge_delay = normalizeMergeDelay(data.merge_delay ?? data.merge_delay_seconds);
    delete data.merge_delay_seconds;
    const appointmentError = validateAppointmentSettings(db, data);
    if (appointmentError) return reply.code(422).send({ detail: appointmentError });
    return db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,?,?) RETURNING *")
      .get(deviceName, String(request.body?.status ?? "enabled"), JSON.stringify(data));
  });
  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>("/api/v1/agent/devices/:id", async (request, reply) => {
    const id = Number(request.params.id);
    const row = db.prepare("SELECT data_json FROM agent_devices WHERE id=?").get(id) as { data_json: string } | undefined;
    const data = row ? (JSON.parse(row.data_json || "{}") as Record<string, unknown>) : {};
    if (!row || !canAccessDevice(getUserScope(db, request.auth!), String(data.device_code ?? ""))) {
      return reply.code(404).send({ detail: "设备不存在" });
    }
    const body = request.body ?? {};
    if (Object.hasOwn(body, "device_code") && body.device_code !== data.device_code &&
        db.prepare("SELECT 1 FROM cloud_agent_assignments WHERE account_id=?").get(id)) {
      return reply.code(409).send({ detail: "云上 Agent 申请已登记，请保留原客户端标识" });
    }
    const merged = { ...data, ...body } as Record<string, unknown>;
    const code = String(data.device_code ?? "");
    let previousGroupName = "";
    if (Object.hasOwn(body, "group_chat")) {
      const group = typeof body.group_chat === "string" ? body.group_chat.trim() : null;
      const changed = group !== data.group_chat;
      const resolved = group && resolveDeviceInviteGroup(db, String(merged.device_code ?? ""), group);
      if (group === null || (group && changed && !resolved)) {
        return reply.code(422).send({ detail: "找不到该账号已同步的唯一企微群，请从群列表重新选择。" });
      }
      merged.group_chat = resolved ? resolved.conv_id : group;
      if (resolved && merged.device_code === code && data.group_chat === resolved.name) previousGroupName = resolved.name;
    }
    const mode = replyModeRow(db, code);
    const provider = (mode?.effective ?? data.reply_provider) === "dify" ? "dify" : "agent";
    const hasPosition = Object.hasOwn(body, "position_id");
    const hasFactories = Object.hasOwn(body, "factory_ids");
    delete merged.expected_reply_provider;
    delete merged.position_ids;
    if ((hasPosition || hasFactories) && replyModePending(db, code)) {
      return reply.code(409).send({ detail: "回复来源正在切换，请在切换完成后保存岗位" });
    }
    if ((hasPosition || hasFactories) && body.expected_reply_provider !== undefined && body.expected_reply_provider !== provider) {
      return reply.code(409).send({ detail: "回复来源已变化，请关闭接待设置后重新打开" });
    }
    if (Object.hasOwn(data, "agent_position_id")) merged.agent_position_id = data.agent_position_id;
    else delete merged.agent_position_id;
    if (data.config_sync === undefined) delete merged.config_sync;
    else merged.config_sync = data.config_sync;
    if (data.reply_provider === undefined) delete merged.reply_provider;
    else merged.reply_provider = data.reply_provider;
    // Dify 的连接配置由服务端统一维护。
    for (const key of ["dify_url", "dify_key", "dify_key_env"]) delete merged[key];
    try {
      if (hasPosition || hasFactories) {
        const factoryIds = hasFactories ? readDeviceFactoryIds(db, body.factory_ids) : [];
        if (provider === "agent" && factoryIds.length > 1) throw new Error("系统 Agent 只能绑定一个岗位");
        const legacyFactoryUpdate = !hasPosition && !mode && data.reply_provider === undefined
          && !Object.hasOwn(data, "agent_position_id") && readDeviceFactoryIds(db, data.factory_ids).length <= 1;
        if (provider === "dify" || legacyFactoryUpdate) {
          if (provider === "dify" && !Object.hasOwn(data, "agent_position_id")) {
            merged.agent_position_id = resolveDevicePosition(db, data, "agent") || null;
          }
          if (hasFactories) merged.factory_ids = factoryIds;
          normalizeDevicePosition(db, merged, readDeviceFactoryIds(db, merged.factory_ids), hasPosition);
        } else {
          const binding = { position_id: hasPosition ? body.position_id : null };
          if (!hasPosition && !factoryIds.length) binding.position_id = resolveDevicePosition(db, data, "agent");
          normalizeDevicePosition(db, binding, factoryIds, hasPosition);
          merged.agent_position_id = binding.position_id ?? null;
          if (!Object.hasOwn(data, "position_id") && !readDeviceFactoryIds(db, data.factory_ids).length && binding.position_id) {
            merged.position_id = binding.position_id;
          } else {
            merged.position_id = data.position_id;
          }
          merged.factory_ids = data.factory_ids;
        }
      }
    } catch (error) {
      return reply.code(422).send({ detail: error instanceof Error ? error.message : String(error) });
    }
    // 品类必填（2026-11-13 与 HR 对齐）：一个微信号只做一个板块，没有综合号。
    // 只在本次请求显式提交了 vertical_id 时校验，避免老客户端改别的字段被挡。
    if ("vertical_id" in (request.body ?? {})) {
      const verticalId = Number(merged.vertical_id);
      if (!Number.isInteger(verticalId) || verticalId <= 0) {
        return reply.code(422).send({ detail: "vertical_id is required: 一个微信号只能属于一个板块" });
      }
      const exists = db.prepare("SELECT 1 AS ok FROM vertical WHERE id=? AND status<>'deleted'").get(verticalId);
      if (!exists) return reply.code(422).send({ detail: "Unknown vertical_id" });
    }
    // 保存接口接收并持久化合并窗口：非法值（如 35）回退 8，0 表示运营主动关闭。
    if (Object.hasOwn(body, "merge_delay")) merged.merge_delay = normalizeMergeDelay(body.merge_delay);
    else if (Object.hasOwn(body, "merge_delay_seconds")) merged.merge_delay = normalizeMergeDelay(body.merge_delay_seconds);
    else if (merged.merge_delay === undefined && data.merge_delay_seconds !== undefined) {
      // 老数据只有 merge_delay_seconds：顺手迁成新键，避免下一次读取又回到默认值。
      merged.merge_delay = normalizeMergeDelay(data.merge_delay_seconds);
    }
    delete merged.merge_delay_seconds;
    const appointmentError = validateAppointmentSettings(db, merged, data);
    if (appointmentError) return reply.code(422).send({ detail: appointmentError });
    if (provider === "agent" && (hasPosition || hasFactories || body.status === "enabled" || Object.hasOwn(body, "group_chat"))
      && body.status !== "disabled" && !accountPaused(db, String(merged.device_code ?? ""))) {
      const position = resolveDevicePosition(db, merged, provider);
      const issues = activationIssues(db, position, String(merged.device_code ?? ""), merged);
      if (issues.length) return reply.code(422).send({ detail: issues.map(item => item.detail).join("。"), checks: issues });
    }
    const result = db.prepare("UPDATE agent_devices SET device_name=COALESCE(?,device_name),status=COALESCE(?,status),data_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
      .run(typeof request.body?.device_name === "string" ? request.body.device_name : null, typeof request.body?.status === "string" ? request.body.status : null, JSON.stringify(merged), id);
    // Re-selecting the same saved Dify group upgrades the reference, not the recipient.
    if (result.changes && provider === "dify" && previousGroupName) {
      const currentAccount = bridgeStore.status(code)?.account_id;
      if (currentAccount) db.prepare(`UPDATE agent_archive SET dify_notify_binding=?
        WHERE dify_device_code=? AND dify_account_id=? AND dify_notify_binding=? AND dify_notify_content<>''`)
        .run(String(merged.group_chat), code, currentAccount, previousGroupName);
    }
    return result.changes ? db.prepare("SELECT * FROM agent_devices WHERE id=?").get(id) : reply.code(404).send({ detail: "设备不存在" });
  });
  // The target 404s on a missing row; returning {success:false} with 200 is a
  // parity bug (verified: DELETE /agent/devices/999999 -> 404 "Device not found").
  app.delete<{ Params: { id: string } }>("/api/v1/agent/devices/:id", async (request, reply) => {
    const id = Number(request.params.id);
    const row = db.prepare("SELECT data_json FROM agent_devices WHERE id=?").get(id) as { data_json: string } | undefined;
    const data = row ? JSON.parse(row.data_json || "{}") as Record<string, unknown> : {};
    if (!row || !canAccessDevice(getUserScope(db, request.auth!), String(data.device_code ?? ""))) return reply.code(404).send({ detail: "Device not found" });
    if (db.prepare("SELECT 1 FROM cloud_agent_assignments WHERE account_id=? AND machine_code IS NOT NULL").get(id)) {
      return reply.code(409).send({ detail: "该账号已分配云电脑，请联系管理员处理" });
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = db.prepare("DELETE FROM agent_devices WHERE id=?").run(id);
      if (result.changes) {
        const code = String(data.device_code ?? "");
        db.prepare("DELETE FROM reply_mode_transition WHERE device_code=?").run(code);
        db.prepare("DELETE FROM windows_runtime_health WHERE device_code=?").run(code);
        db.prepare("DELETE FROM device_group_chats WHERE device_code=?").run(code);
        db.prepare("DELETE FROM device_group_snapshots WHERE device_code=?").run(code);
      }
      db.exec("COMMIT");
      return result.changes ? { success: true } : reply.code(404).send({ detail: "Device not found" });
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  // 后台运营总览（监控看板页注入卡片的数据源，admin-enhancements.js 调用）。
  // 原 admin-overview 模块在接口精简时删除，这里按卡片需要的 11 个计数重建，
  // 口径：jobs.queued=待重试 / jobs.failed=失败 / webhook_logs.rejected=拒绝回调。
  app.get("/api/v1/admin/overview", async (request, reply) => {
    if (request.auth?.role !== "admin") return reply.code(403).send({ detail: "Admin access required" });
    const one = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
    return {
      total_users: one("SELECT COUNT(*) AS n FROM users"),
      active_users: one("SELECT COUNT(*) AS n FROM users WHERE is_active=1"),
      recruiters: one("SELECT COUNT(*) AS n FROM recruiters"),
      cities: one("SELECT COUNT(*) AS n FROM cities"),
      positions: one("SELECT COUNT(*) AS n FROM service_positions"),
      devices: one("SELECT COUNT(*) AS n FROM agent_devices"),
      conversations: one("SELECT COUNT(*) AS n FROM agent_conversations"),
      pending_activations: one("SELECT COUNT(*) AS n FROM activation_devices WHERE status='pending'"),
      retry_jobs: one("SELECT COUNT(*) AS n FROM jobs WHERE status='queued'"),
      dead_jobs: one("SELECT COUNT(*) AS n FROM jobs WHERE status='failed'"),
      rejected_webhooks: one("SELECT COUNT(*) AS n FROM webhook_logs WHERE status='rejected'"),
    };
  });
  // 管理端读取设备上报的企微群聊清单（面试登记面板下拉自选绑定群聊）。
  app.get<{ Params: { code: string } }>("/api/v1/agent/devices/:code/groups", async (request, reply) => {
    const code = String(request.params.code);
    if (!canAccessDevice(getUserScope(db, request.auth!), code)) {
      return reply.code(403).send({ detail: "Device scope required" });
    }
    const selectable = selectableDeviceInviteGroups(db, code);
    const reported = bridgeStore.listGroups(code);
    const ids = new Set(selectable.map(group => group.conv_id));
    const sync = bridgeStore.groupSync(code);
    return {
      ...sync,
      sync_state: sync.sync_state === "waiting" && !reported.length && selectable.length ? "legacy" : sync.sync_state,
      items: (reported.length ? reported : selectable).map(group => ({ ...group, selectable: ids.has(group.conv_id) })),
    };
  });
  // 登录二维码的网页读取口。设备用自己的桥接令牌 POST 上传（见 device-bridge.routes.ts），
  // 网页这一侧用用户 JWT 读——二维码等同于登录凭证，拿到就能顶替这个号登录，不能公开。
  app.get<{ Params: { code: string } }>("/api/v1/agent/devices/:code/login-qr", async (request, reply) => {
    const code = String(request.params.code);
    if (!canAccessDevice(getUserScope(db, request.auth!), code)) {
      return reply.code(403).send({ detail: "Device scope required" });
    }
    reply.header("Cache-Control", "no-store");
    const now = Date.now();
    const enabled = bridgeStore.enabled(code);
    const bridge = bridgeStore.status(code);
    const runtime = bridgeStore.runtimeHealth(code);
    const frame = bridgeStore.loginQr(code);
    // 最近一条「刷新二维码」指令的执行结果：网页据此显示失败原因。
    // 没有这条记录时返回 null，前端不显示任何额外提示。
    const refreshRow = db
      .prepare(
        `SELECT status,error,created_at,receipt_at FROM bridge_commands
          WHERE device_code=? AND kind='refresh_login_qr' ORDER BY created_at DESC LIMIT 1`,
      )
      .get(code) as
      | { status: string; error: string; created_at: number; receipt_at: number | null }
      | undefined;
    const lastRefresh = refreshRow
      ? {
          status: String(refreshRow.status),
          error: String(refreshRow.error || ""),
          at: new Date(Number(refreshRow.receipt_at || refreshRow.created_at)).toISOString(),
        }
      : null;
    const frameAt = frame ? Date.parse(frame.updated_at.replace(" ", "T") + "Z") : 0;
    const heartbeatFresh = Boolean(bridge?.heartbeat_at && now - bridge.heartbeat_at <= 60_000);
    const frameFresh = frame && Number.isFinite(frameAt) && now - frameAt < 120_000;
    if (!enabled) return { available: false, login_status: "device_disabled", last_refresh: lastRefresh };
    if (runtime?.connected && runtime.reason === "authorization") {
      return { available: false, login_status: "authorization_failed", last_refresh: lastRefresh };
    }
    if (!frameFresh && bridge && heartbeatFresh && bridge.state === "online" && bridge.account_id &&
        (!runtime || runtime.wecom_available)) {
      clearLoginVerification(code);
      return { available: false, login_status: "logged_in", last_refresh: lastRefresh };
    }
    const verification = loginVerifications.get(code);
    const verificationStatus = verification?.receivedAt !== undefined
      ? { verification_status: now - verification.receivedAt < VERIFY_LOGIN_WAIT_MS ? "received" : "unconfirmed" }
      : verification
        ? { verification_status: now - verification.submittedAt < VERIFY_CODE_TTL_MS ? "pending" : "expired" }
        : {};
    if (!frameFresh) {
      const login_status = heartbeatFresh
        ? bridge?.state === "scanning" && frame ? "qr_expired" : "waiting_for_qr"
        : bridge?.heartbeat_at ? "disconnected" : frame ? "qr_expired" : "waiting_for_qr";
      return { available: false, login_status, last_refresh: lastRefresh, ...verificationStatus };
    }
    const row = frame;
    return {
      available: true,
      login_status: "waiting_for_scan",
      last_refresh: lastRefresh,
      ...verificationStatus,
      // 直接给 data URL，前端 <img src> 拿来即用，不用再拼前缀
      image: row.image_b64.startsWith("data:") ? row.image_b64 : `data:image/png;base64,${row.image_b64}`,
      width: row.width,
      height: row.height,
      captured_at: row.captured_at,
    };
  });

  /**
   * 让客户端刷新登录二维码（2026-11-23）。
   *
   * 网页上的「刷新」以前只重新 GET 上面那个缓存帧，客户端 30 秒才推一次，
   * 所以点了像没反应。这里下发一条 kind=refresh_login_qr 的桥接指令，客户端
   * 领到后点企微登录窗的「刷新」，再立即截一帧新码上传。
   *
   * 幂等：同一设备 60 秒内重复点只入队一条，deduped=true 让前端提示
   * 「刚刚已请求，正在刷新」而不是报错。
   */
  app.post<{ Params: { code: string } }>(
    "/api/v1/agent/devices/:code/login-qr/refresh",
    async (request, reply) => {
      const code = String(request.params.code);
      if (!canAccessDevice(getUserScope(db, request.auth!), code)) {
        return reply.code(403).send({ detail: "Device scope required" });
      }
      const device = db
        .prepare("SELECT status FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?")
        .get(code) as { status: string } | undefined;
      if (!device) return reply.code(404).send({ detail: "设备不存在" });
      if (String(device.status) !== "enabled") return reply.code(409).send({ detail: "设备已停用，启用后才能刷新二维码" });
      if (isAssignedCloudAgent(db, code)) return reply.code(409).send({ detail: "试运行期间请在云电脑的企微登录窗口刷新二维码" });
      // 二维码过期=未登录，设备在服务端就是 offline/scanning，不能按 online 拦。
      // 只要求心跳新鲜（60 秒内），证明客户端进程和网络都活着、指令领得走。
      const bridge = bridgeStore.status(code);
      const heartbeatFresh = Boolean(bridge?.heartbeat_at && Date.now() - Number(bridge.heartbeat_at) <= 60_000);
      if (!heartbeatFresh) {
        return reply.code(409).send({ detail: "客户端心跳已超过 60 秒，刷新指令发不出去；请确认 Win 上客户端已启动" });
      }
      try {
        const { command, created } = bridgeStore.enqueueRefreshQr(code);
        return { queued: true, command_id: command.id, deduped: !created };
      } catch (error) {
        return reply.code(500).send({ detail: `指令入队失败：${(error as Error).message}` });
      }
    },
  );

  /**
   * 给客户设置备注（2026-11-25）。
   *
   * 同名撞车时搜索框分不清是哪个人，最稳的办法是给客户设一个唯一备注。
   * 这里只负责入队 kind=set_remark，真正的界面操作由客户端在**同一条指令泵**
   * 里执行（和发消息串行，不抢焦点），执行完回读本地库确认再回执。
   */
  app.post<{ Params: { code: string }; Body: Record<string, unknown> }>(
    "/api/v1/agent/devices/:code/remark",
    async (request, reply) => {
      const code = String(request.params.code);
      if (!canAccessDevice(getUserScope(db, request.auth!), code)) {
        return reply.code(403).send({ detail: "Device scope required" });
      }
      if (!bridgeStore.enabled(code)) return reply.code(404).send({ detail: "设备不存在或已停用" });
      const body = request.body ?? {};
      const name = String(body.name ?? "").trim();
      const remark = String(body.remark ?? "").trim();
      if (!name) return reply.code(422).send({ detail: "缺少客户名，无法定位" });
      if (!remark) return reply.code(422).send({ detail: "备注不能为空" });
      if (remark.length > 32) return reply.code(422).send({ detail: "备注最多 32 个字" });
      const bridge = bridgeStore.status(code);
      const fresh = Boolean(bridge?.heartbeat_at && Date.now() - Number(bridge.heartbeat_at) <= 60_000);
      if (!fresh) return reply.code(409).send({ detail: "客户端心跳已超过 60 秒，指令发不出去；请确认 Win 上客户端已启动" });
      try {
        const command = bridgeStore.enqueueSetRemark(code, {
          name,
          remark,
          conversation_id: String(body.conversation_id ?? ""),
          user_id: String(body.user_id ?? ""),
        });
        return { queued: true, command_id: command.id };
      } catch (error) {
        return reply.code(500).send({ detail: `指令入队失败：${(error as Error).message}` });
      }
    },
  );

  // 网页提交，目标设备凭桥接令牌领取一次。验证码只在内存中短暂保留。
  app.post<{ Params: { code: string }; Body: Record<string, unknown> }>(
    "/api/v1/agent/devices/:code/verify-code",    async (request, reply) => {
      const code = String(request.params.code);
      if (!canAccessDevice(getUserScope(db, request.auth!), code)) {
        return reply.code(403).send({ detail: "Device scope required" });
      }
      if (!bridgeStore.enabled(code)) {
        return reply.code(409).send({ detail: "设备不存在或已停用" });
      }
      const verify = String((request.body ?? {}).code ?? "").trim();
      if (!/^\d{4,8}$/.test(verify)) {
        return reply.code(422).send({ detail: "验证码必须是 4-8 位数字" });
      }
      clearLoginVerification(code);
      const cleanup = setTimeout(() => {
        const verification = loginVerifications.get(code);
        if (!verification) return;
        delete verification.code;
        verification.cleanup = setTimeout(() => loginVerifications.delete(code), 300_000).unref();
      }, VERIFY_CODE_TTL_MS).unref();
      loginVerifications.set(code, { code: verify, submittedAt: Date.now(), cleanup });
      return { ok: true, verification_status: "pending" };
    },
  );

  app.get<{ Params: { code: string } }>(
    "/api/v1/agent/devices/:code/verify-code",
    async (request, reply) => {
      const code = String(request.params.code);
      reply.header("Cache-Control", "no-store");
      const token = (request.headers.authorization ?? "").replace(/^Bearer /, "").trim();
      if (!token || !bridgeStore.authenticate(code, token) || !bridgeStore.enabled(code)) {
        return reply.code(403).send({ detail: "Device token required" });
      }
      const verification = loginVerifications.get(code);
      if (!verification?.code) return { available: false };
      const verify = verification.code;
      delete verification.code;
      const now = Date.now();
      if (now - verification.submittedAt >= VERIFY_CODE_TTL_MS) return { available: false };
      verification.receivedAt = now;
      return { available: true, code: verify, at: new Date(verification.submittedAt).toISOString() };
    },
  );
  // 本地新增，目标站契约里没有这条（7 轮 parity 快照均未抓到同类端点）——
  // 纯运维工具：管理员在后台填完某设备自己的 dify_url/dify_key 后，一键验证能否连上，
  // 不用等真实客户发消息才发现配置错了。调用既有的 DifyProvider.healthCheck()，不新建逻辑。
  app.get<{ Querystring: { device_code?: string } }>("/api/v1/agent/conversations", async (request, reply) => {
    const deviceCode = request.query.device_code ?? "";
    if (!canAccessDevice(getUserScope(db, request.auth!), deviceCode)) {
      return reply.code(403).send({ detail: "Device scope required" });
    }
    bridgeStore.expireClaims(deviceCode);
    const account = bridgeStore.status(deviceCode)?.account_id ?? "";
    const bindings = new Map((account ? recipientBindings(db, deviceCode, account) : [])
      .map(({ conversation_id, status, remark }) => [conversation_id, { status, remark }]));
    // 回复归属所需的账号暂停与老客户名单在循环外各查一次，再按会话键在内存里匹配；
    // 之前每个会话各查两次库，100 个会话就是 200 次查询。
    const device = db.prepare("SELECT tenant_id, account_id FROM bridge_devices WHERE device_code=?")
      .get(deviceCode) as { tenant_id: number; account_id: string } | undefined;
    const paused = Number((db.prepare("SELECT paused FROM agent_account_controls WHERE device_code=?")
      .get(deviceCode) as { paused?: number } | undefined)?.paused ?? 0) === 1;
    const memberIndex = new Map<string, { id: number; allowed: number; account_id: string }>();
    if (device) {
      const members = db.prepare(`SELECT id, conversation_id, account_id, allowed FROM old_customer_members
        WHERE tenant_id=? AND account_id=?`).all(device.tenant_id, device.account_id) as
        Array<{ id: number; conversation_id: string; account_id: string; allowed: number }>;
      for (const m of members) {
        // 同时登记原始会话键与反写键，兼容 S:<账号>_<联系人> / S:<联系人>_<账号> 两种历史写法。
        const keys = [m.conversation_id,
          `S:${m.conversation_id.slice(m.account_id.length + 3)}_${m.account_id}`];
        for (const key of keys) {
          const existing = memberIndex.get(key);
          // 与原查询 ORDER BY id LIMIT 1 一致：同一键命中多行时取最小 id。
          if (!existing || m.id < existing.id) {
            memberIndex.set(key, { id: m.id, allowed: m.allowed, account_id: m.account_id });
          }
        }
      }
    }
    const rows = db.prepare("SELECT * FROM agent_conversations WHERE device_code=? ORDER BY updated_at DESC").all(deviceCode);
    const registrationBySession = new Map(db.prepare(`SELECT a.session_key,a.name,a.phone FROM agent_archive a
      JOIN agent_conversations c ON c.external_conversation_id=a.session_key
      WHERE c.device_code=? AND c.account_id=? AND c.tenant_id=? AND a.position_id=?
        AND (a.dify_device_code='' OR (a.dify_device_code=c.device_code AND a.dify_account_id=c.account_id))
        AND (SELECT COUNT(*) FROM agent_conversations same WHERE same.external_conversation_id=a.session_key)=1`)
      .all(deviceCode, account, device?.tenant_id ?? 0, devicePositionId(db, deviceCode))
      .filter(row => isDirectRecipient(account, String(row.session_key)))
      .map(row => [String(row.session_key), row]));
    const items = rows.map((row) => {
      const binding = bindings.get(String(row.external_conversation_id ?? ""));
      // 回复归属与后端拦截共用 replyOwner：账号暂停优先于人工接管，
      // 前端只渲染标签，不再自己判断一套。
      const hit = memberIndex.get(String(row.external_conversation_id ?? ""));
      const rowAccount = String(row.account_id ?? "");
      // 会话账号为空（历史数据）时允许任意账号成员匹配，与旧 JOIN 条件一致。
      const member = hit && (!rowAccount || rowAccount === hit.account_id)
        && Number(row.tenant_id ?? 0) === device?.tenant_id
        ? { id: hit.id, allowed: hit.allowed }
        : undefined;
      const owner = replyOwner(paused, Number(row.takeover ?? 0), member);
      const registration = registrationBySession.get(String(row.external_conversation_id));
      return { ...row, name: row.name || registration?.name || "", phone: row.phone || registration?.phone || "",
        ...(binding ? { recipient_binding: binding } : {}), ...owner };
    });
    return { items, total_unread: rows.reduce((sum, row) => sum + Number(row.unread ?? 0), 0) };
  });

  app.post<{ Params: { id: string }; Querystring: { device_code?: string } }>(
    "/api/v1/agent/conversations/:id/recipient-binding", async (request, reply) => {
      const device = request.query.device_code ?? "";
      if (!canAccessDevice(getUserScope(db, request.auth!), device)) {
        return reply.code(403).send({ detail: "Device scope required" });
      }
      const id = Number(request.params.id);
      if (!Number.isSafeInteger(id) || id <= 0) return reply.code(422).send({ detail: "会话编号无效" });
      const contact = db.prepare(`SELECT c.external_conversation_id FROM agent_conversations c
        JOIN bridge_contacts b ON b.device_code=c.device_code AND b.customer_id=c.customer_id
          AND b.contact_id=c.external_conversation_id
        WHERE c.device_code=? AND c.customer_id=?`).get(device, id);
      if (!contact) return reply.code(404).send({ detail: "未找到对应的企微会话" });
      const account = bridgeStore.status(device)?.account_id ?? "";
      const conversation = String(contact.external_conversation_id ?? "");
      if (!bridgeStore.enabled(device) || !isDirectRecipient(account, conversation)) {
        return reply.code(409).send({ detail: "当前登录账号与该会话不一致" });
      }
      const binding = issueRecipientRemark(db, device, account, conversation);
      return binding ?? reply.code(409).send({ detail: "此会话尚无需要确认的同名冲突" });
    },
  );
  app.get<{ Querystring: { device_code?: string; customer_id?: string; after_id?: string; include_recontact?: string } }>("/api/v1/agent/messages", async (request, reply) => {
    const deviceCode = request.query.device_code ?? "";
    if (!canAccessDevice(getUserScope(db, request.auth!), deviceCode)) return reply.code(403).send({ detail: "Device scope required" });
    bridgeStore.expireClaims(deviceCode);
    const customerId = Number(request.query.customer_id ?? 0);
    const rows = db.prepare(`SELECT m.*,c.error AS send_error FROM agent_messages m LEFT JOIN bridge_commands c
      ON c.device_code=m.device_code AND c.kind='manual_attachment' AND c.idempotency_key=substr(m.source_event_id,1,length(m.source_event_id)-9)
      WHERE m.device_code=? AND m.customer_id=? AND m.id>? ORDER BY m.created_at,m.id`).all(deviceCode, customerId, Number(request.query.after_id ?? 0)) as Array<Record<string, unknown>>;
    // 会话级已读：能拉到消息就说明运营正看着这个会话，未读必须落库清零。
    //
    // 之前只有整台设备的 clear-unread，没有会话级入口；前端点开会话时只把数组里的
    // unread 改成 0，从不发请求，于是 15s 轮询 listConversations 又把库里的原值读回来，
    // 红点灭而复现。这里挂在唯一必然发生的「打开会话」路径上，刷新和轮询都不会复活。
    // 不动 updated_at：那列决定列表排序，清未读不该把会话顶到最前。
    if (Number.isSafeInteger(customerId) && customerId > 0) {
      db.prepare("UPDATE agent_conversations SET unread=0 WHERE device_code=? AND customer_id=? AND unread<>0").run(deviceCode, customerId);
    }
    // 会话页按 role 决定气泡左右；agent_messages 只有 direction，这里补一层映射。
    let recontact;
    if (request.query.include_recontact === "1" && Number.isSafeInteger(customerId) && customerId > 0) {
      try { recontact = conversationRecontactStatus(db,deviceCode,customerId); }
      catch (error) { request.log.warn({err:error, deviceCode, customerId},"读取复聊状态失败"); }
    }
    return { items: rows.map((row) => ({ ...row, role: row.direction === "inbound" ? "customer" : "agent" })), takeover: false,
      ...(recontact ? { recontact } : {}) };
  });
  app.post<{ Body: { device_code?: string; customer_id?: number; takeover?: boolean } }>("/api/v1/agent/takeover", async (request, reply) => {
    const deviceCode = request.body?.device_code ?? "";
    if (!canAccessDevice(getUserScope(db, request.auth!), deviceCode)) return reply.code(403).send({ detail: "Device scope required" });
    const customerId = request.body?.customer_id ?? 0;
    const takeOver = request.body?.takeover;
    if (typeof takeOver !== "boolean" || !Number.isSafeInteger(customerId) || customerId <= 0) {
      return reply.code(422).send({ detail: "请选择会话和接管状态" });
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = db.prepare("UPDATE agent_conversations SET takeover=? WHERE device_code=? AND customer_id=?")
        .run(Number(takeOver), deviceCode, customerId);
      if (result.changes && takeOver) {
        cancelInvalidRecontacts(db, { device: deviceCode, customerId });
        db.prepare(`UPDATE bridge_commands SET status='failed',error='会话已切到人工，自动提醒未发送'
          WHERE device_code=? AND customer_id=? AND status='queued' AND kind='message' AND idempotency_key LIKE 'followup:%'`)
          .run(deviceCode, String(customerId));
      }
      db.exec("COMMIT");
      return result.changes ? { success: true, takeover: takeOver } : reply.code(404).send({ detail: "Conversation not found" });
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  app.post<{ Body: { device_code?: string; customer_id?: number; content?: string } }>("/api/v1/agent/manual-reply", async (request, reply) => {
    const deviceCode = request.body?.device_code ?? "";
    if (!canAccessDevice(getUserScope(db, request.auth!), deviceCode)) return reply.code(403).send({ detail: "Device scope required" });
    const customerId = request.body?.customer_id ?? 0;
    const content = request.body?.content ?? "";
    if (!db.prepare("SELECT id FROM agent_conversations WHERE device_code=? AND customer_id=?").get(deviceCode, customerId)) return reply.code(404).send({ detail: "Conversation not found" });
    if (!content.trim()) return reply.code(422).send({ detail: "content is required" });

    const suppliedKey = request.headers["idempotency-key"];
    const idempotencyKey = typeof suppliedKey === "string" && suppliedKey.trim() ? suppliedKey.trim() : randomUUID();

    // bridge 通道：入队即返回，状态由设备回执推进（会话页的发送按钮走这里）。
    if (queueBridge) {
      try {
        const { command, message } = enqueueManualMessage(deviceCode, customerId, content, idempotencyKey);
        return reply.code(command.status === "succeeded" ? 200 : 202).send({ ...message, command_id: command.id, command_status: command.status });
      } catch (error) {
        if (error instanceof BridgeError) return reply.code(error.statusCode).send({ detail: error.message });
        throw error;
      }
    }

    const eventId = `manual-reply:${createHash("sha256").update(`${deviceCode}\0${customerId}\0${idempotencyKey}`).digest("hex")}`;
    messageEvents.recordEvent({ eventId, eventType: "agent.manual_reply", direction: "outbound", deviceCode, customerId, payload: { device_code: deviceCode, customer_id: customerId, content } });

    let delivery = db.prepare("SELECT id,status,content FROM message_deliveries WHERE event_id=? AND customer_id=? ORDER BY id LIMIT 1").get(eventId, customerId) as { id: number; status: string; content: string } | undefined;
    if (delivery && delivery.content !== content) return reply.code(409).send({ detail: "Idempotency key was already used with different content" });
    if (!delivery) {
      const created = messageEvents.createDelivery({ eventId, deviceCode, customerId, content });
      delivery = db.prepare("SELECT id,status,content FROM message_deliveries WHERE id=?").get(created.delivery_id) as { id: number; status: string; content: string };
    }
    const sourceEventId = `${eventId}:outbound`;
    if (delivery.status === "sending") return reply.code(409).send({ detail: "Delivery is pending; retry with the same idempotency key" });
    if (delivery.status === "succeeded") {
      const existing = db.prepare("SELECT id,device_code,customer_id,direction,content,status,created_at FROM agent_messages WHERE source_event_id=? AND direction='outbound'").get(sourceEventId);
      if (existing) return existing;
    }

    messageEvents.markDeliverySending(delivery.id);
    const sent = await messageChannel.sendMessage({ deviceCode, customerId, content, idempotencyKey: eventId });
    const status = sent.success ? sent.simulated ? "simulated" : sent.accepted ? 'api_accepted' : "sent" : "failed";
    db.prepare(`INSERT OR IGNORE INTO agent_messages(device_code,customer_id,direction,content,status,source_event_id)
      VALUES (?,?,'outbound',?,?,?)`).run(deviceCode, customerId, content, status, sourceEventId);
    db.prepare("UPDATE agent_messages SET content=?,status=? WHERE source_event_id=? AND direction='outbound'").run(content, status, sourceEventId);

    if (!sent.success) {
      messageEvents.markDeliveryFailed(delivery.id, sent.error ?? "Message channel send failed");
      return reply.code(502).send({ detail: "Message channel delivery failed", error: sent.error ?? "Message channel send failed" });
    }

    const sentAt = new Date().toISOString();
    db.prepare("UPDATE agent_conversations SET last_msg=?,last_msg_at=?,updated_at=? WHERE device_code=? AND customer_id=?")
      .run(content, sentAt, sentAt, deviceCode, customerId);
    messageEvents.markDeliverySucceeded(delivery.id, sent.message_id);
    return db.prepare("SELECT id,device_code,customer_id,direction,content,status,created_at FROM agent_messages WHERE source_event_id=? AND direction='outbound'").get(sourceEventId);
  });
  // 控制台主动发消息（人工回复/接管）：人工指令只入队，不受设备 observe_only
  // 影响——observe_only 仅抑制服务端自动生成的回复，人工发送必须照常下发。
  // :id 是会话的 customer_id（会话由 device_code + customer_id 唯一确定）。
  app.get<{ Params: { id: string }; Querystring: { device_code?: string } }>("/api/v1/agent/conversations/:id/send-options", async (request, reply) => {
    const code = String(request.query.device_code ?? "").trim();
    const customer = Number(request.params.id);
    if (!code || !Number.isSafeInteger(customer) || customer <= 0) return reply.code(422).send({ detail: "缺少设备或会话" });
    if (!canAccessDevice(getUserScope(db, request.auth!), code)) return reply.code(403).send({ detail: "Device scope required" });
    if (!db.prepare("SELECT 1 FROM agent_conversations WHERE device_code=? AND customer_id=?").get(code, customer)) return reply.code(404).send({ detail: "Conversation not found" });
    return { items: conversationAttachments(db, code).map(({ id, kind, name, address, position_name }) => ({ id, kind, name, address, position_name })) };
  });
  app.post<{ Params: { id: string }; Querystring: { device_code?: string }; Body: { device_code?: string; content?: string; attachment?: AttachmentChoice; location_card?: unknown } }>("/api/v1/agent/conversations/:id/send", async (request, reply) => {
    const body = request.body ?? {};
    const content = typeof body.content === "string" ? body.content : "";
    if (body.location_card !== undefined) return reply.code(422).send({ detail: "请选择已保存的位置卡" });
    if (!content.trim() && body.attachment === undefined) return reply.code(422).send({ detail: "content is required" });
    if (content.length > 20000) return reply.code(422).send({ detail: "content is too long" });
    const customerId = Number(request.params.id);
    if (!Number.isSafeInteger(customerId) || customerId <= 0) return reply.code(422).send({ detail: "Invalid conversation id" });

    let deviceCode = String(body.device_code ?? request.query.device_code ?? "").trim();
    if (!deviceCode) {
      const rows = db.prepare("SELECT device_code FROM agent_conversations WHERE customer_id=?").all(customerId) as Array<{ device_code: string }>;
      if (rows.length !== 1) return reply.code(422).send({ detail: "device_code is required" });
      deviceCode = rows[0].device_code;
    }
    if (!canAccessDevice(getUserScope(db, request.auth!), deviceCode)) return reply.code(403).send({ detail: "Device scope required" });
    if (!db.prepare("SELECT id FROM agent_conversations WHERE device_code=? AND customer_id=?").get(deviceCode, customerId)) return reply.code(404).send({ detail: "Conversation not found" });

    const suppliedKey = request.headers["idempotency-key"];
    try {
      if (body.attachment !== undefined) {
        const choice = body.attachment;
        if (!choice || !["location", "image"].includes(choice.kind) || !Number.isSafeInteger(choice.id) || choice.id <= 0) {
          return reply.code(422).send({ detail: "请选择有效的素材或位置卡" });
        }
        const key = typeof suppliedKey === "string" && suppliedKey.trim() ? suppliedKey.trim() : randomUUID();
        const replay = db.prepare(`SELECT c.id AS command_id,c.status,c.attachment_json,c.content,m.id AS message_id
          FROM bridge_commands c JOIN agent_messages m ON m.source_event_id=c.idempotency_key||':outbound'
          WHERE c.device_code=? AND c.customer_id=? AND c.idempotency_key IN (?,?) ORDER BY c.rowid`)
          .all(deviceCode, customerId, manualEventId(deviceCode, customerId, `attachment:${key}:text`), manualEventId(deviceCode, customerId, `attachment:${key}:asset`));
        if (replay.length) {
          const previous = JSON.parse(String(replay[replay.length - 1].attachment_json));
          if (previous.id !== choice.id || previous.kind !== choice.kind || (replay.length === 2 ? replay[0].content : "") !== (content.trim() ? content : "")) {
            return reply.code(409).send({ detail: "同一个发送请求对应了不同的内容" });
          }
          const commands = replay.map(({ command_id, message_id, status }) => ({ command_id, message_id, status }));
          return reply.code(commands.every(part => part.status === "succeeded") ? 200 : 202).send({ ...commands[0], commands });
        }
        const account = bridgeStore.status(deviceCode)?.account_id ?? "";
        const mapped = db.prepare("SELECT contact_id FROM bridge_contacts WHERE device_code=? AND customer_id=?").get(deviceCode, customerId);
        if (!isDirectRecipient(account, String(mapped?.contact_id ?? ""))) {
          return reply.code(409).send({ detail: "当前账号无法核对这位收件人" });
        }
        const attachment = conversationAttachments(db, deviceCode).find(item => item.id === choice.id && item.kind === choice.kind);
        if (!attachment) return reply.code(422).send({ detail: "当前账号不可使用这项素材" });
        db.exec("BEGIN IMMEDIATE");
        let parts: ReturnType<typeof enqueueManualMessage>[];
        try {
          const text = content.trim() ? enqueueManualMessage(deviceCode, customerId, content, `attachment:${key}:text`, {
            batch: true, attachmentJson: JSON.stringify({ kind: "text", account_id: account }),
          }) : undefined;
          const label = `[${attachment.kind === "location" ? "位置卡" : "图片"}] ${attachment.name}`;
          const media = enqueueManualMessage(deviceCode, customerId, label, `attachment:${key}:asset`, {
            batch: true, attachmentJson: JSON.stringify({ ...attachment, account_id: account }), afterCommandId: text?.command.id,
          });
          parts = text ? [text, media] : [media];
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        for (const part of parts) part.publish();
        const commands = parts.map(({ command, message }) => ({ command_id: command.id, status: command.status, message_id: message.id }));
        return reply.code(commands.every(part => part.status === "succeeded") ? 200 : 202).send({ ...commands[0], commands });
      }
      const { command, message } = enqueueManualMessage(deviceCode, customerId, content, typeof suppliedKey === "string" ? suppliedKey : "");
      return reply.code(command.status === "succeeded" ? 200 : 202).send({
        command_id: command.id,
        status: command.status,
        message_id: message.id,
        device_code: deviceCode,
        customer_id: customerId,
      });
    } catch (error) {
      if (error instanceof BridgeError) return reply.code(error.statusCode).send({ detail: error.message });
      throw error;
    }
  });
  /**
   * 内部邀约群配置（R1）。
   *
   * 客户给的格式是 `深11/9 谢子鑫 18077352958`，城市简写映射表还没给全，
   * 所以做成可配置：运营在页面上填群名和映射，没配的城市取首字兜底。
   */
  // 群机器人 Webhook 里带 key，等同发送凭据：读回来时打码，只让运营知道「配过了」。
  const maskWebhook = (url: string) => {
    if (!url) return "";
    try {
      const parsed = new URL(url);
      const key = parsed.searchParams.get("key") ?? "";
      if (!key) return `${parsed.origin}${parsed.pathname}`;
      parsed.searchParams.set("key", `${key.slice(0, 8)}****${key.slice(-4)}`);
      return parsed.toString();
    } catch { return "****"; }
  };
  // 发送记录：运营要能查「这条名单到底发出去了没有」
  // Target item shape: id, account, customer_id, nickname, device_code, status,
  // created_at — updated_at is not exposed.
  // Target rejects a mark without both identifiers as 400, not 500/200.
  app.get<{ Querystring: { device_code?: string } }>("/api/v1/agent/status/dashboard", {
    schema: { querystring: { type: "object", properties: { device_code: { type: "string", maxLength: 200 } } } },
  }, async (request, reply) => {
    let scope = getUserScope(db, request.auth!);
    const code = request.query.device_code;
    if (code) {
      const company = enterpriseContext.getStore();
      const bound = !company || company.platform.prepare(
        "SELECT 1 FROM enterprise_account WHERE enterprise_id=? AND account_code=?"
      ).get(company.id, code);
      if (!bound || !canAccessDevice(scope, code) ||
        !db.prepare("SELECT 1 FROM agent_devices WHERE data_json->>'device_code'=?").get(code)) {
        return reply.code(403).send({ detail: "该企微账号不可访问" });
      }
      scope = { ...scope, isAdmin: false, deviceCodes: [code] };
    }
    const pendingScope = deviceConstraint(scope, "device_code");
    const pending = (db.prepare(`SELECT COUNT(*) AS total FROM bridge_commands WHERE status IN ('queued','claimed')${pendingScope.sql}`).get(...pendingScope.values) as { total: number }).total;
    const dify = difyDashboard(db, scope.isAdmin ? null : scope.deviceCodes);
    return serializeStatusDashboard({
      ...readStatusDashboard(db, scope, new Date()),
      queue: { pending },
      errors: { failed_today: dify.failed, ai_abnormal: dify.abnormal },
      dify_health: dify.health,
      degraded: dify.degraded,
    });
  });
  // device_code is a required query parameter on the target (422 when absent),
  // but its value is not authenticated: any string reaches the DB lookup.
  const deviceQuerySchema = { querystring: { type: "object", required: ["device_code"], properties: { device_code: { type: "string" } } } } as const;
  /**
   * 重启会话 = 清未读 + 尝试重跑该客户卡住的未回复轮次。
   *
   * 只改 agent_conversations 的 state/recruit_status 时，客户看到的仍是「未回复」：
   * 未读数没清、客户端 reply_log 里的 held 轮次也没人动。所以这里在同一个事务里
   * 补上清未读、按 held/unknown 下发队列控制指令、解除可安全解除的 held phase。
   * 客户端快照 items_json 一律不改（那是客户端上报的事实，改写等于伪造）。
   */
  app.put<{ Params: { id: string }; Querystring: { device_code: string } }>("/api/v1/agent/conversations/:id/restart", { schema: deviceQuerySchema }, async (request, reply) => {
    const deviceCode = request.query.device_code;
    if (!canControlConversation(request, deviceCode)) return reply.code(403).send({ detail: "Device scope required" });
    const customerId = Number(request.params.id);
    const conversation = db.prepare("SELECT external_conversation_id,unread FROM agent_conversations WHERE customer_id=? AND device_code=?")
      .get(customerId, deviceCode) as { external_conversation_id: string | null; unread: number } | undefined;
    if (!conversation) return reply.code(404).send({ detail: "Conversation not found" });
    const sessionKey = String(conversation.external_conversation_id ?? "");
    db.exec("SAVEPOINT conversation_restart");
    try {
      // state/recruit_status 仍必须写：客户端和旧前端只认这两个字段，不能为了新返回结构改坏老调用方。
      db.prepare("UPDATE agent_conversations SET state='active',recruit_status='none',unread=0,updated_at=CURRENT_TIMESTAMP WHERE customer_id=? AND device_code=?")
        .run(customerId, deviceCode);
      let phaseReset = false;
      if (sessionKey) {
        const stateRow = db.prepare("SELECT phase,last_error FROM agent_conversation_state WHERE device_code=? AND session_key=?")
          .get(deviceCode, sessionKey) as { phase: string; last_error: string } | undefined;
        // 只解除「发送/生成失败」造成的 held：收件人待核验类问题重跑无效，且可能误发。
        if (stateRow?.phase === "held" && restartableHeldError(stateRow.last_error)) {
          db.prepare("UPDATE agent_conversation_state SET phase='idle',last_error='',updated_at=CURRENT_TIMESTAMP WHERE device_code=? AND session_key=? AND phase='held'")
            .run(deviceCode, sessionKey);
          phaseReset = true;
        }
      }
      const resumed = requestRestartResume(db, deviceCode, sessionKey ? [sessionKey] : [], request.auth?.id ?? 0);
      db.exec("RELEASE conversation_restart");
      return {
        success: true,
        ok: true,
        unread_cleared: Number(conversation.unread) > 0,
        phase_reset: phaseReset,
        controls: resumed.controls,
        ...(resumed.skipped ? { controls_note: resumed.skipped } : {}),
      };
    } catch (error) {
      db.exec("ROLLBACK TO conversation_restart; RELEASE conversation_restart");
      throw error;
    }
  });
  app.put<{ Params: { id: string }; Querystring: { device_code: string } }>("/api/v1/agent/conversations/:id/reset-disqualified", { schema: deviceQuerySchema }, async (request, reply) => {
    const deviceCode = request.query.device_code;
    if (!canControlConversation(request, deviceCode)) return reply.code(403).send({ detail: "Device scope required" });
    const result = db.prepare("UPDATE agent_conversations SET state='active',recruit_status='none',updated_at=CURRENT_TIMESTAMP WHERE customer_id=? AND device_code=?")
      .run(Number(request.params.id), deviceCode);
    return result.changes ? { success: true } : reply.code(404).send({ detail: "Conversation not found" });
  });
  // Target 404s "Device not found" when the device row is missing.
  app.post<{ Params: { id: string } }>("/api/v1/agent/device/:id/clear-unread", async (request, reply) => {
    const deviceId = Number(request.params.id);
    const device = db.prepare("SELECT data_json FROM agent_devices WHERE id=?").get(deviceId) as { data_json: string } | undefined;
    if (!device) return reply.code(404).send({ detail: "Device not found" });
    const deviceData = JSON.parse(device.data_json || "{}") as Record<string, unknown>;
    if (!canAccessDevice(getUserScope(db, request.auth!), String(deviceData.device_code ?? ""))) return reply.code(404).send({ detail: "Device not found" });
    db.prepare("UPDATE agent_conversations SET unread=0,updated_at=CURRENT_TIMESTAMP WHERE device_code=(SELECT device_code FROM agent_devices WHERE id=?)").run(deviceId);
    return { success: true };
  });
  return { clearLoginVerification };
}
