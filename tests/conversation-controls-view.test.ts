import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const view = readFileSync(new URL("../frontend-vue/src/views/ConversationView.vue", import.meta.url), "utf8");

describe("conversation management controls", () => {
  it("shows device status and the queue without offering a device-wide AI toggle", () => {
    const deviceList = view.slice(view.indexOf('<aside class="left-panel">'), view.indexOf("</aside>"));
    expect(deviceList).toContain("账号已暂停");
    expect(deviceList).toContain('@click.stop="openCatchup(device)"');
    expect(deviceList).not.toContain("toggleAiPause");
    expect(view).not.toMatch(/setAiControl|scrollToDeviceControl|去恢复/);
  });

  it("keeps customer takeover available and renders a paused account as read-only status", () => {
    expect(view).toContain('@click="setTakeover(!takeover)"');
    expect(view).toContain('@click.stop="toggleReplyOwner(conversation)"');
    expect(view).toMatch(/<span\s+v-if="replyOwnerOf\(conversation\) === 'account_paused'"/);
    expect(view).toContain("activeAccountPaused ? '账号已暂停自动回复'");
  });
});
