# 网页对话发送素材实施计划

**目标**　在现有对话发送区选择岗位位置卡或素材库图片。服务端向该会话所在 Windows 账号发出指令，网页按各条消息的实际回执更新。

- [ ] 在 `tests/bridge-outbound.test.ts` 覆盖网页提交、旧客户端隔离、文字先投递、位置卡回执以及重复请求。用 `src/modules/agent/agent.routes.ts` 校验权限和素材来源，在 `src/modules/messaging/device-bridge.ts` 扩展派单与回执。
- [ ] 在 `backend/tests/test_bridge_commands.py` 覆盖指令执行和收件人核对。在 `agent/autopilot.py` 复用已有打开会话、发送素材、发送位置卡及回读函数。
- [ ] 在 `frontend-vue/src/views/ConversationView.vue` 接上选择控件和现有发送按钮，在消息列表显示入队和结果。更新接口清单并运行后端、前端与 Windows 测试。
- [ ] 对照现有地图供应商的实际搜索结果与保存值。接入配置了正式 Web 服务密钥的国内地图搜索，保留地图选点坐标契约。生产验收使用「小度」会话和「内环东路」位置卡，核对目标出站 ID。
