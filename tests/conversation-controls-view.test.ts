import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const view = readFileSync(new URL("../frontend-vue/src/views/ConversationView.vue", import.meta.url), "utf8");

describe("conversation management controls", () => {
  it("offers an explicit account-wide AI pause beside device status and the queue", () => {
    const deviceList = view.slice(view.indexOf('<aside class="left-panel">'), view.indexOf("</aside>"));
    expect(deviceList).toContain("账号已暂停");
    expect(deviceList).toContain('@click.stop="openCatchup(device)"');
    // 2026-12-06 用户确认：会话页设备行增加一键暂停/恢复本账号自动回复。
    // 暂停会停掉整个账号，必须经二次确认，不能一点就停。
    expect(deviceList).toContain('@click.stop="toggleAccountAi(device)"');
    expect(view).toContain("await ElMessageBox.confirm(");
    expect(view).toContain("setAiControl(code, paused)");
  });

  it("keeps customer takeover available and renders a paused account as read-only status", () => {
    expect(view).toContain('@click="setTakeover(!takeover)"');
    expect(view).toContain('@click.stop="toggleReplyOwner(conversation)"');
    expect(view).toMatch(/<span\s+v-if="replyOwnerOf\(conversation\) === 'account_paused'"/);
    expect(view).toContain("activeAccountPaused ? '账号已暂停自动回复'");
  });
});
