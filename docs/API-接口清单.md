# 接口清单（人设 / 开场 / Agent 会话）

> **改接口必须同步这份文件。** `npm run check:api` 会把下面标记区块里的接口
> 和 `src/modules/agent/agent-persona.routes.ts`、`agent-chat.routes.ts` 里
> 实际注册的路由做双向比对，少一个或多一个都会失败，CI 也会跑这一项。

## 源绎AI系统 · 企业和模板

重置密码 `POST /api/v1/auth/users/:id/reset-password` 或停用用户后，该用户的旧令牌立即失效，已有事件流关闭。平台管理员开通企业、更新状态和模板权限、分配账号及设置期限均记入管理审计，记录操作人和企业编号。

平台沿用原用户名登录。企业用户调用 `POST /api/v1/auth/login` 时填写 `企业代码/用户名`，`GET /api/v1/auth/me` 在企业空间返回 `enterprise: {slug,name}`。服务端按已签名身份或已绑定的企微凭据选择业务库。企业网页的 `device_code` 为独立业务标识，`GET /api/v1/agent/devices` 附带 `expires_on`、`expired`、`paused` 和 `reply_ready`。内测账号的 `expires_on` 为空字符串，长期有效。指定日期的账号按北京时间判断，含到期当日。

| 方法 | 路径 | 操作与权限 |
|---|---|---|
| GET | `/api/v1/enterprises` | 平台管理员读取企业、账号、模板发布权限 can_publish_templates、本月用量及可分配账号 |
| POST | `/api/v1/enterprises` | 平台管理员以 name、slug、username、password 开通企业和首位管理员，可选布尔值 can_publish_templates，默认关闭 |
| PUT | `/api/v1/enterprises/:id` | 平台管理员设置 active 或 can_publish_templates，未传字段保留原值，权限变更在下一次请求生效 |
| POST | `/api/v1/enterprises/:id/accounts` | 平台管理员用 device_code、name 分配空闲账号，expires_on 可省略，默认内测长期有效，初始暂停接待 |
| PUT | `/api/v1/enterprises/:id/accounts/:code` | 平台管理员设置 expires_on，格式 YYYY-MM-DD，传空字符串恢复内测长期有效 |
| PUT | `/api/v1/enterprises/:id/accounts/:account/handover` | 仅平台管理员，account 传企业列表中的 account_code，提交当前 binding_version 和 action（detach 解绑，replace 换机并传空闲 device_code）。过期版本返回 409。原账号历史保留，旧凭据失效，暂停接待，已领取指令标为结果未知，排队指令取消，返回 detached、paused、stopped。换机后须登录原企微并确认在线方可恢复接待。操作写入管理审计 |
| GET | `/api/v1/templates` | 企业管理员读取上架模板，发布企业暂停或失去发布权时，其版本暂停展示和安装，已安装副本可继续使用，获授权者还可看自己下架的版本，平台管理员可看全部。返回 can_publish、direct_publish、can_review、当前发布者的浏览器草稿分区 draft_scope 和各版本的 review_status、can_version、can_manage、can_install，仅平台可见发布企业名称 |
| POST | `/api/v1/templates` | 平台及获授权企业管理员提交 name、persona、opening、question、answer、notice、group_format、followup、reviewed=true 及可选 media_id，同一发布者同名递增版本，跨发布者同名返回 409。企业发布带素材的模板时须传所选文件的 media_sha256，限本企业已启用的通用素材，确认公开后保存独立快照。平台和获授权的原永城内测企业可直发 approved，其他获授权企业提交后为 pending |
| GET | `/api/v1/templates/import/:position` | 平台及获授权企业管理员在当前业务库按启用岗位生成只读脱敏预览，返回 name、draft、notes、media（首个合规开场通用素材的 id、name、sha256 或 null）。无发布权限返回 403，岗位不存在或停用返回 404。加 full=1 返回完整 snapshot（画布、问答、复聊、素材候选）、业务 revision、分项版本及失效素材 index、可编辑文字 texts、required、labels、warnings、errors 和脱敏草稿。无可用接待人设时提供默认文案。默认人设和提示语不参与业务版本计算。旧模式仍返回两段文字 |
| POST | `/api/v1/templates/inspect` | 发布者只读检查完整导入草稿。与发布接口共用 source_position、revision、name、persona、notice、group_format、faq_indices、assets（name、category、sha256）、可选 edits（texts.key 到文字）、replacements（失效引用到同类通用素材）。返回 issues（字段、原因、片段、可选建议及 warning）、status 和预览 snapshot。409 source_changed 时重新读取来源并核对差异。正式 POST templates 重新校验并要求 reviewed=true，警告可确认，阻断项返回 422。仅在服务端重建的副本上修改白名单文字及素材，安装按目标岗位填入工资、福利、地址和面试时间，通知及名单的面试时间和地址按预约解析 |
| GET | `/api/v1/templates/:id/review-media` | 仅平台管理员按 index（从 0 开始，默认 0）读取待审版本的素材快照，核对文件摘要，禁止缓存 |
| PUT | `/api/v1/templates/:id/review` | 仅平台管理员对仍有发布权限的企业待审版本提交 decision（approved 通过并上架，returned 退回），写入管理审计，状态已变更返回 409。退回后可提交新版本 |
| PUT | `/api/v1/templates/:id` | 平台管理员通过 published 上下架已通过审核的版本，获授权企业管理员限本企业版本 |
| POST | `/api/v1/templates/:id/check` | 提供本企业 position_id。返回 checks、ok、ready、mode（空白 copy / 已有 fill）、kept、added、skipped（含原因）、revision。试写回滚，文件只读。未绑定账号和群可先复制草稿 |
| POST | `/api/v1/templates/:id/install` | 管理员提供本空间 position_id，可带检查返回的 revision。事务内重新检查，空白岗位完整复制，已有岗位只补缺，已有开场、停用项、同题问答、同阶段复聊和账号配置受保护。新增画布、自动复聊默认关闭。返回同检查，已无缺项或预览变更返回 409，基础检查失败返回 422 |
| GET | `/api/v1/templates/installed/:position` | 管理员读取已复制岗位的私聊通知和群名单格式，供接待设置选用 |

完整岗位版的 POST /api/v1/templates 传 source_position、revision、faq_indices（从 0 开始）、assets（name 为预览引用，category 为车间、宿舍、食堂、工作或其他）、name、persona、notice、group_format 和 reviewed=true。服务端重读当前企业的配置并验版本，来源变化返回 409，缺少引用返回 422。previous_version 可继承本发布者的完整快照。在接待中的账号切换到完整模板岗位、启用完整模板的画布或恢复账号接待时，若工资、面试定位、企微绑定、已同步报名群、已复制素材任一缺失，返回 422、detail 和 checks。

## 人才库

日常招聘 → 人才库，登录后调用 `POST /api/v1/agent/talent/search`。搜索条件放在 JSON 请求体中，响应禁止缓存。可选 keyword（姓名或手机号片段）、factory（面试工厂全名）、page（从 1 开始）、page_size（默认 30，最多 100）。

- 企业管理员仅查本企业，其他人员按企微账号权限筛选。仅平台管理员可传 enterprise_id，省略时实时分企业汇总，0 表示原内测业务库。跨企业不合并人员，平台不另存企业名单。
- 返回 items、total、factories。每项含 name、phone 和 history，按工厂及面试日期归并，含 factory、interview_date 及 collected_at（UTC）。工厂筛选时仅展示匹配的记录。同一企业内按姓名及完整手机号共同归并，完整资料自动入库，无需面试确认。缺工厂的岗位可在招聘岗位绑定单位后补入。
- 仅平台管理员返回 sources（id、name、slug）、每项的 enterprise_id 及 unavailable（读取失败的企业名，数量只统计可用来源）。
- 可选 view，默认 all（全部人才）。issues（资料异常）另查有姓名、号码、明确邀约或到场证据的缺项记录，仅有拟约日期和时间时排除，逐条保留，total 按列表条目计。issues 数组列出缺姓名、缺手机号、号码无效、缺工厂、同名不同手机号、同手机号多个姓名和企微账号待核实。冲突在本企业可见账号内判定，再应用关键词和工厂筛选。
- 点击姓名打开只读详情。records 按来源列出 source、source_id、complete、factory、interview_date、interview_time、collected_at。完整资料显示收录时间，缺项显示来源时间。唯一匹配时附 account_id、session、chat_id，references.name / phone 是该私聊中匹配字段的来信编号和时间，省略消息正文。旧快照无法关联当前人、工厂及场次时仅展示历史资料。
- progress 按原记录展示报名、确认面试、到场或明确放弃等进度。notice（私聊面试通知）和 group（报名群名单）分别提供 status，取值 queued、claimed、failed、unknown、sent，成功附 message_id 和 at（毫秒）。独立核对发送与面试确认，仅将核实的出站证据计为 sent，缺少记录时省略该项。同行人单独查名单回执。群名单回执仅表示名单发到群内。

## 基础地址

| 环境 | Base URL |
|---|---|
| 本地开发 | `http://127.0.0.1:8080` |
| 生产 | `http://119.91.113.100:4222` |

完整网址 = Base URL + 下表路径，例如：
`http://127.0.0.1:8080/api/v1/agent/chat`

鉴权：除特别标注外，都要带 `Authorization: Bearer <access_token>`，
其中标 **admin** 的接口还要求账号 `role=admin`。token 从登录接口拿。

---

## 一、登录与岗位列表

城市列表与详情的 `recruitment_status` 由系统根据设备与岗位绑定计算。存在已启用设备绑定本城的已启用岗位时返回 `active`，其余返回 `inactive`。列表状态筛选与详情使用同一结果。设备在线情况看微信账号页，岗位启用情况看岗位详情。

城市基础资料使用 `PATCH /api/v1/cities/:id` 保存，可提交 `city_name`、`province` 和 `districts`。省略的字段保留，保存时记录城市历史。城市默认资料继续使用下文的资料接口维护。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/v1/auth/login` | 无 | 账号密码换 token，body `{username,password}` |
| GET | `/api/v1/service-positions?page=1&page_size=1000` | 用户 | 岗位列表，前端用它拿岗位 id 与名称 |
| GET | `/api/v1/service-positions/:id` | 用户 | 岗位详情。显式保存的 `interview_address` 即使没有 `work_address` 也会返回。仅为列表展示从工作地点推导 `address` 时，未设置的 `interview_address` 返回空字符串。 |
| POST / PUT | `/api/v1/service-positions` / `/api/v1/service-positions/:id` | 用户 | 新增或更新岗位。选择新的 `factory_id` 时校验单位属于该岗位城市且已启用。更新时传 `factory_id: null` 清除归属，省略该字段则保留。显式面试地址 `interview_address` 优先于兼容字段 `address` 和 `store_address`。 |
| GET | `/api/v1/position-map/search?q=地点&city=城市` | 管理员或可编辑城市岗位的用户 | 地点搜索，最多返回 6 项 `{name,address,lng,lat}`。以 `lat`、`lng` 替代 `q` 时返回标记附近的参考地址。配置 `REA_AMAP_WEB_KEY` 时搜索高德 Web 服务，未配置时使用 Photon。接口和选点底图使用 WGS84，表单保存时转成岗位和位置卡使用的 GCJ-02。地图服务繁忙或不可用时返回 429 或 503。 |

岗位列表和详情的 `is_active` 反映已保存的岗位启用状态，旧数据同样适用。

岗位创建 `POST /api/v1/service-positions` 会将所属城市的工资、工时、招聘要求、社保及面试时间/地址复制到空白岗位字段；只在创建时执行，修改城市不会覆盖已有岗位。岗位更新 `PUT /api/v1/service-positions/:id` 将表单资料映射为当前 Agent 事实，`is_active` 同步 SQL 状态；停用后停止下发开场并拒绝真实回复。新建与更新支持 `interview_extra_slots`，每项包含 `date`（`YYYY-MM-DD`）、`start` 和 `end`（北京时间 `HH:mm`）及 `point`（已有面试点名称）。只开放指定日期和时段，保存空数组可移除加场，已过期场次不再对外邀约。

登录示例：

```bash
curl -X POST http://127.0.0.1:8080/api/v1/auth/login \
  -H "content-type: application/json" \
  -d '{"username":"local-admin","password":"local-demo-only"}'
