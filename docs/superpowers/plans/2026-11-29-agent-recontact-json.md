# 系统 Agent 自动复聊实施计划

> 按任务逐项实施和验收。勾选项对应可以核验的结果。

**目标**是让系统 Agent 在生成当轮招聘回复时，同时决定是否需要过一段时间再联系。后端根据结构化决定和真实发送回执安排复聊。

**架构**沿用一次模型调用。Agent 判断对话意图。Fastify 后端验证 JSON、选择该岗位已保存的复聊规则，并在收到 Windows 的发送回执后启动计时。SQLite 保存触发记录和任务。Windows 执行下发的发送步骤并回报结果。

## 改动范围

- 以 `origin/main` 的 `e5b80c2` 为计划基线。实施前更新到当时的 `origin/main` 并复核接口。历史参照为 `docs/交接-20261129-当前状态与待办.md` 和[复聊板块设计](../specs/2026-11-27-recontact-design.md)。
- 现有 Agent 自由对话用问法正则、回复中的完整工作地址或邀约措辞识别阶段。现场隔离测试中，「在哪里上班？」配完整地址可以触发，「公司在哪？」或回复使用正确的简称时会漏掉。改动落在这个入口。
- 继续使用当前非思考模型配置。复用复聊板块的岗位规则、企微账号开关、已保存素材和现有发送回执协议。数据库、前端入口及 Windows 客户端使用现有版本。
- Dify 自由对话继续走它现有的阶段识别。固定画布节点继续按现有节点配置与快照执行，原画布超时边优先。手动老客户复聊继续用预览、确认和手动任务。三条路径复用原队列和防重复机制。

## 模型输出与执行约定

```json
{
  "messages": [{ "type": "text", "content": "在陈村基地上班。" }],
  "capture": { "name": "", "phone": "", "city": "" },
  "interview": { "date": "", "time": "", "confirmed": false },
  "handoff": false,
  "done": false,
  "skip": false,
  "followup": {
    "needed": true,
    "stage": "work_location",
    "reason": "已回答上班地点，候选人尚未表明是否愿意面试"
  }
}
```

| 字段或场景 | 处理 |
| --- | --- |
| `followup.needed` | 使用 JSON 布尔值。明确不复聊时返回 `{"needed":false}`。缺字段、字符串 `"true"`、未知阶段等无效值均不产生触发记录，正常回复走现有流程。整个模型 JSON 无法解析时，沿用现有 `bad_json` 错误处理。 |
| `followup.stage = "work_location"` | 本轮已经用岗位事实回答实际工作地点，候选人仍有推进空间。简称、站名和自然问法都可以，由 Agent 结合上下文判断。只有面试地址或只有导航请求的场景不据此触发。 |
| `followup.stage = "interview_invite"` | 本轮已经发出明确面试邀约，仍等候选人答复。同一轮既回答工作地点又发出明确邀约时，选此阶段。所选规则停用时，本轮不换另一条规则。 |
| `followup.reason` | `needed: true` 时必填，去掉首尾空白后 1 到 120 个字符。写一句业务原因，避开候选人姓名、电话等个人资料。仅存有权限的执行记录，调度器只消费阶段枚举。 |
| 当前轮退出 | 已拒绝、明确表示会自行再联系、已确认面试、已转人工、已结束和普通答疑无需追问时，Agent 返回 `needed: false`。即使模型错误返回 `true`，`skip`、`handoff`、`done`、已确认面试和当前已有的业务停发状态都能挡住任务。 |

**发送条件**沿用已能证明整轮送出的回复类型。纯文字回复和可逐条回读的岗位问答有序素材计划可以进入复聊判定。原生位置卡、普通散发素材、旧版文字内嵌的图片或视频标记、过滤后无文字，以及被现有面试时间护栏改写的回复，本轮保守跳过自动复聊。回复本身继续照常处理。复聊任务可按已保存的顺序发送文字、图片、视频和地点的地址及导航链接。

