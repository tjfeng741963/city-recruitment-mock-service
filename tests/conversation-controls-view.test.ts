import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const view = readFileSync(new URL("../frontend-vue/src/views/ConversationView.vue", import.meta.url), "utf8");

describe("conversation management controls", () => {
  it("reserves the device list for full-row account selection", () => {
    const deviceList = view.slice(view.indexOf('<aside class="left-panel">'), view.indexOf("</aside>"));
    expect(deviceList).toMatch(/<button\s+v-for="device in devices"[\s\S]*?@click="selectDevice\(device\)"/);
    expect(deviceList).toContain(':aria-pressed="activeDevice?.id === device.id"');
    expect(deviceList).toContain('v-loading="devicesLoading && !devices.length"');
    expect(deviceList).not.toMatch(/openQueue|openCatchup|暂停AI|恢复AI|deviceUnread|el-badge/);
    expect(view.match(/\.device-name\s*\{[^}]+\}/)?.[0]).not.toMatch(/line-clamp|ellipsis/);
  });

  it("shows status and one queue entrance for the active device in the customer pane", () => {
    const header = view.slice(view.indexOf('<div class="mid-panel">'), view.indexOf('<div v-loading="convLoading"'));
    expect(header).toContain("activeDevice.name || activeDevice.device_code");
    expect(header).toContain("activeDeviceStatus");
    expect(header).toContain("deviceUnread[activeDevice.id]");
    expect(header).toContain("账号已暂停");
    expect(header.match(/@click="openQueue\(activeDevice\)"/g)).toHaveLength(1);
    expect(view).toContain("queueDevice.value = device");
    expect(view).toContain("deviceCatchup(device) > 0 ? 'catchup' : 'client'");
    expect(view).not.toMatch(/setAiControl|toggleAccountAi/);
  });

  it("keeps customer takeover available and renders a paused account as read-only status", () => {
    expect(view).toContain('@click="setTakeover(!takeover)"');
    expect(view).toContain('@click.stop="toggleReplyOwner(conversation)"');
    expect(view).toMatch(/<span\s+v-if="replyOwnerOf\(conversation\) === 'account_paused'"/);
    expect(view).toContain("activeAccountPaused ? '账号已暂停自动回复'");
  });
});