```

---

## 系统 Agent 大模型

管理员从「账号与设置 → 设置 → Agent 服务配置 → 系统 Agent 大模型」分别管理主渠道、备用 1、备用 2。模型 API URL 填供应商提供的 HTTPS 基础地址。写入、探测和测试时传数字 `slot`，依次为 0、1、2，省略时默认为主渠道。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/v1/settings/agent/model` | 顶层保留主渠道摘要和 `settings_https_url`。`channels` 始终按 slot 0、1、2 返回各渠道的 URL、模型、协议 `protocol`、流式标记 `stream`、配置来源、版本、更新时间和 Key 配置状态。另返回调用顺序 `priority`、顺序版本 `priority_revision` 和 `last_call` |
| GET | `/api/v1/settings/agent/model/usage` | 管理员查看北京时间 `today`、`month`、`all` 三组 Token 用量。按 Key 合并当前渠道 `slots`，换 Key 后单列旧记录。无对应渠道的测试或历史 Key 用 `number` 标识，旧版无法确定 Key 的调用标记 `legacy`。含 `input_tokens`、`output_tokens`、`total_tokens`、请求数 `requests` 和缺少总量的次数 `missing`。计入模型测试、重试、切换渠道、招聘对答、面试判定及摘要，按已回报数累计，缺失项为 null。无法读取配置的渠道列于 `unreadable`。 |
| PUT | `/api/v1/settings/agent/model/priority` | 管理员通过 HTTPS 提交 `{"priority":[2,0,1],"priority_revision":0}`，返回保存的顺序和递增后的顺序版本。数字 0、1、2 各出现一次，格式错误返回 422，顺序版本过期返回 409。调序独立于各渠道的 Key、测试凭据和配置版本 |
| POST | `/api/v1/settings/agent/model/models` | 提交 `slot`、`base_url`、`api_key` 和可选的 `protocol`，读取所选渠道的 `GET /models`。返回去重的候选 ID 列表 `models`，过滤无效 ID 和已知思考型号。`messages` 使用 x-api-key，`auto` 优先使用 Bearer，遇到 400、401、403 或 404 改用 x-api-key。使用新 Key 时，可在同一来源的根路径和 `/v1` 间探测，切换成功后附 `base_url`。复用已保存的 Key 时固定原地址 |
| POST | `/api/v1/settings/agent/model/test` | 带 `slot`、该渠道的 `revision`、连接参数、`protocol` 和 `model`。模拟面试测试与招聘对答优先请求轻度推理，接口明确拒绝该参数时回退普通模式。仅使用最终正文校验 Agent 文本 JSON 和姓名、电话追问，独立推理块不进入会话。支持 `chat`（默认 Chat Completions）、`messages`（Claude Messages）、`responses` 和 `auto`。显式指定协议或 `auto` 且新填 Key 时可探测同源根路径和 `/v1`，保留自定义前缀。`responses` 可以指定布尔 `stream`，省略时先试普通响应，再试 SSE。按选定型号测试，首次通过即停止。`attempts` 逐次返回地址、协议、流式标记、结果和可用的 HTTP 状态、脱敏原因、`trace_id`。通过后返回实际 `base_url`、`protocol`、`stream`、`requested_model`、`returned_model`（上游未提供时为 null）、`latency_ms`、`question`、`reply` 和绑定当前管理员、渠道参数、协议及版本的五分钟有效 `test_id` |
| PUT | `/api/v1/settings/agent/model` | 提交测试参数、测试返回的具体 `base_url`、`protocol`、`stream` 和 `test_id` 启用该渠道，返回最新设置。旧配置默认使用普通响应。省略协议时使用 `chat`。传 `{slot: 1 或 2, revision, disable: true}` 移除对应备用渠道并清除其凭据。版本过期返回 409 |

Key 由服务端加密保存，接口响应只显示是否配置。同一渠道且同一地址时可留空沿用当前 Key。供应商未提供模型目录时可直接输入对话模型 ID。主渠道首次保存前沿用环境配置。

管理员在「设置 → Agent 服务配置 → 系统 Agent 大模型」选中渠道，点击「探测模型」后可搜索选择或手动填写型号。点击「测试模型」仅生成模拟回复，测试与真实接待记录独立。点击「保存并启用」后新请求使用保存的配置。

管理员在「系统 Agent 大模型 → 调整优先级」上下移动渠道，点击「保存顺序」后，每个新请求按保存的顺序尝试，默认顺序为主渠道、备用 1、备用 2。跳过未配置的渠道，复聊摘要额外跳过不支持的模型。模型探测和测试只访问选中渠道。连接异常、HTTP 408 和 5xx 在时间允许时按 300、600 毫秒退避重试，空响应最多重试一次。401、402、403、429 直接切换。模型调用总预算取服务端超时和 38 秒中的较小值，按剩余渠道均分剩余时间。全部渠道不可用时，接待沿用原岗位配置的匹配与核验规则。

`last_call` 是最近一条客户端发起的系统 Agent 模型调用，无记录时为 null。包含 UTC 时间 `at`、按顺序列出的 `attempts`（slot、revision、请求次数 count、结果 code 和可选 http_status）、回复处理状态 `status`、回复条数 `message_count` 和客户端上报的 `delivery_status`。空回执表示尚未上报。设置页测试、管理员试答和复聊摘要独立于这条记录。

生产管理员各用自己的账号登录 `https://119.91.113.100/settings`，启用的模型配置对系统 Agent 全局生效。旧的 HTTP 页面会显示 HTTPS 入口链接。旧端口继续服务现有 Windows 客户端。Caddy 在公网 80 完成证书校验并自动续期，在 443 提供 HTTPS，仅通过宿主机回环端口 14222 访问设置监听器。

持久化加密使用 `AGENT_LLM_CONFIG_SECRET`，缺省时从生产登录签名密钥派生。启用后应保留原加密密钥供重启和数据库备份恢复使用。

## 岗位工作地址与面试点

岗位详情和保存沿用 `/api/v1/service-positions` 系列接口。岗位响应带有所属 `city_id`，用于准确回填城市。网页表单提交 `work_address` 与 `interview_address`，分别表示工作地址和默认面试地址。已有的 `address` 单地址记录仍可读取。用户通过新表单保存后，两个地址独立存储，旧客户端可继续读取兼容字段 `address`。

`interview_points` 接受旧名称字符串及 `{name,address,interview_time?,checkin_guide?,favorite_title?}` 对象。Dify 正式预约使用所选点的地址和专属时间，未设时间沿用默认日程。收到到场消息时按登记的点名和地址查找专属指引。Agent 将各点的地址、专属时间与指引加入咨询上下文。城市资料对 Dify 的默认取值优先级沿用原有规则。

地图选择保存面试点 `{name,address,lng,lat,location_message?}`，工作地点保存 `work_location_name`、`work_address`、`work_coordinates`（纬度,经度）和 `work_location_message`。随卡文字最多 500 字。命中已配置地点的定位咨询时，Agent 和支持有序回复的 Dify 返回结构化 `location_card: {name,address,lng,lat}`，正文使用已保存的随卡文字和地址。客户端确认文本发送后可尝试发送原生卡。旧 Dify 客户端收到同一地点的导航链接。

`favorite_title` 是企微收藏位置卡的完整名称，支持最多 100 个字符的单行文字。`favorite_delay_ms`（0 到 60000）保存 Dify 在已确认面试点、求职者索要定位时，从地址文字发出到位置卡的计划间隔。空标题清除绑定和间隔。管理员调用 `POST /api/v1/agent/chat`（`dry` 或 `preview`）或 `POST /api/v1/dify/preview`（`dry`）询问面试定位时，可读取 `favorite_location_preview`。返回 `needs_point`、`not_configured`、`position_disabled` 或 `windows_unavailable`。Dify 命中已配置点时还返回 `trigger` 与 `after_address_delay_ms`。预览不下发发送任务，收藏名称保持独立于模型输入。

管理员的 `GET/PUT /api/v1/agent-flow` 在节点 `parts` 中用历史类型 `favorite_location` 保存地址和导航链接步骤。地点标识 `interview_point` 取面试点名称，或用 `@work_address` 指向岗位工作地点。发送前等待用 `delay_before_ms`，发完后间隔用 `delay_ms`，顺序以 `parts` 为准。面试点须有详细地址及独立的经纬度。工作地点读取 `work_address` 和仅用于工作地点的 `work_coordinates`（纬度,经度）。新版 Windows 通过 `GET /api/v1/agent/flow?device_code=:code&location_links=1` 获取已启用的位置步骤，`body` 包含地址和导航链接，使用现有文字发送及回读链路。地点资料失效时返回空 `body`，客户端暂停并报告原因。旧占位步骤在流程启用并重新保存前继续跳过。旧客户端请求与旧开场兼容序列过滤该类型。若回滚客户端，在途会话的快照可能保留此步骤，旧客户端会暂停以待人工核对。

画布地点步骤保存时会一并读取岗位中的随卡文字。修改岗位地点资料后重新保存流程，新会话才使用更新的地点和文字。当前画布地点步骤的发送格式是文字与导航链接。

## 微信账号列表的回复来源

`GET /api/v1/agent/devices` 沿用登录鉴权及用户设备范围过滤，`items[]` 新增安全字段 `reply_provider: "agent" | "dify"`。只有配置值为 dify 时返回 dify，其余与实际运行默认一致返回 agent；不返回 Dify 密钥或连接凭据。页面用该字段展示回复来源并选择入口，不通过 GET 改变来源。已配对设备额外返回 bridge_state（online、offline 或 scanning）和 last_heartbeat_at（UTC ISO 8601 或 null），以及 `client_commit`（客户端心跳上报的 git 版本，空串表示旧版客户端还没上报；旧客户端心跳不带该字段时保留上一次已知值，不会清空）。只有启用设备在 60 秒内上报 online 时，online 和 status 才为 true。`is_enabled` 为账号的后台启用状态，供城市接待设置筛选账号。已启用的离线账号也可绑定岗位。

支持新版运行状态的设备会附带 windows_runtime，包含 connected、wecom_available、reply_ready、reason、sync、backlog。超过 60 秒未刷新则标记离线并停止领取网页发送指令。

已配对设备的 `reception` 和平台 `GET /api/v1/enterprises` 各账号的 `reception_detail` 提供接待状态。bound_tail 为绑定账号数字尾四位。block 为 null 或包含 reason、observed_tail、seconds 的当前连续阻塞记录。identity_conflict 表示身份冲突，recipient_picker_open 表示选人窗口占用。队列未同步、过期或截断时 queue 为 null，queue_issue 分别为 missing、stale、truncated。完整快照包含客户待回复 customers、通讯录待开场 contacts、待核对 review 和客户最长等待 wait_seconds。last_outbound_at 为该账号最近一次有企微出站记录的私聊时间，包含人工发送。

旧客户端的 `recipient_blocked` 表示有一条会话未通过收件人核验。已启用发送的设备在企微在线且该状态仍新鲜时，可以继续领取网页发送任务。客户端领取前检查发送桌面，每条发送仍执行原有核验。分配的观察模式云电脑仍受原发送限制。

`recipient_picker_open` 表示企微选人窗口占住发送桌面。设备保持在线，自动回复及设置备注指令继续排队，窗口关闭后随下一次正常心跳恢复领取。已领取的普通或预约备注指令若因选人窗口未执行，可用当前有效租约向 `/api/v1/bridge/devices/:code/receipts` 提交 `status=deferred`、`error=recipient_picker_open` 退回队列。

普通企微私聊的真实成功回执也必须提交目标 `contact_id` 加实际出站消息号（形如 `S:<账号>_<对端>:<消息号>`）。另一个私聊、群聊、缺失消息号或只有消息号均返回 422，不改变指令状态；独立出站记录先到时仍按原会话和内容核对。已入账的旧回执可以原样重传，新任务不接受旧客户端仅凭键盘操作生成的回执。通过此校验只证明回执与原任务对应，不证明 Win 发送前打开了哪条会话。