**计时条件**是同一 `trace_id` 的有效 `sent` 回执。保存触发记录时绑定设备、企微账号、会话、岗位、回复模式代次和 `turn_id`。服务端匹配该来信后，按回执时间加岗位等待时长计算首条到期时间，落在发送窗口之外时顺延。复聊后续各条从上一条确认时间起算间隔。`failed`、`unknown`、`skipped` 或没有回执均不能开启计时。`sent` 表示 Windows 按现有回读流程确认发件，收件方看到消息要另行核对。

## 任务 1 · 定义决策解析与提示词

**文件** `src/modules/agent/agent-llm.ts`、`src/modules/agent/agent-orchestrator.ts`、`tests/agent-orchestrator.test.ts`。

- [ ] 先补解析用例。有效的两个阶段和 `false` 都有明确结果。其它输入独立失败，且不会令 `messages` 的既有校验失败。

```ts
it.each([undefined, null, [], {}, { needed: "true" },
  { needed: true, stage: "work_location_answered", reason: "已回答" },
  { needed: true, stage: "work_location", reason: " " },
  { needed: true, stage: "work_location", reason: "字".repeat(121) },
])("ignores invalid follow-up metadata %#", (value) => {
  expect(parseAgentFollowup(value)).toBeUndefined();
});

it("accepts explicit decisions using existing rule stages", () => {
  expect(parseAgentFollowup({ needed: false })).toEqual({ needed: false });
  for (const stage of ["work_location", "interview_invite"] as const) {
    expect(parseAgentFollowup({ needed: true, stage, reason: " 已回答 " }))
      .toEqual({ needed: true, stage, reason: "已回答" });
  }
});
```

- [ ] 运行 `npx vitest run tests/agent-orchestrator.test.ts`。预期新增用例先因 `parseAgentFollowup` 缺失而失败。
- [ ] 在 `agent-llm.ts` 实现并导出解析器。用 `import type` 复用 `recontact.ts` 的 `RecontactStage`。

```ts
export type AgentFollowupDecision =
  | { needed: false }
  | { needed: true; stage: RecontactStage; reason: string };

export function parseAgentFollowup(value: unknown): AgentFollowupDecision | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { needed, stage, reason } = value as Record<string, unknown>;
  if (needed === false) return { needed: false };
  if (needed !== true || (stage !== "work_location" && stage !== "interview_invite") || typeof reason !== "string") return;
  const explanation = reason.trim();
  if (!explanation || explanation.length > 120) return;
  return { needed: true, stage, reason: explanation };
}
```

- [ ] 将解析器和测试先独立跑通。任务 3 接入正式路由时同步更新 `agent-orchestrator.ts` 的 `OUTPUT_SPEC`，使用本计划的 JSON 示例与阶段规则。指示模型基于当前来信、对话和本轮 `messages` 做新判断，每轮重新输出，历史里缺 `followup` 合法。现有 `assistantEnvelope` 和历史会话结构继续只记录原回复字段，历史决定不会作为本轮输出或发送依据。

## 任务 2 · 让任务入口接收阶段枚举

**文件** `src/modules/recontact/recontact.ts`、`src/modules/dify/dify-reply.ts`、`tests/recontact-runtime.test.ts`、`tests/recontact-api.test.ts`。

- [ ] 将现有 `uses the confirmed ... answer and the exact inbound id even when sync runs late` 测试保留为 Agent、Dify 两份输入共用的回执验证。Agent 用明确阶段、已知账号和模式代次，再跑一条完全没有地址或问题文本作为输入的测试。Dify 用原测试的「在哪里上班」和完整地址。先跑 `npx vitest run tests/recontact-runtime.test.ts`，预期新入口测试失败。

```ts
expect(markRecontactAnchor(db, {
  traceId: "structured-agent", deviceCode: code, sessionKey: cid,
  positionId: 9, provider: "agent", turnId: "456", stage: "work_location",
  binding: { accountId: "account", modeGeneration: "" },
})).toBe(true);
expect(db.prepare("SELECT stage, delivered_at FROM recontact_anchors WHERE trace_id=?")
  .get("structured-agent")).toMatchObject({ stage: "work_location", delivered_at: null });
expect(db.prepare("SELECT COUNT(*) AS n FROM recontact_jobs").get()?.n).toBe(0);
```

