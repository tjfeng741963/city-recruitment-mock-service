import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { navigationForRole, positionLink, activeNavigationPath, cityPositionsLink } from '../frontend-vue/src/layouts/navigation.js';

describe('招聘导航', () => {
  it('keeps manually opened groups stable when navigating between pages', () => {
    const layout = readFileSync(new URL('../frontend-vue/src/layouts/MainLayout.vue', import.meta.url), 'utf8');
    expect(layout).not.toContain('unique-opened');
    expect(layout).toContain('@open="handleGroupOpen"');
    expect(layout).toContain('@close="handleGroupClose"');
    expect(layout).not.toContain('const defaultOpeneds = computed(');
  });
  it('leaves open state to el-menu instead of writing default-openeds back', () => {
    const layout = readFileSync(new URL('../frontend-vue/src/layouts/MainLayout.vue', import.meta.url), 'utf8');
    // 展开/收起分组只记偏好，父组件不再改 defaultOpeneds，否则分组会被重置回弹。
    const openBody = layout.slice(layout.indexOf('function handleGroupOpen'), layout.indexOf('function handleGroupClose'));
    const closeBody = layout.slice(layout.indexOf('function handleGroupClose'), layout.indexOf('onMounted('));
    for (const body of [openBody, closeBody]) expect(body).not.toContain('defaultOpeneds');
    expect(layout).not.toMatch(/defaultOpeneds\.value\s*=/);
    // 刷新后恢复上次展开分组靠本地记录，读一次即可。
    expect(layout).toContain("'rk-nav-opened'");
    expect(layout).toContain('localStorage.getItem(NAV_OPENED_KEY)');
  });
  it('groups real tasks and keeps the two core windows accessible', () => {
    const groups = navigationForRole('admin');
    expect(groups.map(group => group.label)).toEqual(['首页', '日常招聘', '招聘资料', 'AI 接待', '账号与设置']);
    const items = groups.flatMap(group => group.items);
    expect(items.find(item => item.path === '/conversations')?.label).toBe('对话管理');
    expect(items.find(item => item.path === '/candidates')?.label).toBe('候选人管理');
    expect(items.find(item => item.path === '/recruitment-flow')?.label).toBe('话术流程');
    expect(new Set(items.map(item => item.path)).size).toBe(items.length);
    expect(items.some(item => item.path === '/city-links')).toBe(false);
  });
  it('keeps the talent pool next to candidates for both platform and enterprise staff', () => {
    for (const enterprise of [false, true]) {
      const group = navigationForRole('recruiter', enterprise).find(item => item.key === 'operations')!;
      expect(group.items[group.items.findIndex(item => item.path === '/candidates') + 1])
        .toEqual({ path: '/talent', label: '人才库' });
    }
  });
  it('places the market in recruitment materials and keeps platform settings out of enterprise navigation', () => {
    const groups = navigationForRole('admin', true);
    expect(groups.find(group => group.label === '招聘资料')?.items).toContainEqual({path:'/templates',label:'模板市场'});
    const paths = groups.flatMap(group => group.items.map(item => item.path));
    expect(paths).toContain('/users');
    expect(paths).not.toContain('/settings');
  });
  it('keeps knowledge and media independently discoverable for each existing role', () => {
    for (const role of ['admin','customer','recruiter']) {
      const group = navigationForRole(role).find(group => group.key === 'knowledge');
      expect(group?.items).toEqual([
        {path:'/recruitment-flow',label:'话术流程'},
        {path:'/knowledge',label:'问答知识库'},
        {path:'/media',label:'图片与视频'},
      ]);
    }
  });
  it('highlights knowledge and media as their own pages',()=>{
    expect(activeNavigationPath('/knowledge')).toBe('/knowledge');
    expect(activeNavigationPath('/media')).toBe('/media');
    expect(activeNavigationPath('/recruitment-flow')).toBe('/recruitment-flow');
    expect(activeNavigationPath('/device-report')).toBe('/dashboard');
  });
  it('only exposes account administration to admins and keeps role-specific recommendations reachable', () => {
    expect(navigationForRole('customer').some(group => group.key === 'system')).toBe(false);
    expect(navigationForRole('recruiter').flatMap(group => group.items).some(item => item.path === '/recruiter-featured')).toBe(true);
  });
  it('opens recruitment positions using the city ID', () => {
    expect(cityPositionsLink(42)).toEqual({ path: '/service-positions', query: { city_id: '42' } });
  });
  it('carries the selected position to each AI workspace', () => {
    expect(positionLink('/knowledge', 28)).toEqual({ path: '/knowledge', query: { position_id: '28' } });
    expect(positionLink('/media', 0)).toEqual({ path: '/media', query: {} });
  });

  it('restores the selected position without starting a new route navigation', () => {
    const read = (path: string) => readFileSync(new URL(`../frontend-vue/src/${path}`, import.meta.url), 'utf8');
    const context = read('components/agent/PositionContext.vue');
    const restore = context.slice(context.indexOf('onMounted(async'), context.indexOf('</script>'));
    expect(restore).not.toMatch(/router\.(replace|push)\(|await change\(/);
    const canvas = read('views/AgentFlowView.vue');
    const load = canvas.slice(canvas.indexOf('async function loadPositions'), canvas.indexOf('async function loadFlow'));
    expect(load).not.toMatch(/router\.(replace|push)\(/);
    for (const view of ['KnowledgeView', 'MediaView']) {
      expect(read(`views/${view}.vue`)).toContain('@validated="applyPositionContext"');
    }
  });
});