`GET /api/v1/agent/devices` 的 `items[]` 附带 `cloud_assignment.state`，可为 `available`（可申请）、`unavailable`、`requested`、`assigning`、`waiting`（超过两分钟仍待客户端）、`connected`（本次配对收到过有效心跳）。当前是否在线以心跳状态为准。登记进空闲池的机器仅在管理员选机接口展示。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/api/v1/agent/cloud-agent/:code` | 为有权限查看且尚未配对的账号提交站内申请。重复提交返回当前状态。 |
| GET | `/api/v1/agent/cloud-agent/machines` | 管理员读取已登记且在线空闲的云电脑，返回 `{items:[{code,name}]}`。 |
| PUT | `/api/v1/agent/cloud-agent/:code` | 管理员提交 `{machine_code}`，原子预留云电脑。账号或机器已被占用时返回 409。 |
| POST | `/api/v1/bridge/devices/:code/cloud-assignment` | 预装云电脑通过可信 HTTPS 用独立机器令牌轮询。返回 `{assignment:null}` 或当前待应用的 `{assignment:{id,device_code,bridge_token}}`。凭据仅返回给已分配的机器，响应禁止缓存。 |

分配后的 Windows 心跳使用可信 HTTPS，并上报有效的 `runtime`。目标账号凭本次凭据上报 `scanning` 或 `online` 后，分配才会完成。待配对期间，常规配对或自注册试图换发目标账号及预留机器的凭据会返回 `409`。

账号列表的 `position_id`、`factory_ids` 和 `factories` 按 Windows 已确认的回复来源返回。Agent 显示一个接待岗位和该岗位所属工厂，Dify 显示默认岗位和多工厂接待范围。保存接待设置时，`PUT /api/v1/agent/devices/:id` 按当前来源写入对应配置。网页提交 `expected_reply_provider`，来源已变化或正在切换时返回 409。旧账号沿用原接待岗位，Dify 的多工厂配置随切换保留。

岗位的 `base_sections.registration_form` 填写了索要姓名、电话的报名表时，Agent 私聊在两项都缺失时优先使用该表。已有一项只追问另一项。明确要求报名只启动登记，待求职者确认具体场次后才发通知。常规面试时间支持“周一至周六 上午10点40分准时到”，单一面试点的邀约带上点名，默认群名单省略岗位名中已有的同名单位前缀。

正式企微私聊的 `POST /api/v1/agent/chat` 支持同一人代报多人，按设备、账号、会话、岗位保存人数和姓名、手机号配对。可一次发多行、连续填表或分轮补齐。只缺一人号码时，可在明确点名追问的出站之后单发号码。姓名和号码无法一一对应时要求核对。资料齐后按岗位日历邀约，短答须对应已发的同人数邀约。确认前部分人退出时，按追问后明确回复的名单重新邀约。确认同场后，默认私聊通知列出同行姓名，生成一张定位卡，按人向绑定报名群排队并分别核对回执。

客户答应已核实的面试邀约时，若该条来信尚在同步，`POST /api/v1/agent/chat` 返回 `{ok:false, code:"reply_mode_pending", error:"appointment_inbound_pending"}`。客户端保留当前轮次，继续处理其他会话，待原私聊来信同步后再核验预约。

报名通知群从 `GET /api/v1/agent/devices/:code/groups` 返回的已同步群中选择。群条目的 `selectable` 表示当前账号下能否唯一核对该群。更新 `group_chat` 时，空字符串解除绑定。重新保存唯一可识别的旧群名也会保存为企微群会话 ID，无法核对的新值返回 422。Agent 和手动登记使用群 ID。入队与领取时均核对目标群，`group_notified` 在收到目标群的真实成功回执后写入。`notify_detail` 可说明绑定或发送失败原因。

预约备注：账号创建/更新接口接受 `appointment_dispatch_enabled`（默认 false）、`appointment_remark_template`（默认 `{姓名}{手机号}`）、`appointment_notice_template`（默认带完整时间地点，≤500 字）、`appointment_group_template`（默认 `{姓名}{手机号}{公司}{面试日期} {面试时间}`，≤200 字）。备注模板必须包含姓名和手机号，实际备注超过32字则不执行；通知模板和群模板必须包含 `{姓名}`，支持 `{手机号}`、`{城市}`、`{面试日期}`、`{面试时间}`、`{面试地址}`，且不允许控制字符。群模板另支持 `{公司}`，默认格式日期为 M/D，企微昵称和登记备注不参与渲染。开启后，新确认的预约在备注读回核验后生成私聊和群通知。私聊 `appointment_notice` 发送模板文字，实际正文留档在 `appointment_dispatch.notice`。匹配到唯一且有坐标的岗位面试点时，另生成 `appointment_location` 原生定位卡，依赖 `after_command_id` 所指的私聊文字。报名群沿用 `group_chat`，`group-notify` 只发送群模板，群绑定失效按 30 秒 / 2 分钟 / 10 分钟退避。

开启预约备注的账号支持结合具体面试安排的口语确认（如“好的”“没问题”“👌”），无需固定口令。短答须对应当前客户最近24小时已实际发送的核对消息；工资认可、疑问、否定、条件句、资料变化及未送达的核对不能自动确认。Agent 未约定时段不再默认补10点，Dify 核对后可自然应答；关闭功能的账号保留原判定路径。Dify 仅对有已送达核对上下文的未识别表达调用现有非思考模型判断语义，结果须带原话依据且未改变安排；模型异常、不确定或账号/资料发生变化时保留待确认，不执行改备注和发群。

设备 `POST /api/v1/bridge/devices/:code/claim?appointment=2` 声明支持 `appointment_remark`、`appointment_notice`、`appointment_location`；`appointment=1` 的旧客户端继续处理普通消息，预约指令保留至新版领取。私聊文字和卡片均须在执行前用 `POST /api/v1/bridge/devices/:code/appointment-check`（设备令牌，body `{command_id,lease_token}`）复核授权。备注成功回执的 `message_id` 为 JSON 读回证据字符串 `{account_id,conversation_id,remark}`。私聊文字和卡片各向 `/receipts` 上报同一目标会话各自的真实消息 ID。文字确认发送 3 秒后可领取卡片，模拟回执不解锁卡片。面试登记的 `appointment_dispatch` 提供 `text_status`、`location_status`，定位卡可能为 `not_configured`（无唯一有效配置）或 `waiting_text`（等文字确认），整体状态会显示 `location_pending`、`location_failed` 或 `location_unknown`。可从已有队列单独重试明确未发送的定位卡，未知状态保持待核对。群通知待重试时有 `retry_at`、`retry_count`。

客户端通过 `POST /api/v1/bridge/devices/:code/groups` 上报 `{account_id, complete:true, groups:[{conv_id,name}]}`，成功读取空清单也可替换，读库失败时应跳过上报。仅接受当前已登录设备的账号，换账号后隐藏上一账号的清单。旧客户端格式兼容至首次接收账号级快照。网页群列表的 `sync_state` 为 `waiting`、`legacy`、`synced` 或 `stale`，并返回 `synced_at`。升级时已有且可唯一对应群 ID 的 Agent 配置会迁移，无法确认的旧名称保留待核对。

GET /api/v1/agent/devices/:code/login-qr 保留原 available 与可用图片字段。另返回 login_status，区分 logged_in、waiting_for_scan、waiting_for_qr、qr_expired、disconnected、device_disabled 和 authorization_failed。新鲜企微登录心跳可确认登录完成，超过两分钟的二维码截图不再返回。限时安全验证由操作者在 Win 的官方企业微信窗口完成。

网页通过 `POST /api/v1/agent/devices/:code/verify-code` 提交手机企微显示的验证码或按企微要求收到的短信验证码。沿用用户设备范围校验，设备必须启用。请求体为 `{code: string}`，接受 4–8 位数字并保留前导零。响应为 `{ok: true, verification_status: "pending"}`。验证码只保存在服务进程内存中，最长两分钟。

`GET /api/v1/agent/devices/:code/verify-code` 仅接受该启用设备自己的桥接令牌。返回 `{available: true, code, at}` 后立即清除验证码，未提交、已领取或已过期时返回 `{available: false}`。响应禁止缓存。网页从 `login-qr` 读取本次提交的可选状态 `verification_status`，包括 `pending`（待领取）、`received`（服务端已下发）、`expired`（两分钟内未领取）与 `unconfirmed`（下发一分钟后仍未确认登录）。登录成功沿用企微登录心跳。

POST /api/v1/agent/devices/:code/login-qr/refresh 让客户端刷新登录二维码。设备启用且最近 60 秒内有桥接心跳时，写一条 `kind=refresh_login_qr` 的指令（无正文、不关联客户）；同一设备 60 秒内重复请求只入队一条，返回 `{queued, command_id, deduped}`。客户端领到后点击企微登录窗的「刷新」，等待约 4 秒再立即截取新码上传；超过 5 分钟未领取的指令作废。云上 Agent 在试运行期间需在云电脑的企微窗口刷新，调用此接口会返回 `409`。

账号页“工作流配置”统一进入话术流程画布。系统 Agent 按绑定的岗位打开流程，Dify 用 `/recruitment-flow?test_engine=dify&device_code=...` 打开接待测试，并选中有权访问的账号。旧 `/dify-connection` 返回 302，保留设备码和岗位参数。账号回复来源仍由专用接口读取和显式保存，模拟回复通过隔离预览接口调用。

## 设备人工发送队列的只读检查

`GET /api/v1/bridge/devices/:code/config` 使用对应设备的 Bearer token（服务间调用沿用 `X-Profile-Token`）。响应新增 `command_queue: {queued: number, claimed: number, unknown: number}`，默认均为 0。统计仅覆盖该设备、包含全部历史记录，不受最近 50 条列表限制，不返回客户或消息正文。

Agent 的下发配置带当前单岗 `position_id`（已绑定时），岗位话术只含该岗位与通用条目。Dify 继续按工厂接待范围下发。

合并等待窗口 `merge_delay`（单位秒，范围 0–30）随该接口下发，同时保留客户端读取的 `merge_delay_seconds`，两者取值一致。设备未配置或老数据缺少该键时按 **8 秒** 下发，而不是 0：扫描间隔 20 秒，0 秒窗口会让客户分两条发来的姓名和手机号永远进不了同一批。保存 0 表示运营主动关闭合并等待；保存超过 30 或非数字时回退为 8。

该 GET 不领取任务、不回收过期租约、不改变任何任务状态；队列计数为实时值，不参与配置 `version`。启动前应读取本次响应的计数，不能复用旧缓存；`queued` 或 `claimed` 非零时先核对原任务，`unknown` 需人工核对送达结果，不应盲目重发。字段缺失表示服务尚未支持统计，不能当作队列为空。此字段仅用于检查，不会自动启动或暂停客户端。

## AI 急停与暂停期间未回复清单

急停是账号级开关，主键为 `device_code`：换登录账号后运营的暂停意图仍然有效。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/v1/agent/devices/:code/ai-control` | admin / recruiter | 读取急停状态 `{paused,paused_at,resumed_at,updated_by,updated_at}`，无记录返回未暂停默认值 |
| PUT | `/api/v1/agent/devices/:code/ai-control` | admin / recruiter | 提交 `{paused: boolean}`。置 true 写 `paused_at`，重复置 true 不覆盖原值；置 false 写 `resumed_at` 并清空 `paused_at`，响应额外带 `pending_catchup`（恢复前剩余的待回复条数） |
| GET | `/api/v1/agent/devices/:code/catchup` | admin / recruiter | 暂停期间未回复清单，只读不补发。`since` 为暂停时刻；排除已回复、人工接管、`disqualified`、老客户暂停和已标记「不回复」的会话，最多 50 条。每条带 `waiting_seconds`（距最后一条客户消息的秒数）和 `dismissed`（已排除，恒 false，保留字段供前端类型稳定） |
| POST | `/api/v1/agent/devices/:code/catchup/dismiss` | admin / recruiter | 提交 `{customer_ids: number[]}`（最多 200 个，非法值跳过）。标记「不回复」，之后 catchup 不再出现。`INSERT OR REPLACE` 幂等，`dismissed_by` 记当前用户名；返回 `{ok: true, dismissed: n}` |
| DELETE | `/api/v1/agent/devices/:code/catchup/dismiss/:customerId` | admin / recruiter | 取消「不回复」标记，该客户重新出现在 catchup 列表里。无记录也返回成功（幂等），返回 `{ok: true, removed: n}` |

急停对 AI 回复的拦截在服务端完成：`POST /api/v1/agent/chat` 在账号暂停时返回 `{ok:false, code:"reply_mode_pending", detail:"账号已暂停自动回复，请到网页处理"}`，不生成回复、不入队指令。**这里复用 `reply_mode_pending` 是为了兼容尚未升级、还不读 `ai_paused` 的客户端**（旧客户端对该 code 的处理是「不发送、保持待回复」）；等客户端能读 `ai_paused` 后可改为独立 code。人工发送（`manual-reply` / `bridge_commands`）不受急停影响。

`GET /api/v1/bridge/devices/:code/config` 增加 `ai_paused: boolean`。客户端读到 true 停止 AI 生成与发送，但仍继续扫描入库；人工指令不受影响。

会话列表 `GET /api/v1/agent/conversations` 每项增加 `reply_owner` 与 `reply_owner_reason`。优先级：`account_paused`（账号已暂停）> `human`（人工接管）> `old_customer_paused`（老客户暂停）> `old_customer_allowed`（老客户允许）> `ai`（AI 接待中）。账号暂停时所有会话统一显示 `account_paused`。 当前账号、岗位和原私聊均匹配时，缺失的姓名与手机号读取已有面试登记资料，已填的会话资料优先。

## 企微同名会话核验

| 方法 | 接口 | 用途 |
| --- | --- | --- |
| GET | `/api/v1/agent/conversations?device_code=…` | 现有会话列表。需要确认的会话带 `recipient_binding: {status,remark}`，用于会话详情提示。 |
| POST | `/api/v1/agent/conversations/:id/recipient-binding?device_code=…` | 有设备权限的坐席为该会话领取唯一备注。首次或旧备注失效时生成，等核验期间重复领取返回原备注。 |
| GET | `/api/v1/bridge/devices/:code/config` | 设备令牌读取已知登录账号的 `recipient_bindings_account_id` 和 `recipient_bindings: [{conversation_id,status,remark}]`。账号或名单变化与配置版本无关，客户端需读取每次响应。 |
| POST | `/api/v1/bridge/devices/:code/recipient-binding` | 设备令牌上报 `{account_id,conversation_id,status,remark?}`。账号须与当前设备登录账号一致，会话须已同步。 |