- [ ] 抽出共用持久化入口并把文本识别留在 Dify 和画布的调用处。按以下函数签名修改调用方。

```ts
type RecontactAnchorContext = {
  traceId: string;
  deviceCode: string;
  sessionKey: string;
  positionId: number;
  turnId?: string;
};

export type RecontactReplyBinding = { accountId: string; modeGeneration: string };

type RecontactAnchorInput = RecontactAnchorContext & (
  | { provider: "agent"; stage: RecontactStage; binding: RecontactReplyBinding }
  | { provider: "dify"; stage: RecontactStage }
);

export function markDifyRecontactAnchor(db: DatabaseSync, input: RecontactAnchorContext & {
  question: string; messages: unknown[];
}): boolean {
  const bodies = input.messages.flatMap(item => {
    if (typeof item === "string") return [item];
    if (item && typeof item === "object" && "type" in item && item.type === "text"
      && "content" in item && typeof item.content === "string") return [item.content];
    return [];
  });
  const stage = classifyStage(db, input.positionId, bodies, input.question);
  return stage ? markRecontactAnchor(db, { ...input, provider: "dify", stage }) : false;
}
```

- [ ] `markRecontactAnchor(db: DatabaseSync, input: RecontactAnchorInput): boolean` 按 `input.stage` 查询是否启用了这条岗位规则。保留原 `turnId` 格式、单聊身份、账号已启用和设备能力校验，使用原 `inboundEventSource` 与 `INSERT OR IGNORE`。在原 `generation` 计算后、插入前加这一项核验。Dify 调用只改成 `markDifyRecontactAnchor`，原调用参数中的 `provider` 由包装函数填写。`recontactFlowStage` 继续调用旧分类器。

```ts
if (input.provider === "agent" && (input.binding.accountId !== device.account_id
  || input.binding.modeGeneration !== generation)) return false;
```

- [ ] 任务 2 和任务 3 在同一分支连续完成，避免旧 Agent 调用与新签名分开发布。聚焦运行 `npx vitest run tests/recontact-runtime.test.ts tests/recontact-api.test.ts`。校验 Agent 和 Dify 均能用原精确来信 ID 等待迟到同步、重复回执只排一次，以及手动任务、画布快照和旧超时互斥的用例仍通过。

## 任务 3 · 接通真实回复和回执

**文件** `src/modules/agent/agent-chat.routes.ts`、`src/modules/agent/agent-orchestrator.ts`、`tests/agent-chat.test.ts`、`tests/agent-execution-trace.test.ts`、`docs/API-接口清单.md`。

- [ ] 用 `tests/agent-chat.test.ts` 已有的设备配对和模型 `fetch` 替身建集成测试。数据库使用内存，创建单聊、模拟设备声明复聊能力、开启对应岗位规则，使用 `bridge.inboundEvent` 为入站消息保存精确事件 ID。两种场景分别用「公司在哪？」/「在陈村基地上班。」和「这活在哪做？」/「陈村那边。」模拟正确的自然回答。让设备调用 `POST /api/v1/agent/chat`，然后使用相同设备令牌调用回执路由。

```ts
expect(model).toHaveBeenCalledTimes(1);
expect(body.reply.messages).toEqual([{ type: "text", content: "陈村那边。" }]);
expect(body.reply).not.toHaveProperty("followup");
expect(JSON.parse(body.raw)).not.toHaveProperty("followup");
expect(count("recontact_anchors")).toBe(1);
expect(count("recontact_jobs")).toBe(0);
await reportDelivery("unknown");
expect(count("recontact_jobs")).toBe(0);
await reportDelivery("sent");
await reportDelivery("sent");
expect(count("recontact_jobs")).toBe(1);
expect(app.db.prepare("SELECT stage FROM recontact_jobs").get())
  .toMatchObject({ stage: "work_location" });
```

