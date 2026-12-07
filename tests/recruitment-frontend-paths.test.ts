import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (path: string) =>
  readFileSync(new URL(`../frontend-vue/src/${path}.vue`, import.meta.url), 'utf8');

describe('日常招聘的前端操作路径', () => {
  it('在客户列表搜索跨账号历史，保留原本的日期和状态筛选', () => {
    const view = source('views/ConversationView');
    expect(view).toContain('按昵称或备注搜索历史客户');
    expect(view).toContain('v-if="!searchTerm" class="filter-row"');
    expect(view).toContain('result.device.name || result.device.device_name || result.device.device_code');
    expect(view).toContain('conversationsApi.list({ device_code: device.device_code }, request.signal)');
    expect(view).toContain('@click="openSearchResult(result)"');
  });

  it('从岗位和画布进入同一面试点表单，画布保存后仅刷新地点选项', () => {
    const positions = source('views/ServicePositionView');
    const flow = source('views/AgentFlowView');
    const drawer = source('components/basic/PositionFormDrawer');
    expect(positions).toContain("openEdit(row, true)");
    expect(positions).toContain(':focus-interview-points="focusInterviewPoints"');
    expect(flow).toContain('>去添加面试点</el-button>');
    expect(flow).toMatch(/<PositionFormDrawer[^>]*focus-interview-points[^>]*@saved="onLocationPointSaved"/);
    expect(flow).toMatch(/function onLocationPointSaved\(\): void \{\s*locationDrawerVisible.value = false\s*void refreshLocationPoints\(true\)\s*\}/);
    expect(drawer).toContain("activeTab.value = props.focusInterviewPoints ? 'interview' : 'base'");
  });

  it('只在接待设置编辑报名通知群，并能回到打开设置前的登记', () => {
    const archive = source('views/ArchiveView');
    const device = source('views/AgentDeviceView');
    expect(archive).not.toMatch(/NotificationGroupSelect|function bindGroup/);
    expect(archive).toContain('selected.group_chat');
    expect(archive).toContain('notification_group: selected.device_code');
    expect(archive).toContain('registration: selected.session_key');
    expect(device).toContain('device.device_code === notificationGroupDeviceCode.value');
    expect(device).toContain('openEdit(account)');
    expect(device).toContain('query: { registration: registrationKey.value }');
  });
});