## 对话管理发送素材

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/v1/agent/conversations/:id/send-options?device_code=…` | 有设备权限的用户读取可发素材。返回 `{items:[{kind,id,name,address?,position_name?}]}`。位置卡取自该账号接待岗位已启用的开场卡，图片取自通用素材及对应岗位。 |
| POST | `/api/v1/agent/conversations/:id/send` | 原文字发送兼容。传 `{device_code,content?,attachment:{kind:"location"\|"image",id}}` 可发一张已保存的素材。绑定到当前企微私聊。文字可选，有文字时先确认文字发出再领素材。返回 `commands[]` 中每条消息的 `command_id`、`message_id` 和状态。重试相同请求应重用 `Idempotency-Key`。202 表示请求已入队。 |

支持素材的 Windows 通过桥接 `claim?manual_attachment=1` 领取。未确认收件人或发送结果时，网页展示失败或待核对。旧客户端不领取素材任务。位置卡沿用选点保存的 GCJ-02 和企微原生格式。图片沿用带哈希的素材下载路径与发送回读。

同时声明 `recontact=1&manual_attachment=1&recovery_anchor=1` 的客户端可领取一次原私聊核验重试。限设备在原租约内明确报告发送前会话核验失败、消息 ID 为空且仍未观察到出站的超期岗位答复和面试补卡。服务端重查最新来信与原业务条件，返回的 `attachment.recovery_anchor` 含 `event`（原消息编号）、`last`（最新来信编号）、`direction`、`stamp`（秒）和 `digest`（原文去除首尾空白后的 SHA-256）。客户端核对本机原账号、会话、消息、时间和唯一上下文后才允许继续。旧版、已尝试重试或发送结果未知时停止。
| POST | `/api/v1/agent/devices/:code/remark` | 让客户端把备注写进企微。提交 `{name,remark,conversation_id?,user_id?}`，入队 `kind=set_remark` 并返回 `{queued,command_id}`。备注最多 32 字；设备心跳超过 60 秒返回 `409`。 |

状态依次为 `conflict`（发现同名，尚无备注）、`awaiting`（已生成备注，等 Win 回读）、`verified`（Win 已核验这位联系人名下的备注）、`needs_confirmation`（已核验的备注失效）。设备可上报 `conflict`、`verified` 或 `needs_confirmation`。后两项必须带准确的备注，过期结果返回 `409`。

领取备注只生成备注码，不会自己改名。点「自动设备注」后服务端入队 `kind=set_remark`，Win 端点企微界面写入并回读本地库确认，成功才回执；随后配置下发、客户端比对一致才转为 `verified`。备注指令与消息共用 `bridge_commands` 队列，但不要求发送就绪——发送不可用时客户端只领 `set_remark`（`claim?only=set_remark`），不会碰消息队列。未核验时网页发送被拦截，已排队消息继续由 Win 在实际发送前校验。


## 二、人设与开场（后台配置）

一个岗位一份人设；开场是这个岗位下按 `seq` 排序的条目，支持文本、图片、视频。

<!-- api-check:start -->

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/v1/agent-persona?position_id=:id` | admin | 读取人设、开场、列表的 `opening_revision` 及是否与画布共享的 `shared_opening` |
| GET | `/api/v1/agent-persona` | admin | 全量摘要，列表页显示「已配几条」用 |
| PUT | `/api/v1/agent-persona` | admin | 保存人设，body `{position_id,content,status?}` |
| POST | `/api/v1/agent-opening` | admin | 追加一条开场。图片、视频、位置卡可带 `caption`，事务内保存为该条前的独立文字。共享开场必填 `revision` |
| PUT | `/api/v1/agent-opening/:id` | admin | 编辑类型、正文、素材、间隔、状态或配文。共享开场必填 `revision` |
| DELETE | `/api/v1/agent-opening/:id` | admin | 删除一条。共享开场必填查询参数 `revision`，缺失或过期时返回 409 |
| POST | `/api/v1/agent-opening/batch-delete` | admin | 一次删除本岗位选中的条目。提交 `position_id`、`ids` 及读取开场时返回的 `opening_revision`（请求参数名 `revision`）。列表变更时返回 409。 |
| POST | `/api/v1/agent-opening/reorder` | admin | 重排。请求含 `position_id` 和 `ids`，共享开场必填 `revision` |

<!-- api-check:end -->

**开场条目的字段**

| 字段 | 类型 | 约束 |
|---|---|---|
| `kind` | string | `text` / `image` / `video` / `location` |
| `content` | string | `text` 必填，最多 2000 字。`location` 是含 `name`、`address`、`lng`、`lat` 的 JSON 字符串，地址和有效坐标必填。 |
| `media_name` | string | `image` / `video` 必填，不能带路径分隔符 |
| `delay_ms` | number | 发完这条等多久，服务端夹到 `[2000, 60000]` |
| `status` | string | `enabled` / `disabled` |

保存人设示例：

```bash
curl -X PUT http://127.0.0.1:8080/api/v1/agent-persona \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"position_id":1,"content":"你是陈姐，在广东做工厂招工十几年……"}'
```

追加一条文本开场：

```bash
curl -X POST http://127.0.0.1:8080/api/v1/agent-opening \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"position_id":1,"kind":"text","content":"你好，我们这边在招普工","delay_ms":2000}'
```

---

## 三、Agent 会话（客户端 + 调试台）