- [ ] 运行 `npx vitest run tests/agent-chat.test.ts tests/agent-execution-trace.test.ts`。预期新用例先因 Agent 回复仍未按 `followup` 产生触发记录而失败。
- [ ] 在同一次 `complete(...)` 前读取真实设备当前账号和 `replyModeRow(...).generation`，保存为 `RecontactReplyBinding`。只在设备令牌与 `device_code` 匹配、存在真实 `session_key` 的正式请求中读取。`dry` 继续在模型调用前返回。按任务 1 更新 `OUTPUT_SPEC`，`parseJsonObject` 成功后独立解析 `parsed.followup`，继续用原 `normalizeReply(parsed)` 验证其它字段。把规范化的决定附在有权限的 `saveTrace("succeeded", ...)` 的 `reply` 记录中，保留原 `messages` 和 `faq`，并在受控测试核对该记录。
- [ ] 客户端的 `reply` 继续只交付原回复字段。设备响应的 `raw` 在已解析 JSON 时剔除 `followup`。JSON 整体解析失败时设备收到通用错误及 `bad_json`，原始内容和解析细节仅供管理员诊断。`messages` 和客户发送的内容不携带决策或原因。

```ts
function agentRawForCaller(content: string, admin: boolean, parsed?: Record<string, unknown>) {
  if (admin) return content;
  if (!parsed) return undefined;
  if (!Object.hasOwn(parsed, "followup")) return content;
  const clientFields = { ...parsed };
  delete clientFields.followup;
  return JSON.stringify(clientFields);
}
```

- [ ] 用下方条件替换正式回复末尾的旧 Agent 文本分类调用。在面试时间护栏所在的块外记录 `interviewTimeChanged`，在预览提前返回之后使用已计算的 `orderedReply`、`replyPayload` 和合并后的 `archive`。可选的复聊触发记录写入失败时记录 `agent_recontact_anchor_failed` 与 `traceId`，让原回复仍返回 `ok: true`。业务判断失败与数据库异常分别处理。

```ts
const finalReply = orderedReply || replyPayload;
if (followup?.needed && binding && !locationCard && !interviewTimeChanged
  && !replyPayload.skip && !replyPayload.handoff && !replyPayload.done
  && !replyPayload.interview.confirmed && !archive?.interview_confirmed
  && finalReply.messages.some(item => item.type === "text" && Boolean(item.content))
  && (orderedReply || finalReply.messages.every(item => item.type === "text" && !legacyInlineMedia.test(item.content || "")))) {
  try {
    markRecontactAnchor(db, { traceId, deviceCode, sessionKey, positionId,
      provider: "agent", turnId: text(body.turn_id), stage: followup.stage, binding });
  } catch {
    request.log.warn({ event: "agent_recontact_anchor_failed", traceId }, "自动复聊触发记录写入失败");
  }
}
```

- [ ] `POST /api/v1/agent/execution-traces/:trace_id/delivery` 沿用设备回执协议。存在 Agent 触发记录时，先校验设备令牌、设备码及会话，再更新执行记录。匹配的 `sent` 调用 `finishRecontactAnchor`。保持触发记录与真实来信匹配、首次确认写入时间、同轮任务唯一约束。在任务生成和每条待发消息前继续核验更新的来信、人工接管、拒绝和已报名状态，以及账号、岗位、回复模式、开关与原画布超时归属。现有拒绝保护继续承担停发职责，阶段判断只读 Agent JSON。
- [ ] 在 `docs/API-接口清单.md` 的 Agent 对话与执行记录章节补充模型内部字段、设备 `raw` 的诊断边界和 `sent` 才启动调度。路由及设备请求字段沿用现有定义。运行 `npx vitest run tests/agent-orchestrator.test.ts tests/agent-chat.test.ts tests/agent-execution-trace.test.ts tests/recontact-runtime.test.ts tests/recontact-api.test.ts tests/agent-flow-runtime.test.ts`，预期全部通过。

## 任务 4 · 验收、发布与回滚