<!-- api-check:start -->

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/v1/agent/context?position_id=:id` | admin | 调试台用：事实 / 人设 / 开场 / 话术库 / 适用问答 knowledge / 资料来源 / 模型是否配置 |
| GET | `/api/v1/agent/opening?device_code=:code` | 设备令牌或服务令牌 | 按岗位读取开场，包括原生 `location` 卡的坐标和地址；显式加 `mode=flow` 只展开首个等待节点为止的消息；岗位停用时返回空清单和“岗位已停用” |
| POST | `/api/v1/agent/opening/log` | 设备令牌或服务令牌 | 客户端逐条回执：`{session_key,device_code,position_id,seq,kind,status,error}`，返回 `trace_id` 供运营回查发送证据。该设备也可凭设备令牌提交最多 20 条 `opening_rounds`，同传 `account_id`、`generation` 和 `opening_version`。每条包含原私聊 `session_key`、触发来信 `inbound_id`、`card_seq`、招聘文字出站时间 `started_at`、定位卡出站时间 `delivered_at` 和企微 `card_id`。时间使用毫秒；卡片待核对时 `delivered_at` 为 `null` |
| GET | `/api/v1/agent/opening/state?device_code=:code&session_key=:key` | 设备令牌或服务令牌 | 该会话是否已经发过开场，返回 `{ok,sent,sent_at,source,position_id}`。判定按**企业微信账号**（`agent_conversations.account_id`，从会话键 `S:<account>_<contact>` 解析），同一账号换设备仍算发过；`account_id` 为空的历史行按会话键兜底。`source=conversation` 表示列值，`opening_log` 表示只有历史回执。客户端发开场前必须问一次 |

位置卡发送前可在 `/api/v1/agent/opening/state` 额外传 `card_version`（当前开场配置版本）和 `card_seq`（位置卡序号）。该查询要求请求设备自己的令牌，并返回 `card_permission`。`allow` 允许继续本地收件人核验，`retry` 表示账号暂停或接待来源正在切换，`hold` 表示客户、岗位或位置卡配置已不符合发送条件。开场文字和位置卡各有回执，文字已发仍保留其防重发标记。
| GET | `/api/v1/agent/archive?session_key=:key` | admin | 查面试档案：姓名 / 电话 / 城市 / 面试日期与时段（模型 JSON 判断结果累积） |
| GET | `/api/v1/agent/archive/list` | admin | 面试登记清单。`has_conversation` 表示精确关联到一条会话，此时同时返回字符串 `customer_id`，可与 `device_code` 一起定位原对话。`group_chat` 显示通知对应的目标。状态包括 `incomplete`（信息未齐）、`awaiting-confirmation`（预约未确认，群通知未入队）、`no-group`（未绑群）、`group-unavailable`（无法确认目标群）、`not-queued`（登记已确认但通知未入队）、`pending`、`queued`、`claimed`、`sent`、`failed`、`unknown`。群会话匹配且设备回执确认实际发送后显示 `sent`。 |
| POST | `/api/v1/agent/archive/:key/recover-group-notice` | admin | 核对原会话已跳过的赴约确认及已发的私聊文字和位置卡。提交 `{device_code,text_command_id,location_command_id}`。当前账号、接待岗位、唯一面试点、预约与回执一致且确认后没有新消息时，在原档案补记确认并创建或返回群通知任务。不会重发私聊或自动改备注。返回 `{command_id,status}`，202 表示已入队或已领取，409 表示证据或状态不匹配。 |
| POST | `/api/v1/agent/archive/manual` | admin | 手动新建约面试（没走 Agent 对话的客户），绑了群聊自动推送姓名、手机号、公司和预约时间。可选 `position_id`（用于查公司）和 `remark`（用于登记核对）。 |
| PUT | `/api/v1/agent/archive/:key/arrival` | admin | 到达状态标记，body `{arrival_status: ""/arrived/noshow}` |
| PUT | `/api/v1/agent/archive/:key/remark` | admin | 更新用于登记核对的备注，body `{remark}`（≤64 字）。 |
| POST | `/api/v1/agent/archive/:key/followup-summary` | admin | 读取当前登记精确关联的近期对话，按需生成跟进摘要 `{intent,discussed,experience,next_question,quote}`。字段无依据时返回 null。无会话或候选人文字时返回 409。结果仅用于网页，生成操作不清未读、不改登记、不发消息。 |
| GET | `/api/v1/agent/candidates?status=&recruiter_id=&event_date=&interview_date=&interview_state=&page=&page_size=` | admin | 候选人员管理：由面试登记聚合出候选行 + 分页统计。每行新增 `interview_state`：`confirmed`（已约，有确认且有日期时间）、`pending`（有日期时间未确认）、`none`（无面试安排）、`incomplete`（缺姓名或手机号）。`interview_state` 可按这四值筛选。 |
| GET | `/api/v1/agent/candidates/:key/messages?before_id=` | admin | 只读查看登记对应的真实对话，按精确 session_key 关联设备及客户；每页最多 200 条，不清未读、不发送 |
| POST | `/api/v1/agent/chat` | admin/设备令牌 | 一轮对话，body `{device_code,position_id,session_key,text,dry,sent_summary?,turn_id?}`。设备令牌须匹配设备码，Agent 只能读取该设备绑定的岗位。企业微信私聊中分条发送的姓名和手机号可从该会话已同步消息补齐，生成回复时带上已收到的报名字段。管理员可按岗位独立试答。生成期间来源或岗位发生变化时，暂停旧回复并返回 `agent_binding_changed`。 |
| POST | `/api/v1/agent/faq-media/validate` | 对应设备令牌 | 发送前复核问答素材。提交 `{device_code,trace_id,session_key,name}`，计划仍适用于该设备、会话和岗位时返回 `{ok:true}`，配置变更时返回 409。 |
| GET | `/api/v1/agent/execution-traces?trace_id=&session_key=&device_code=&position_id=&limit=` | admin | 查询试答或正式会话的岗位、资料来源、流程版本和结果证据。模型返回 402、502、503、504 时，`/agent/chat` 可按唯一有效岗位问答、匹配素材或地点答复，也可追问未定的到厂时间。`stage` 标记对应来源及“模型不可用”，`model` 为空，实际发送仍查 `delivery_status`。 |
| POST | `/api/v1/agent/execution-traces` | admin/设备令牌 | 为客户端直接执行的流程节点创建执行记录，返回 `trace_id` |
| POST | `/api/v1/agent/execution-traces/:trace_id/delivery` | admin/设备令牌 | 客户端回传真实发送结果：`{status,message_id,detail,device_code,session_key,node_key}` |
| GET | `/api/v1/agent/execution-traces/:trace_id/appointment-delivery?device_code=&session_key=` | 对应设备令牌 | 复核该会话的面试通知定位卡是否仍有效。只返回 `{ok:true,active:boolean}`，不泄露预约资料，不产生发送任务。 |
| GET | `/api/v1/agent-flow?position_id=:id` | admin | 读取岗位节点流程、节点、边和画布视口。`shared_opening` 为共享开场的节点键，节点条目含 `opening_id` |
| PUT | `/api/v1/agent-flow` | admin | 事务保存整张流程图和共享开场并递增版本。可带 `opening_version` 检查并发，以及 `use_position_opening` 或 `create_shared_opening` 关联开场 |
| GET | `/api/v1/agent-flow/opening-recontact?position_id=:id` | admin | 读取旧开场最后一张原生定位卡上的复聊设置和开场版本 |
| PUT | `/api/v1/agent-flow/opening-recontact` | admin | 保存岗位下指定企微账号的开场复聊，参数为 `position_id`、`device_code`、`enabled`、`opening_version`、`wait_minutes`、`message`。开启或修改从保存时起生效，仅覆盖招聘文字加原生定位卡的开场 |
| POST | `/api/v1/agent-flow/migrate` | admin | 从岗位开场生成停用画布，按原顺序连发后等待一次回复；已有画布时返回现有版本 |
| GET | `/api/v1/agent/flow?device_code=:code` | 设备令牌 | 客户端读取设备岗位的启用流程。共享开场从 `position_opening` 读取，同一位置按现有文本协议下发地址和导航链接。后续节点选用的独立地点仍通过 `location_links=1` 下发 |
| GET | `/api/v1/agent/state?device_code=:code` | 设备令牌；`summary=1` 仅管理员 | 客户端读取会话状态用于重连对账；管理员读取单设备去标识汇总 |
| POST | `/api/v1/agent/state` | 设备令牌 | 客户端批量上报会话阶段和流程快照 |
| GET | `/api/v1/agent/config-sync?device_code=:code` | admin | 单设备最近配置拉取摘要；未上报不推断已同步 |
| POST | `/api/v1/agent/config-sync` | 对应设备令牌 | 上报客户端实际检查/同步的流程与旧开场版本，不含正文 |

<!-- api-check:end -->

**系统 Agent 自动复聊**

系统 Agent 在当轮回复的模型 JSON 中提供 `followup`。`{"needed":false}` 表示无需复聊。`needed: true` 时使用已有岗位规则 `work_location`（回答工作地点）或 `interview_invite`（明确邀请面试），并附简短 `reason`。缺失或无效的决定不影响原回复。管理员可在正式回复的执行记录 `reply.followup` 核对决定。设备响应的 `reply` 不含该字段，设备侧 `raw` 会移除该字段。模型 JSON 无法解析时，原始内容仅供管理员诊断。

正式接待由设备用 `turn_id` 关联该轮来信。纯文字和逐条回读的有序问答素材可以作为原回复。建立 Agent 复聊触发记录后，回执的设备令牌、设备码和会话必须匹配，否则返回 403。只有 `sent` 回执才启动计时。预览、试跑、发送失败和结果待核对都不会生成复聊任务。岗位规则及企微账号仍须启用，发送前继续检查会话是否已有新来信或停止跟进。

**Dify 第二回复路线（按设备）**

模式二优先读取「编辑岗位」已保存的同名字段，空白项沿用城市资料或旧岗位事实。有效资料变更后，下轮会建立新的 Dify 模型会话，招聘会话及报名状态沿用原记录。适用知识来自 `kb_faq` 中已启用并通过校验的通用及当前岗位问答。

每轮输入限制在 Dify 的 20000 字符以内：关键工资/时间/地点完整保留，原文段落和知识按本轮问题相关性选取完整条目，`retrieval.omitted` 显示未进入本轮的条目数；关键字段本身过长时返回 `dify_context_too_large`，不截断事实。保存资料不等于所有条目每轮都进入模型。生成前后仍对完整城市/知识上下文核验，变化时暂停旧回复。

Dify 的 `city_materials` 保留原接口名称，内容含当前生效的岗位表单和城市段落。试答的 `sources.fields` 和 `sources.sections` 展示来源，值为 `position`（岗位表单）、`city`（城市默认）或 `position_fallback`（旧岗位事实）。报名表单和面试通知供咨询回复使用。正式登记通过招聘流程确认和校验。

城市资料接口还接受 `knowledge_vertical_id:number|null`：显式绑定一个启用的知识品类，或留空。仅模式二读取该品类的通用/品类问答模板，并用当前城市与岗位事实渲染；仍读取无品类通用问答和当前岗位问答。不猜测品类、不混用历史城市/岗位编号、不改变模式一。取数依据 `sources.knowledge_vertical_id` 返回选择结果。面试地址与指引出现明确楼层冲突时返回 `dify_context_conflict`，暂停生成；`place` 保持工作地点，独立于 `interview_address`。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| PUT | `/api/v1/dify/cities/:id/materials` | 城市访问权限 | 合并保存城市默认资料。支持 `salary`、`work_hours`、`requirements`、`interview`、`prompt_sections`、`prompt_section_labels`、`social_insurances`、`interview_site_name` 和 `available_lines`，保留未提交字段和原嵌套键，写入城市历史 |
| POST | `/api/v1/dify/preview` | admin | `{position_id,text,dry:true}` 查看实际城市/岗位回退来源与适用知识；非 dry 需独立 `session_key:dify-preview:...`，生成模拟回答，不发送消息、不切换设备 |

会话操作 `PUT /api/v1/agent/conversations/:id/restart` 和 `PUT /api/v1/agent/conversations/:id/reset-disqualified` 要求 `device_code` 及授权用户 Bearer 或对应设备 Bearer。设备调用还须匹配当前企微账号和会话。未获权限返回 403，保留未读和恢复队列。

招聘工作台 `GET /api/v1/agent/recruitment-home` 从当前登录企业读取授权账号、接待待办、近期面试（含 14 天内临时加场）和招聘趋势。可按 `device_code` 筛选，越权返回 403。`new_today` 为首次来信的私聊数，`substantive_today` 为其中有非系统、非添加好友提示来信的会话数。`pending` 与企业列表 `service.replies` 统计新鲜队列中待回复、生成中、发送中和可重试失败，排除接管与已匹配后续真实出站的轮次。`sync_issues` 按账号列出缺失、过期或截断。`tasks/task_total` 展示当天核对项与当前待办，含最新一轮执行异常、资料已齐但今日来信后仍未约定的面试；`history/history_total` 单列历史挂起、结果未知及开场异常。两组各返回前 24 项，`at` 为毫秒时间戳。今日确认和场次人数包含已登记同行人。当前待转群按有效私聊报名人核对主报名和同行人的独立群消息，包含未入队、失败及结果待核对，模拟回执不销账。已核验的面试任务如缺通知、缺指令标记应发的定位卡或登记信息已变更，也会列入待办。面试登记 `GET /api/v1/agent/archive/list` 允许招聘员只读本人授权设备的登记，响应包含岗位 ID 供首页带条件跳转。

企业管理 `GET /api/v1/enterprises` 仅供平台管理员查看。企业 `available=false` 表示业务库暂不可用，此时 `usage` 和 `service` 均为 null。`service` 包含待发 `pending`、历史失败 `failed`、结果待核对 `uncertain`、待回复 `replies`、队列不完整账号数 `incomplete` 和当日 Dify 失败与异常。账号 `connection` 显示连接状态，`reception` 显示接待状态（paused、ready、unavailable 或 unknown）。

设备报表 `/api/v1/agent/status/dashboard` 支持可选 `device_code`，指定后设备、消息、会话、指令和异常均按授权账号汇总，账号越权或不存在返回 403。响应的 `errors.failed_today/ai_abnormal/dify_health/degraded` 读取北京时间当天真实 Dify 调用记录，按设备权限过滤；`queue.pending` 读取实际待发/已领取桥接命令。普通发送失败不计为 Dify 调用失败。

对话管理复用 `POST /api/v1/agent/takeover`。传入 `{device_code,customer_id,takeover:boolean}`，返回 `{success:true,takeover:boolean}`，只更新调用方有权限的单个会话。切到人工后，服务端阻止 Agent/Dify 为该会话生成新回复，取消尚未领取的自动提醒并停止自动复聊，网页人工发送可继续使用。恢复沿用当前回复来源，已撤掉的旧提醒和进入待核对的 Windows 画布流程需单独处理。设备配置 `takeover_sessions` 增删时 `version` 随名单变化，下发给 Windows 热更新。接口成功表示服务端已保存，客户端同步和已领取消息以各自执行证据为准。

- `messages.total`、`messages.hourly` 和 `device_ranking` 共享北京时间当天的实收、已发消息口径。`devices.active_today` 统计当天有该类消息或桥接心跳的已配置设备。
- `state_distribution` 统计当前可见的私聊会话状态。关联面试档案的已登记、已到场状态会纳入。历史邀约事件不会覆盖当前会话状态。
- `daily_trend` 以同一设备下私聊会话首次收到候选人消息的北京时间日期归组。每天的 `total` 为新增咨询数，`invited` 为这批会话中已有邀约依据的数量。依据包括系统标记已确认或到场的 Agent/Dify 面试档案、会话的已邀约或到场状态、历史邀约或到场事件。未确认的资料草稿、待邀约状态和群聊不计为已邀约。`rate` 为百分数，保留至多一位小数。跨日邀约计入首次咨询日。同一会话只计一次，零分母时 `rate=null`，整月无新增咨询时返回空数组。以上均按访问账号的设备权限统计。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | /api/v1/agent/devices/:code/reply-mode | admin | 读取设备已确认来源、目标、阶段、客户端最近确认时间、等待秒数和阻塞原因 |
| POST | /api/v1/agent/devices/:code/reply-mode | admin | {provider} 发起切换，{cancel:true,id} 发起已编号的撤回 |
| POST | /api/v1/bridge/devices/:code/reply-mode | 对应设备令牌 | 查询及上报切换。prepared 表示当前发送任务及回执已处理，applied 需要对应 id 和 provider。返回持久化切换状态 |
| GET | `/api/v1/agent/devices/:code/reply-provider` | admin | 返回 `{provider:agent/dify,configured:boolean}`，不返回密钥 |
| PUT | `/api/v1/agent/devices/:code/reply-provider` | admin | body `{provider:agent/dify,fresh_client_state_confirmed:true}`；兼容旧客户端的手动方式。客户端报告支持新切换后必须走 reply-mode |

设备选 Dify 后，`GET /agent/opening` 返回空清单与 `provider:dify`。`POST /agent/chat` 默认使用绑定岗位。求职者明确提到的城市在设备绑定范围内且只有一个可匹配岗位时，该会话切换到对应岗位，直接咨询使用该岗位资料。多个匹配岗位由求职者选择，超出绑定范围时说明该城市暂无可推荐岗位。素材请求缺少主题时，系统追问并在同一会话、同一岗位的下一轮保留所需的图片或视频类型，有效期为 5 分钟。返回兼容的 `reply.messages`。设备令牌必须匹配 `body.device_code`，Dify 模式要求 `session_key`。`dry:true` 返回中性岗位输入且不调用模型。Dify 会话以设备、当前登录账号、联系人、岗位和应用配置隔离。失败返回 `ok:false,provider:dify,code,error`，金额不在当前事实中时暂停发送。

模式二收到明确的图片、视频或面试导航请求时，服务端直接读取现有素材库与所选岗位面试点。回复按现有客户端协议返回文字和 `{type:"image"|"video",name,content}`，其中 `content` 用于网页试答展示素材名称。客户端下载沿用 `GET /api/v1/agent/media/:name`，模式二使用含文件哈希的名称，避免同名素材更新后复用旧文件。发送前查找启用且文件存在的岗位素材。地铁品类使用已有的通用工作图、工作视频和宿舍图。面试图仅用于绑定了该素材且只有一个面试点的岗位。导航以该面试点的地址生成高德地图搜索链接。多个面试点且提问没有指定其一时先要求选择。地图搜索结果需以随消息附上的详细地址核对。

模式二支持「推荐岗位」「选择岗位 编号」「查看面试安排」「报名」「确认报名」。岗位从设备已绑厂区或默认岗位所属城市中取，选岗按设备、账号和会话保存，换岗后模型会话按岗位区分。后台校验日期、星期、休息日、时段和面试点，资料变化后重新要求确认。有可核对的面试计划、同设备已关联的企微单聊和明确确认时，事务式写入 `agent_archive`。用同一会话重复确认返回已保存结果。查询候选人和面试登记返回 `interview_point`、`interview_address`，可按档案 ID 查看该会话。管理员预览只模拟确认，不新增真实面试记录。

Dify 会话与调用表为 `dify_reply_sessions`、`dify_reply_calls`（迁移 047）；调用表只记录状态、错误码及耗时。迁移 048 增加 `dify_recruitment_state` 和现有档案的面试点及会话关联字段。

**`/api/v1/agent/chat` 的请求**

候选人完整名单只读汇总 `agent_conversations`、历史 `candidate_events` 和 `agent_archive`，按精确设备/客户关联去重，不按昵称或手机合并。`status=all` 返回全部，另支持 `communicating/pending_information/invited/disqualified/checked_in`；普通对话默认沟通中，报名成功按明确记录判定。最新事件决定状态，旧事件可补齐已知资料；会话重启后不被旧事件恢复旧状态。档案姓名/电话/面试安排优先，缺失姓名、地区或招聘项目可从精确关联的会话补充；返回 `device_code/customer_id/has_conversation/province/city/district/remind_status`。手动登记保留原始录入资料和设备，返回实际保存的 session_key；没有真实会话时不按昵称或电话猜测关联。候选人页每 15 秒刷新可见页面，面试登记修改或标记到达后同步反映。

对话记录支持档案 session_key、`conversation:主键` 和 `event:主键` 的精确关联，不要求先有面试档案。GET 返回 `{conversation,items,has_more}`，`items` 按消息 ID 升序；`before_id` 向前翻页。提醒状态来自实际提醒任务状态或既有提醒计数，不把群聊转发成功当作已经提醒本人。

`dry:true` 返回岗位事实和适用问答 `knowledge:[{id,question,answer,scope}]` 及 prompt，不调用模型、不写业务状态。`preview:true` 仅管理员可用，禁止同时传 `session_key` 或 `device_code`；按招聘对答模式生成模拟回答，在任何会话/档案/群通知写入前返回。

素材上传 `POST /api/v1/media` 若提供 `position_id>0`，会校验岗位存在，不存在返回 422。网页上传开始时固定目标岗位，文件读取期间切换页面不会把文件误绑到其他岗位。

运行链路每轮读取启用且通过治理检查的通用问答（无品类限定）和本岗位专属问答。共享占位符按岗位事实渲染，缺字段的答案跳过；其他品类、城市及招工方限定的历史问答不自动泛用。知识库保存即对下一轮 Node Agent 调用生效，旧 Python 发布入口不参与此链路。流程等待闸门的推进方式不因本次问答接线改变。

| 字段 | 必填 | 说明 |
|---|---|---|
| `position_id` | 二选一 | 岗位 id |
| `device_code` | 二选一 | 也可以传设备号，服务端反查岗位 |
| `session_key` | 推荐 | 会话 id（客户端传企微会话 id）。传了走**服务端会话记忆**：全量上下文存 `agent_session` 表，成功一轮累积一轮，客户端不传历史；绑到别的岗位自动重置 |
| `text` | 是 | 客户这一句 |
| `history` | 否 | 仅无状态模式（没有 `session_key`）用：`[{role:"customer"\|"agent", text:"..."}]` |
| `dry` | 否 | `true` 只返回拼好的 messages，不调模型、不写会话 |
| `sent_summary` | 否 | 已真实发送的流程摘要数组，最多 50 项；显式传空数组也会停止注入完整旧开场，省略则保持旧客户端兼容 |
| `ordered_reply` | 否 | Windows 支持 Dify 有序发送时传 `true`。Dify 返回按发送顺序排列的 `reply.messages` 和对应的 `reply.delays_before_ms`。首项为 0，其余是上一条发送确认后到本条的最小等待毫秒数。缺省时兼容旧客户端。 |
| `turn_id` | 否 | 设备的本轮入站消息 ID，用于核对企微消息顺序。Dify 中连发文本在 `text` 中用换行分隔。相同设备、账号、会话和轮次短时重试时复用已生成的最新发送计划。 |

系统 Agent 单聊发出具体到场邀约后保存待确认时段，以该会话已同步的实际出站消息为确认依据。能核对 `turn_id` 时，发在邀约之前的入站消息不能确认该邀约。旧会话可从可核验的近期邀约恢复唯一时段。已发邀约只含一个明确日期，且时间范围与岗位的唯一配置一致时，按开始时间登记。实际发出的场次有歧义时继续问日期和时间，保留待确认状态。「好的」紧跟地点答复时重新询问能否到场，并可同一句请确定能来的候选人提供缺失的姓名或手机号。只有确认赴约并补齐资料后才进入登记通知。自动改备注和群通知仍使用各自配置。

系统 Agent 识别工作地点、面试集合点和已配置地点的口语问法。地址有对应经纬度时返回 `location_card:{name,address,lng,lat}`，Windows 确认文字回复送达后再发送企微原生位置卡。只有地址时可回复该地址。候选人只说「发个位置」时直接发卡。上一轮明确问上班地点且该地点有坐标时发工作地点卡，否则优先发按岗位配置顺序可用的面试集合点卡，其次发工作地点卡。没有可用坐标时直接回复已配置的地址。

同一批来信同时问地点和工价等事项时，保留其他问题的答复，并按地点问题选择已配置的定位卡。模型网关返回 HTTP 502、503 或 504 时，独立问路可使用岗位地点配置答复。有可用坐标时返回 `location_card`，并把计划写入执行记录。发送结果仍按 Windows 实际出站记录判断。

Windows 设备以 `ordered_reply:true`、`durable_appointment_delivery:true` 和有效的数字 `turn_id` 调用时，若当前私聊首次同时满足面试已确认、姓名和手机号齐全，且未启用预约改备注联动，Agent 直接返回已保存的面试通知模板。能按已预约集合点唯一确定岗位坐标时，同时返回 `location_card` 和 `appointment_confirmation:true`。Windows 分别确认通知正文和定位卡；正文有原会话送达回执，且期间只有简短确认或明确无关的岗位问答时，可续发定位卡。取消、改期或无法判断的新消息会将未发卡片保留待核对。同一入站编号在回执前重复请求会返回原计划，确认全部发出后返回跳过，不带卡片标记。明确愿意来面试时先收缺少的姓名和手机号；没有可核实的已邀约场次时，登记资料并保留待安排。

同一私聊已经收到姓名和手机号时沿用登记资料。模型提出重复收集或过早承诺已约，服务端以实际档案状态修正话术。账号已配置报名群时，面试确认后按稳定群会话 ID 创建群通知，群回执独立于私聊发送状态。

Dify 有序回复支持 `text`（`content`）、`image` 和 `video`（`name` 为系统素材引用）。同一轮只下发当前应发的内容，城市、意向、面试时间和报名确认由服务端按会话推进。`/api/v1/dify/preview` 显示有序回复，不产生真实发送、登记或面试提醒指令。正式登记成功后可按服务端配置加入面试当天提醒，Windows 从现有桥接队列领取已到时的任务。

`dry=true` 返回的 `messages` 是实际模型请求使用的完整 prompt，可用于核对事实是否进入模型上下文。事实区包含岗位基本字段，以及面试时间说明、面试地址、面试材料、基本招聘要求、入职注意事项、通用素材清单 `media_catalog` 和本岗位启用的面试图片/视频 `interview_address_image`、`interview_video`；事实标签同时显示字段 key。其他岗位专属素材及停用素材不注入。素材出现在 prompt 只证明模型可选用该素材，不代表客户端已经发送或客户已经收到。

**节点流程配置与状态（2026-11-19）**

- `GET /agent/opening` 响应和 `GET /agent-persona?position_id=` 响应新增 `opening_version`：SHA-256（64 位十六进制），由共享算法对 `position_id` 与启用开场的 `seq,kind,content,media_name,delay_ms` 规范化计算；不包括人设、数据库 ID 或更新时间。顺序、增删、文字、素材、间隔和岗位变化会改变版本，空清单也有稳定版本。正常旧开场响应与岗位管理员响应使用同一版本；设备未绑定、岗位停用或 Dify 模式的设备空清单按实际 `position_id + []` 计算版本，`mode=flow` 按其实际展开清单计算。
- 设备 `POST /agent/config-sync`：`{device_code,client_commit,flow:{position_id,version,status,synced_at,checked_at,state,error},opening:{position_id,version,synced_at,checked_at,state,error}}`，只允许设备令牌上报自身且设备必须启用。流程 version 为非负整数或 null，旧开场 version 为 64 位 SHA-256 或 null；初始未知的岗位、版本、状态和时间允许 null。状态为 `synced/stale/blocked/error`；错误只允许空串或短码 `auth/network/http/invalid_response/cache/read/write/unknown/timeout`，不接受异常正文。时间要求带时区 ISO 8601 并规范化为 UTC `Z`；`checked_at` 是最近检查、`synced_at` 是最近成功拉取，不能混用。40 位十六进制 `client_commit` 才保留，无效或缺失归为 null。
- 同步摘要仅白名单存入 `agent_devices.data_json.config_sync`，其余传入字段丢弃。服务端生成 `server_received_at`，POST 返回 `{ok:true,server_received_at}`。管理员 GET 必须指定单设备码。返回 `{available,device_code,reply_provider,bridge_state}`，有报告时另含 `client_commit,flow,opening,server_received_at`。回复来源为 agent 或 dify，企微桥接状态为 online、offline、scanning 或 null，不含 token、客户正文或会话快照。该摘要仅证明客户端配置拉取，不等于企微在线或消息已送达。

- `PUT /agent-flow`：传 `position_id, version, entry_key, status, nodes, edges, canvas`。`version` 不匹配返回 409；前端必须携带读取时版本，重新载入后再编辑。`status=disabled` 保存草稿，启用时校验文本数字是否存在于本岗位事实字段。数字集合校验只能挡住未知数字，不能替代工价含义与单位的人工审核。
- 共享开场以岗位的 `position_opening` 列表为运行时来源。画布保存消息分组、等待和后续分支。已关联的文字、图片、视频及间隔可从任一入口保存。改动会使已读的旧流程版本过期。停用流程时设备按岗位开场顺序读取，启用时设备得到填好的节点分组；旧版原生位置卡及画布企微收藏位置卡保留各自原有路径。
- 存量关联只处理内容和次序可核对的岗位。已启用的画布还须逐条匹配原生效间隔。独立草稿可在保存时确认采用岗位开场；此操作不改动草稿的回复、关键词和超时连线。
- 节点 `node_type` 仅为 `text/image/video/followup/branch/end`；等待使用独立布尔 `await_reply`。`parts` 为数组，每节点 1–6 条，文本每条最多 2000 字；`followup` 仅允许一条文本且 `max_times` 固定为 1。`branch/end` 不带消息。媒体必须来自本岗位或通用池。
- 边字段 `from_key,to_key,trigger,condition_value,priority`；`to_key=""` 表示结束。等待节点用 `any_reply/keyword` 进入后续节点；`timeout` 只指向一次性复聊；分支需要 `default` 兜底。孤儿节点、循环、非法出口均拒绝保存。
- 节点 `status=disabled` 时保留其节点与连接供后台编辑；Windows 客户端跳过该节点内容，只沿 `default` 或 `any_reply` 主兜底继续，不执行其关键词/超时条件。等待节点和分支节点按优先级从高到低执行不区分大小写的关键词包含匹配；分支未命中时沿 `default` 出口继续。启用的复聊节点仍必须由启用的等待节点通过唯一 `timeout` 边进入。在途会话使用已存流程快照，不因新版本保存而重写。
- `/agent/flow`、`/agent/state` 的逐会话状态只接受对应 `device_code` 的设备令牌。流程停用时下发空节点阻止新会话，已开始会话保留本地快照。
- 管理员可只读调用 `GET /agent/state?device_code=:code&summary=1`，必须指定单个设备码。响应 `{device_code,items:[{position_id,flow_version,node_key,phase,count,updated_at}]}` 按岗位、流程版本、节点和阶段汇总，`updated_at` 为组内最新上报时间，统一返回带 `Z` 的 UTC ISO 8601 格式；不返回会话 ID、会话名、错误详情、正文或快照。该镜像汇总不能证明企微消息已经送达。管理员不能通过此接口读取逐会话明细，设备令牌不能使用管理员汇总模式。
- `POST /agent/state`：`{device_code,items:[{session_key,position_id,flow_version,node_key,step_index,phase,revision,await_since,followup_sent_at,followup_round,snapshot,conv_name,wait_minutes,last_inbound_at,recontact_inbound_id,last_error}]}`，每批最多 200 条。两个等待/复聊时间字段使用 ISO 时间或 null，`last_inbound_at` 为 Unix 秒。游标按 `(device_code,session_key)` 隔离，仅接受更大的 `revision`；返回 `stale` 标识被拒绝的旧镜像。复聊客户端用 `recontact_inbound_id` 携带对应入站消息标识，供服务器核对超时复聊。支持复聊的客户端请求 `GET /agent/flow?recontact=1` 时，本轮下发的对应等待节点交给服务端调度。
- `recontact_inbound_id` 是可选的 1–24 位 ASCII 数字字符串，缺失或格式不符时存为空串，不拒绝核心状态批次；不把数字类型转换为字符串，也不截断或提取非法标识中的数字。空标识不能用于恢复复聊锚点。核心状态字段仍严格校验，非法字段仍使整批返回 422。
- `phase` 只接受 `idle/running/awaiting/followup_due/followup_sent/replied/expired/held`。发件箱投递结果在客户端 SQLite 中记录，不用 `phase` 代替。服务端 `agent_flow_outbox` 是预留表，本轮没有投递明细上报接口。

**返回**

```json
{
  "ok": true,
  "reply": {
    "messages": [{ "type": "text", "content": "22 一小时，包吃包住" }],
    "capture": { "name": "张三", "phone": "13800138000", "city": "", "day": "" },
    "handoff": false,
    "done": false
  },
  "scripts": ["S1 外宿人员嫌弃面试地址远", "S2 工资待遇不清晰/嫌低", "..."],
  "trace_id": "agent-trace-…",
  "evidence": {
    "engine": "agent",
    "flow": { "status": "enabled", "version": 3, "stage": "等待客户端上报实际节点" },
    "facts": { "wage_text": "22元/小时" },
    "fact_sources": { "wage_text": { "kind": "position", "label": "岗位资料" } }
  },
  "raw": "模型原文",
  "model": "deepseek-chat",
  "usage": { "prompt_tokens": 620, "completion_tokens": 48, "total_tokens": 668 },
  "latency_ms": 1180,
  "messages": [{ "role": "system", "content": "……" }]
}
```

**编排（2026-11-17 信任模式 + 服务端记忆）**：system = 人设（话术段落剥离）+
岗位事实 + 话术库（人设里 `[S1 标题]` 格式的段落）+ 输出规范。话术命中与
引用方式由模型自行判断，**没有代码级护栏**（原 guardScript 替换、
guardMoney 金额拦截已拆除，相信模型按 prompt 约束回答）。

**开场序列每轮由服务端注入**：position_opening 里启用的条目装成 assistant
历史放在最前面，模型知道「开场那串已经发过了」，能接住「你发的第二条说的
工资是多少」这类指代。运营改开场配置，下一轮对话即生效。

**会话记忆在服务端**（迁移 039 `agent_session` 表）：客户端只报
`session_key + 这句话`；成功一轮后客户这句与模型回复才写入上下文，失败不写
（客户端重试不会造成上下文重复）。不传 `session_key` 时退回无状态
`history` 参数（/dev 调试台兼容）。

多轮对话按 DeepSeek 无状态 API 的约定：服务端拼好完整 messages 调 API；
assistant 历史装回 JSON 信封（等价于「append 上一轮原始输出」），保证输出
格式不漂移。

失败时统一是 `{"ok": false, "error": "原因", "code": "no_api_key"}`，
HTTP 仍是 200——调用方按 `ok` 判断，不要按状态码。模型输出不是 JSON 时
`code=bad_json`，返回里带 `latency_ms` 与 `usage` 便于诊断。

---

## 四、素材

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/v1/media` | admin | 素材库列表。条目的 `supports_faq` 标明该格式能否绑定到岗位问答 |
| POST | `/api/v1/media` | admin | 上传，body `{name,kind,data_base64}`，单文件 ≤ 20MB |
| DELETE | `/api/v1/media/:id` | admin | 删记录（文件按 sha 复用，不删文件） |
| GET | `/api/v1/agent/media/:name` | admin JWT、设备令牌或服务令牌 | 默认返回原文件与校验和。仅管理员可传 `?preview=compatible` 生成 H.264/AAC MP4，或传 `?preview=thumbnail` 生成缩略图（视频取首帧、图片等比缩小且**只缩不放**，均返回 JPEG）。可用 `version` 指定预期的原文件 SHA-256，不匹配时返回 404。封面生成繁忙时返回 503 与 `Retry-After`。 |

---

## 四之一、企微原生位置卡

位置卡不是文件，而是一块剪贴板字节（`WeWork Message` 格式）。收藏同步保留企微账号、收藏标识和快照完整性；只有客户端上报的真实位置卡字节才允许绑定发送。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/v1/agent/location-card` | 设备令牌或服务令牌 | 上报剪贴板里的位置卡字节，body `{data_base64,account_id?,favorite_id?}`，≤ 8KB；按 sha256 幂等去重 |
| POST | `/api/v1/agent/location-favorites/sync` | 设备令牌 | 上报当前企微账号收藏快照 `{account_id,snapshot_id,complete,items[]}`；账号必须与设备心跳账号一致，只有完整快照才清理已消失项 |
| GET | `/api/v1/location-cards` | admin | 已采集位置卡及收藏快照元数据；可传 `account_id` 过滤（只回展示信息，不回字节） |
| DELETE | `/api/v1/location-cards/:sha` | admin | 删除采错的卡（绑定的面试点变回未采集，不会崩） |

设备配置 `GET /api/v1/bridge/devices/:code/config` 增加 `location_cards` 字段：
岗位面试点绑定了卡才下发，客户端据此判断要不要在开场/问答里补发位置卡。

---

## 五、知识库配置（后台页面用）

这些是存量接口，`public/theme/kb-console.js` 在用。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET / POST | `/api/v1/verticals`，`/api/v1/verticals/:id` | 品类 |
| GET / POST | `/api/v1/locations`，`/api/v1/locations/:id` | 区域树 |
| GET / POST | `/api/v1/employers`，`/api/v1/employers/:id` | 招工方 |
| GET / POST | `/api/v1/kb-faqs`，`/api/v1/kb-faqs/:id` | 场景问答 |
| GET | `/api/v1/kb-faqs/audit` | 问答治理检查 |

岗位级问答可在 `media` 内保存素材引用 `asset:<id>:<sha256>`。每条最多一张 JPG/PNG 图、一个 MP4 视频，素材须启用且属于该岗位或通用池。历史标记继续读写。素材删除、停用、替换或改绑后，问答检查报告异常，答疑仍可读取该条文字。Windows 在 `POST /api/v1/agent/chat` 传 `faq_media: true` 和 `ordered_reply: true` 声明可识别问答素材计划。采用带素材的问答时，`reply.faq` 标明来源，`reply.messages` 与 `reply.delays_before_ms` 描述文字、图片、视频的计划顺序。接待测试按该顺序显示内容预览。支持素材发送的 Windows 版本会先在单聊回读文字，再校验会话和素材文件，按计划逐条发送并回读。部分发送或回读存疑时停下并上报，整轮不会自动重发。
| GET | `/api/v1/kb-templates`，`/api/v1/kb-templates/:code` | 模板包 |
| POST | `/api/v1/kb-templates/:code/import` | 导入模板包 |
| POST | `/api/v1/kb-publish/preview` | 发布预览 |
| POST | `/api/v1/kb-publish/apply` | 发布 |
| GET | `/api/v1/kb-publish/history` | 发布历史 |
| GET | `/api/v1/agent/devices` | 设备绑定列表 |

`PUT /api/v1/kb-faqs/:id` 写库前校验作用域与归属自洽：`scope_level='global'` 可带 `vertical_id`（按分类共享），`scope_level='position'` 必须带有效 `scope_position_id`，分类编号不存在或组合非法一律 422 并返回中文原因，不落库。`template_item_id` 只在题目、答案或分类与来源模板项不一致时清空并写 `admin_audit_logs`（`action='kb_faq.template_unlink'`），只改关键词、排序、启停时保留；显式传 `keep_template_link=true` 仍强制保留。

`POST /api/v1/unknown-questions/:id/convert` 接收 `answer`、`title`、可选 `vertical_id` 与 `scope_position_id`，校验分类/岗位存在后把这两个编号透传给回复服务的 `POST /api/v1/kb/entries`（请求体字段同名）。未传分类照旧透传，由回复服务自行判定；分类编号非法返回 422「分类不存在，请重新选择分类」。

---

## 六、复聊板块

接口前缀为 `/api/v1/recontact`，管理员及招聘者通过用户令牌访问有权限的岗位和企微会话。

- `GET /api/v1/recontact/interview-reminders/:position_id` 返回 `item`，包含 `enabled`、`send_minute`、`template`。默认面试前一天北京时间18点，开关默认关闭。
- `PUT /api/v1/recontact/interview-reminders/:position_id` 由管理员保存上述三个字段。提醒时间范围为09点至20点59分，话术最多500字，支持与私聊面试通知相同的变量。已确认且姓名、手机号齐全的当前账号私聊进入原复聊队列，`jobs` 返回 `stage=interview_reminder`。预约变化、人工接管、到面、账号或岗位变化及暂停会撤销未发任务。发送前再次核对预约，提醒最晚于面试前一天21点过期，实际成功依据客户端真实私聊回执。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/options` | 返回岗位、设备、可用素材及该岗位的工作地点、面试点。`can_edit_rules` 标记是否有权编辑自动规则。设备带 `position_ids`、`recontact_enabled`、`recontact_account_ready`。缺少坐标的工作地址标记为 `mappable=false`。 |
| PUT | `/devices/:code` | 提交 `{enabled}`，为有权限的当前企微账号开启或暂停复聊。开启需要设备在线、心跳在 60 秒内且已同步该账号的私聊。离线时也可暂停。切换登录账号会撤销授权，须重新开启。 |
| GET | `/rules?position_id=` | 返回该岗位已保存的自动复聊规则。 |
| PUT | `/rules/:position_id/:stage` | 管理员保存阶段规则，返回 `{item}`。阶段为 `work_location` 或 `interview_invite`。提交 `enabled`、`wait_minutes`、`start_minute`、`end_minute` 和 `parts`。可选 `second_round:{wait_minutes,parts}`，省略保留原设置，传 `null` 关闭第二轮。等待时间为整数分钟。`work_location` 文字可含 `{最近面试时间}`，按派发时间选择最近可预约的岗位场次，无场次时替换为「近期」。发送授权复核同一句话的场次，变更时停止原指令。 |
| GET | `/templates?position_id=` | 返回人工选择复聊的模板。省略岗位时，返回所有有权限的岗位模板。 |
| POST | `/templates` | 提交 `position_id`、`name`、`parts` 创建模板，返回 `{item}`。 |
| PUT | `/templates/:id` | 按原岗位更新模板，返回 `{item}`。 |
| GET | `/candidates?position_id=&device_code=&days=&intent=` | 筛选人工复聊会话。`days` 默认 3。意愿筛选值为 `low`、`do_not_contact`、`unclassified`，可省略。返回 `intent`、`intent_evidence` 和不可选原因 `reason`。 |
| POST | `/batches/preview` | 提交 `conversation_ids`、`days` 和 `template_ids`（按岗位编号映射模板编号）或单个 `template_id`。返回逐人消息组、不可选原因及确认令牌。 |
| POST | `/batches` | 提交预览返回的 `token`。创建前重新核对岗位、会话、最近消息与素材。返回 `{created,skipped:[{id,reason}]}`。同一用户重复确认取回已保存的结果。 |
| GET | `/jobs?position_id=&device_code=&status=&q=` | 返回复聊任务及逐条发送状态。`q` 匹配候选人昵称或完整客户编号。`next_round` 为当前待处理轮次。`overdue_since` 为到期未发的轮次原定时间，尚未到期或任务已结束时为 null。 |