| 用例 | 应看到的结果 |
| --- | --- |
| 「公司在哪？」「这活在哪做？」分别配正确全称和简称 | Agent 返回 `work_location`。回复回执前无任务，匹配 `sent` 后排程。 |
| 「什么时候方便来面试？」「你想安排哪天来一趟？」配未确认的对话 | 本轮确实邀约时返回 `interview_invite`。只答面试时间或面试地址时不触发该阶段。工作地点和明确邀约同轮出现时只排邀约。 |
| 「我不考虑了」「我晚点再联系你」「时间已经定了」 | 模型试答返回 `false`。另用模型替身故意返回 `true`，单独验证 `done`、`handoff`、已确认面试和既有业务停发状态。 |
| 输出 `false`、省略字段、阶段错、`needed` 是字符串 | 原回复正常返回，均无触发记录。用含旧关键词的标准问答也验证一次，确保 Agent 路径无文本兜底。仅 `{"skip":true}` 时继续成功跳过，无发送和复聊。 |
| `dry`、预览、管理员试答、缺失 `turn_id`、已关闭账号或规则 | 无触发记录和发送任务。计时期间关闭规则或账号时，已有待发内容停止。 |
| `failed`、`unknown`、`skipped`、无回执、错误设备或会话、原回复仅部分发出 | 每个场景单独起一轮，均不排程。合法 `sent` 重报、重复生成、同步晚到及服务重启可继续核验，最多生成一个任务，首次确认时间保持不变。 |
| 模型调用期间更换账号或回复模式、成功回执前后出现新来信、人工接管、报名已确认 | 原轮不能给新身份触发，也不能用旧来信继续排程。若只发完第一条就收到新来信，后一条必须停。 |
| 文字、图片、视频、地点的有序复聊模板 | 数据和发送顺序等于已保存配置。核对北京时区的发送窗口，逐条回读后才开始计算下一条间隔。地点按当前已有地址和导航链接验收。 |
| Dify 自动复聊、画布等待与超时、手动老客户复聊 | 用同一套现有回归用例验证三条路径。画布中在途快照仍可恢复，同一轮不会被画布和自由对话重复跟进。 |

- [ ] 用固定时间和模型替身验收入库、回执、窗口边界、逐条间隔和去重。另在隔离环境用配置好的非思考模型跑上述中文对话，每个核心场景至少重复三次。逐轮记录原回复、`needed`、`stage`、是否有回执、预计触发时间和实际结果。模型替身通过只证明执行链正确，真人对话试答通过后再安排真实收发。
- [ ] 通过以下发布前检查。以 `.github/workflows/deploy.yml` 的 Node `22.21.1` 和 Python `3.11` 为准，在 PR 检查中核对 Ubuntu 和 Windows 的前端构建、后端测试及打包。实现完成后按仓库规则只提交计划涉及的具体文件，等检查通过再合入 `main`，跟进自动部署和 `/login` 验证。

```text
npm ci
npm --prefix frontend ci
npm --prefix frontend run build
node scripts/check-migrations.mjs
node scripts/check-api-doc.mjs
npx tsc --noEmit
npx vitest run --testTimeout=20000
pytest backend/tests/
```

- [ ] 真实企微验收使用已隔离的测试账号，可在设备 `AG-SJTZJU` 上核验，真人验收对象只用「嘉宝」。当前开关对设备登录的整个企微账号生效，只有确认范围后才启用。真人验收分别记录 Agent 判断、原回复发件回读、复聊任务排程、每条复聊发件回读以及嘉宝人工收件。验收后恢复测试用的账号开关和规则。
- [ ] 若发布后出现复聊误触发，先关闭受影响账号的复聊开关以停止待发任务，再按仓库规则 revert 合并提交并追踪 `main` 重新部署。核对任务状态、队列与发送记录，已发消息单独登记。沿用现有数据库结构和在途记录。

## 实施验证记录

- 合成试答使用当前配置的非思考模型和测试岗位资料。最后一轮 8 个场景各问 3 次。23 次显式决定符合预期。1 次已确认面试的输出未读到有效决定，服务端按无复聊处理。
- 本地调度测试核对匹配回执、错设备与错会话拦截、发送窗口顺延、逐条回执和文字、图片、视频、地点的发送顺序。
- 真人企微验收待隔离账号。`AG-SJTZJU` 的当前账号有多个私聊，使用现有账号级开关无法将测试限定到嘉宝。