对话详情请求 `GET /api/v1/agent/messages` 时可传 `include_recontact=1`。有岗位规则时，响应附带最近一轮的 `recontact: {status,reason,due_at,round}`，供坐席查看排期或未排期原因。未记录到触发证据时，页面如实显示证据缺失。已确认发送的轮次随同次邀约保留。旧发送任务等待回执期间保留新排期依据，包括最后一次发送已被领取但结果未定的情况。核对完成后按剩余轮次继续。新排期依据超过 24 小时的恢复窗口后，详情显示 `status=expired`。
| POST | `/jobs/:id/review` | 提交 `resolution` 为 `sent`、`not_sent` 或 `cancel`，处理待核对任务。确认未发并重新排队时沿用原轮有效期和累计次数。仍无客户端执行回执、有效期已过、已达次数上限或任务条件已变化时返回 409，`detail` 提供原因。 |
| PATCH | `/jobs/:id` | 有该岗位和设备权限的管理员/招聘者提交 `{action,revision,steps?}`；`action=edit/pause/resume`。只处理待发送/运营暂停任务。`edit` 的 `steps` 为全部尚未发送的文字轮次，每项 `{seq,due_at,text}`，时间为毫秒时间戳，须在未来7天、该任务允许时段内严格递增。发送中/未知/版本变化返回409，非法内容返回422。变更保留操作人及前后快照。 |

`parts` 是有序数组，每项含 `kind`、`value`、`delay_ms`。类型为 `text`、`image`、`video`、`location`，值分别为文案、素材名称或保存地点的键。`delay_ms` 是与上一条发送确认之间的间隔。发送时段用北京时间的当日分钟数，允许设置在 09:00–21:00 内。确认令牌供创建者在 15 分钟内使用，一次最多预览 100 个会话。

Windows 使用设备令牌。已有 `POST /api/v1/bridge/devices/:code/claim` 带 `?recontact=1` 时表示客户端可领取复聊指令。复聊指令使用 `kind=recontact`，包含 `recontact_kind`、`recontact_account_id` 及本条的正文、地点链接或素材引用。`POST /api/v1/bridge/devices/:code/recontact-check` 接受 `command_id`、`lease_token`，返回 `{ok,reason?}`，供客户端在每条执行前确认任务仍有效。客户端沿用 `/receipts` 上报实际结果。

**待决定面试定时复聊（默认关闭）**

2026-12-04隔离复核：可选复聊判定/排程异常会回滚其附加写入并记日志，不将正常Agent/Dify答复、原答复已发送回执或已落库入站确认判为失败。领取时附加调度异常只禁止复聊，不阻挡原人工指令。异常计划不会阻挡AI暂停或人工接管。静默时段只顺延任务唤醒时间，不刷新轮次的过期基准。客户端主回复有积压时暂缓复聊回执，补传遇第一条复聊网络失败即停止该轮，台账保留待核对；单次同步HTTP仍沿用现有超时。接口格式不变。

沿用 `PUT /api/v1/recontact/rules/:position_id/interview_invite`，新增可选 `schedule`。省略时保留原配置；`null` 使用旧消息序列；对象使用定时固定文字，并清空旧 `parts/second_round`。对象格式：

```json
{"rounds":[{"enabled":true,"mode":"after","wait_minutes":360,"text":"你好，还考虑来面试吗？"},{"enabled":true,"mode":"after","wait_minutes":720,"text":"面试时间考虑得怎么样了？"},{"enabled":true,"mode":"next_day","wait_minutes":1440,"text":"你好，还需要帮你安排面试吗？"}],"min_gap_minutes":60,"expiry_minutes":1440}
```

`rounds` 为 1–3 轮，至少启用一轮；启用轮次按等待分钟严格递增。`after` 为邀约实际确认发出后等待 1–10080 分钟，`next_day` 统一为北京时间次日同一时间（1440 分钟）。每轮仅固定文字，非空、最多2000字，不允许内嵌素材指令。最小间隔及到期过期时长均为60–10080分钟。发送时段沿用09:00–21:00限制；各轮相对同一计时起点，超出时段顺延。旧一/两轮序列继续沿用原计时方式。

只对规则、账号启用后的新邀约计时；客户新来信立即停止旧计划，原主回复成功后仍未决定才重新计时，同次邀约保留累计尝试上限（初始启用轮数）。明确接受、拒绝、不再联系、已报名、人工接管、AI暂停、账号/岗位/模式变化均停止。规则编辑不改已有计划快照，停用立即取消，恢复不复活旧任务。离线积压只保留最新到期轮，超过过期时长不补发；失败/未知等待人工核对，不自动重发。

2026-12-06队列互斥补充：客户端领取复聊前检查已有主回复积压；领取后的执行、正文粘贴及最终回车授权时按本机数据库变化重新扫描，发现其他客户可执行来信则让路。沿用同一线程和原发送动作，不打断已下发的回车。只有确证未发送的让路，使用failed回执且error精确为`recontact-deferred:normal_reply`或`recontact-deferred:source_unavailable`，message_id为空、simulated=false。服务端幂等保留原步骤时间/内容，30秒后重新调度并返还这次次数预占；原始命令保留审计。普通失败、发送后回读不明、媒体动作结果不明均不得使用此协议。旧客户端行为不变。

`/jobs`新增`revision`、`editable`及步骤`seq`；新增任务状态`paused`。暂停仍占用该客户的唯一跟进位置，不产生另一个任务；新来信、规则停用、换号、人工接管仍会使暂停任务失效。修改默认规则仅影响新任务；页面可通过PATCH单独调整现有定时文字任务，不会改已发送轮次。这里只调整已有任务，不绕过账号/规则关闭或发送前核验。

复聊文字或位置指令在发送动作前因原私聊核验失败而被拦截，客户端确认未发出时，可回报 `status=failed`、空消息编号、`simulated=false` 和 `error=recontact-deferred:recipient_unverified`。服务端保留回执，开场复聊按 2、5、15 分钟间隔最多复核三次，其他步骤最多延后 120 秒再复核一次。仍受发送时段、原截止时间、账号、接管、最新来信和原会话核验限制。次数跨重启保留。已发送、结果未知和普通失败不触发该重试。客户明确提出当前场次太久、等不了、时间不合适等异议时，停止本次面试邀约的定时跟进。

开场复聊的 claim 指令另带 `recontact_opening_at`（定位卡原出站时间，毫秒）和 `recontact_attempt`（已复核次数，从 0 开始）。新版客户端核对原来信、正文、定位卡和最新会话记录，原出站时间缺失或不符时停止发送。重复上报同一开场回执可修复缺失的任务，已有任务包括取消、失败、结果未知的记录均保留。

客户端同时声明 `claim?recontact=1&interview_followup=1` 才能领取新定时计划，旧客户端仍只领取旧规则。主回复有积压时附加 `&defer_recontact=1`，仅跳过复聊，人工消息和二维码等指令照旧。`/options` 设备新增 `interview_followup_ready`，表示当前账号在线且最近60秒报告支持该功能。最终 `recontact-check` 还会核对新来信、AI暂停及最新主回复积压。复聊回执记录独立 purpose；回执网络失败仅保留该计划待核对，不阻塞原自动回复/其他指令。`/jobs` 的步骤 `round` 显示1–3轮，包含逐轮话术、预计时间、确认时间及取消原因。

同设备先领取当前符合条件的其他指令，复聊与其他桥接指令的有效租约互斥。客户端下发发送动作前再次确认任务，发现待发私聊文字时复聊让路。客户端无回执时，桥接队列等待租约到期后恢复，复聊保留待核对状态。候选人来信以原发送时间排序，同一时间优先使用企微消息序号，缺少序号的历史记录沿用入库顺序。等待本会话普通回复的任务延后检查，保留原发送计划和有效期。

自动复聊沿用岗位的工作地点、面试邀约两类触发规则，以发送回执为计时依据。低意愿、暂拒及老客户可人工选择复聊。明确要求不再联系、已登记、已转人工或已结束的会话仍受相应阻拦，预览、建任务和发送前分别复核。同一会话已有画布跟进任务时沿用原有防重检查。

启用第二轮时，第一轮还需核对当前私聊的已发记录中有匹配岗位的招聘信息和地址，以触发回执和两项已发证据的最晚时间起算。第二轮从第一轮最后一条确认已发开始等待。两轮均受北京时间发送时段限制，期间收到新来信即停止剩余步骤。关闭第二轮只保留第一轮。发送记录的步骤增加 `round` 字段。旧一轮及两轮自动计划的每个步骤在原定发送时间过后 24 小时过期，人工批次和已确认面试提醒各按原有规则处理。

## 企微老客户名单

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/v1/agent/devices/:code/old-customers` | 有该设备权限的管理员或招聘者 | 接受 `page` 和昵称 `q`。返回等待首次名单 `state:waiting` 或服务端已保存 `state:saved`。后者包含当前 `account_id`、首次保存时间 `synced_at`、总数和分页名单。 |
| PUT | `/api/v1/agent/devices/:code/old-customers` | 同上 | 提交 `{account_id,ids,allowed}`，一次至多 50 个本账号列表 ID。账号变化或任一条目不属于当前账号时整批拒绝。 |
| POST | `/api/v1/bridge/devices/:code/old-customers` | 对应设备令牌及在线企微账号 | 接受 `{account_id,complete:true,contacts:[{conversation_id,nickname}]}`。只收当前账号的完整外部私聊名单，可明确上传空名单。首次写入后，后续上报不覆盖名单和人工选择；唯一例外是换号时服务端自动建的那份基线（只含换号那一刻已有会话），允许被这份完整名单补齐一次。 |
| GET | `/api/v1/agent/devices/:code/account-switch` | 有该设备权限的管理员或招聘者（租户须匹配，否则 403） | 设备换登录账号的只读记录，返回 `{account_id,switched_at,baselined,in_baseline_window}`。`switched_at` 为毫秒时间戳，`baselined` 为该账号当前已登记的老客户条数，`in_baseline_window` 表示是否仍在换号后 30 分钟基线窗口内。无记录时返回 `account_id:""`、其余 0/false。 |

名单按租户与企微账号保存，默认暂停名单内客户的 Agent、Dify 服务端自动回复。未上报名单的账号及首次名单之外的联系人沿用现行回复逻辑。老客户的来信正常保存，网页可人工回复。当前只实现网页与服务端，Windows 上报、开场拦截及实际执行回执留待客户端接入后验证。

设备心跳里的 `account_id` 与上次记录不同即视为换号（迁移 081 `device_account_state`）：该设备 `queued`/`claimed` 的 `bridge_commands` 全部置 `failed`（`error='账号已切换，指令作废'`），清空 `device_pending_snapshot` 与 `agent_catchup_dismissed`，把换号那一刻已有的会话全部标成新账号名下的老客户（`allowed=0`），并开 30 分钟基线窗口——窗口内新入库、但消息时间早于切换时刻的会话同样补标老客户。`account_id` 为空串不触发；该逻辑失败只记日志，不影响心跳返回。

---

## 设备队列可见

接口前缀为 `/api/v1/agent/devices/:code`，管理员或招聘者通过用户令牌访问有权限的设备。跨租户、设备不存在（含设备已删但 `bridge_commands` 仍有孤儿指令）一律返回 403。字段定义见 `过程文件/方案-20261202/契约-设备队列.md`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/queue` | 队列明细。接受 `status`（`queued`/`claimed`/`failed`/`unknown`）、`kind`、`page`、`page_size`（1–100，默认 50）、`since`（毫秒时间戳，按 `created_at` **入队时间**过滤，不是失败时间；「今天失败」页签即用本地零点）。返回 `total`、四类状态计数 `counts` 和分页 `items`。`items`/`total` 固定只含 `queued`/`claimed`/`failed`/`unknown`，`succeeded` 不会返回；`counts` 为全量统计，不受 `status/kind/since` 影响，故与 `total` 不要求相加。排序按 `claimed > queued > unknown > failed`，同状态按 `created_at` 倒序。`content_preview` 只给前 60 字，超出补 `…`；`created_at`、`lease_until` 为毫秒时间戳；`error` 为空串表示客户端未回传原因。 |
| POST | `/queue/:id/retry` | 重试一条失败指令，返回 `{ok,id}`。仅 `status=failed` 允许，其他状态（含 `unknown`）返回 409；预约类指令需先通过 `appointmentCommandValid()`，不通过同样 409 且不改状态。**若该指令的 `error` 含「未回读到」「请核对」「已贴」「结果未知」等疑似已发出的文案，返回 409「该指令可能已经发出，请先到会话里核对实际落点，不要重试」，状态保持 `failed`**——客户端把「已发但没回读到唯一新消息」也报成 `failed`，直接重试会造成客户收到重复消息。重试后重置租约与失败原因，保留原 `created_at` 以维持顺序。手动素材还需确认仍是原账号、原私聊、原素材，并核验已有前置文字的真实回执；通过才从这次重试开始计算新的 10 分钟领取时限。 |
| GET | `/pending` | 客户端最近一次心跳上报的待发快照，返回 `{items:[{conv_id,nickname,preview,queued_at,error}],captured_at}`，最多 20 条，按入队时间倒序。客户端未上报过时 `items` 为空、`captured_at` 为 0。 |
| GET | `/reply-queue` | 完整客户端队列协议。返回 `supported/stale/account_id/epoch/captured_at/received_at/total/executable/truncated/items/controls`。items 按客户端实际优先级排序，最多500个会话，包含目标 message_id、version、最新来信、合并数量、当前状态、已生成回复摘要、原因和 customer_id。`can_review_opening` 仅由新版客户端对整轮尚未送达的开场失败上报；未上报时不得恢复。controls 保留 `operator_id/review_note` 核对审计。空快照仍有采集时间；接收超过60秒或主循环观察超过90秒标记过期。旧客户端显示未接通，不伪装成空队列。 |
| POST | `/reply-queue/control` | 操作正文 `{account_id,epoch,conv_id,version,action}`，action 为 top/pause/skip/resume/review_opening。只操作匹配版本的未发送轮次；resume 仅限运营暂停。review_opening 仅限客户端明确支持的 held 开场失败，必须增加 `verified_unsent:true,review_note`（4至500字），操作者取认证用户而非正文。记录审计后由客户端原子校验、重新读取企微出入站、检查未完成流程及当前接待规则，再走原开场及答疑；未知、部分送达、已发开场、不可读历史不重放。返回 `{ok,id,status:"pending"}` 仅表示提交，客户端应用回执后才显示 applied（恢复入队不代表发送成功）。过期、重复待确认、账号/版本不符、发送中、未知或安全拦截返回409。权限与设备队列相同。 |

设备通过 `POST /api/v1/bridge/devices/:code/reply-queue/sync` 独立同步，使用设备 Bearer token；云电脑设备仍需可信HTTPS。正文为 `{account_id,epoch,sequence,observed_at,total,executable,items,receipts}`；observed_at 为客户端主循环实际观察的毫秒时间，queued_at 为秒。响应返回待执行 controls，不产生发送动作；review_opening 控制额外携带服务端认证的 operator_id、review_note、布尔 verified_unsent。sequence 必须递增，旧运行代次不可覆盖新快照；账号切换清理快照并作废旧操作。客户端回执支持 applied/expired/rejected，按ID幂等；操作超过120秒失效。实际发送与控制在本地事务中竞争，发送已开始时拒绝控制，不能远程撤回已经发送的内容。

设备列表在有匹配当前企微账号的完整快照时返回 `client_queue_depth/client_queue_stale`，与服务端 `queue_depth` 分开统计；对话管理的队列入口展示两者合计，过期加星号并提示核对。账号暂停期间仍允许打开队列查看和整理，不恢复账号发送权限。

待发快照由 `POST /api/v1/bridge/devices/:code/heartbeat` 的可选 `pending_items` 字段整表替换；不带该字段时保留上一次快照。字段非法或超过 20 条只截断跳过，不影响心跳结果。

设备上报与原绑定不同的 account_id 会收到 409，保留原账号、群和队列。新客户端可用 offline、空 account_id、runtime.reason=identity_conflict 和可选的 runtime.observed_account_tail（四位数字）报告登录冲突。只用完整账号核验，尾号仅供显示。冲突或选人窗口阻塞期间暂停领取业务指令。身份冲突时网页重试指令返回 409。切回原号并核对可用状态后恢复，保留账号暂停设置。

---

## 变更记录

| 日期 | 改动 |
|---|---|
| 2026-12-02 | 新增设备队列可见接口：`GET /agent/devices/:code/queue`、`POST /agent/devices/:code/queue/:id/retry`、`GET /agent/devices/:code/pending`；心跳新增可选 `pending_items` 快照（迁移 079）；队列补 `since` 参数、默认排除 `succeeded`，重试补「疑似已发出」409 规则，设备列表补算 `queue_depth` |
| 2026-11-17 | Dify 全链路下线：删除 src/modules/dify、message-automation、activation、wecom-kf 路由模块与 webhooks/dify；入站消息改为只落库 + SSE 直发（inbound-store.ts）；设备接口不再返回/落库 dify 字段（迁移 041 清理 data_json）；后台设备页注入扫码登录面板（theme/device-qr.js）、绑定工厂 UI 重修 |
| 2026-11-17 | 接口精简：260 → 169 条。整体摘除 activation（含 dify 回调）/ knowledge 兼容 / unknown-questions / followup / wecom-kf / admin-overview 六组死模块；块级摘除旧岗位话术、流程节点图、老友池、候选人、评估、规则、邀约群、提醒、报表等旧链路路由；泛型注册表摘掉 knowledge/unknown-questions/rules/evaluations/activation 五行。保留 upload 与 manual-reply（编译页面在用）。/dev 目录 169 条全说明 |
| 2026-11-17 | chat 加进设备令牌直通清单（客户端对话链路 403 断点修复，路由内校验管理员或设备令牌）；/dev 目录全量覆盖 260 条路由（route-notes.ts 一句话说明 + 在用状态标记），未归类归零 |
| 2026-11-17 | chat 加 session_key 服务端会话记忆（迁移 039 agent_session）；开场序列每轮由服务端注入为 assistant 历史；客户端 brain 只传 session_key+这句话，删除本地历史构建 |
| 2026-11-17 | chat 拆除代码级护栏（guardScript 替换 / guardMoney 金额拦截 / script_used 声明），话术约束走 prompt 信任模型；assistant 历史装回 JSON 信封防格式漂移 |
| 2026-11-17 | chat 接口：assistant 历史由编排层装回 JSON 信封（防多轮格式漂移，实测修掉 5/16 轮解析失败）；金额护栏放行话术原文里的数字；解析失败返回 code=bad_json 且带 latency_ms/usage |
| 2026-11-17 | 删除旧「岗位话术 5 时点」接口（GET/POST/DELETE /api/v1/position-scripts）；8090 摘除 kb / kb_publish / lead / lead_board / flow / webhook 六组废弃路由；客户端 brain 切到 4222 的 agent/opening + agent/chat |
| 2026-11-29 | 迁移 071：开场「已发」按企微账号归档（`agent_conversations.account_id`）；历史会话统一回填为「最后一次新增时间」，升级前的老客户一律视为发过，不再补发开场 |
| 2026-11-29 | 新增 `GET /agent/opening/state`：开场「每个用户一次」的权威标记改由服务端持有（`agent_conversations.opening_sent_at`，`opening/log` 收到 `status=sent` 时写入）；客户端 `_opening_needed` 先问服务端再发，响应不可达时退回本地判据 |
| 2026-11-17 | Agent 会话重构为受控编排（agent-orchestrator.ts）：话术库注入 + script_used 声明 + 原文比对护栏；agent/opening 与 opening/log 改为设备令牌或服务令牌鉴权 |
| 2026-11-16 | 新建：人设 / 开场 CRUD、Agent 会话四个接口、素材接口 |
