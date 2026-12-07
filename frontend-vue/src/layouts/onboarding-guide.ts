import type { NavigationGroup } from './navigation'

export interface GuideStep {
  path: string
  anchor: string
  title: string
  detail: string
}

export type GuideStatus = 'skipped' | 'completed'

export function guideStatusKey(userId: number | string): string {
  return `rk-onboarding-v1:${userId}`
}

export function shouldPromptGuide(path: string, status: string | null): boolean {
  return path === '/dashboard' && status !== 'skipped' && status !== 'completed'
}

export function resumedGuideIndex(steps: GuideStep[], path: string, status: string | null): number {
  return status === `active:${path}` ? steps.findIndex(step => step.path === path) : -1
}

export function guideSteps(navigation: NavigationGroup[], role: string): GuideStep[] {
  const available = new Set(navigation.flatMap(group => group.items.map(item => item.path)))
  // Flow and registration data require an administrator even if the menus are visible.
  if (role !== 'admin') {
    available.delete('/recruitment-flow')
    available.delete('/archive')
  }
  return [
    { path: '/agent-devices', anchor: 'device-status', title: '查看微信账号',
      detail: '账号列表显示企微登录和自动回复状态。「连接新账号」用于接入新的企微账号。' },
    { path: '/service-positions', anchor: 'position-list', title: '维护招聘岗位',
      detail: '可以按城市或名称找岗位。工资、上班地点和面试安排都在岗位详情里。' },
    { path: '/recruitment-flow', anchor: 'reception-test', title: '配置话术流程',
      detail: '先选招聘岗位，再查看开场和话术流程。「接待测试」用于试跑该岗位的回复。' },
    { path: '/conversations', anchor: 'conversation-devices', title: '查看对话与队列',
      detail: '选中设备后，可以查看真实收发记录。「查看队列」在选中设备的状态旁，人工接手在具体会话里。' },
    { path: '/archive', anchor: 'interview-list', title: '核对面试登记',
      detail: '选一条登记，核对候选人的姓名、手机号和面试时间。' },
  ].filter(step => available.has(step.path))
}

export interface GuideRect { left: number; top: number; right: number; bottom: number }
export interface GuideSize { width: number; height: number }

export function visibleSpotlight(target: GuideRect, viewport: GuideSize, bounds?: GuideRect): GuideRect | null {
  const limit = bounds ?? { left: 0, top: 0, right: viewport.width, bottom: viewport.height }
  if (target.right <= Math.max(0, limit.left) || target.bottom <= Math.max(0, limit.top)
    || target.left >= Math.min(viewport.width, limit.right) || target.top >= Math.min(viewport.height, limit.bottom)
    || target.right <= target.left || target.bottom <= target.top) return null

  const padding = 6
  return {
    left: Math.max(0, limit.left, target.left - padding),
    top: Math.max(0, limit.top, target.top - padding),
    right: Math.min(viewport.width, limit.right, target.right + padding),
    bottom: Math.min(viewport.height, limit.bottom, target.bottom + padding),
  }
}

export function placeGuideCard(spot: GuideRect | null, viewport: GuideSize, card: GuideSize) {
  const edge = 12
  const gap = 16
  const maxLeft = Math.max(edge, viewport.width - card.width - edge)
  const maxTop = Math.max(edge, viewport.height - card.height - edge)
  const x = (value: number) => Math.min(maxLeft, Math.max(edge, value))
  const y = (value: number) => Math.min(maxTop, Math.max(edge, value))
  if (!spot) return { left: x((viewport.width - card.width) / 2), top: y((viewport.height - card.height) / 2) }

  const aligned = x((spot.left + spot.right - card.width) / 2)
  if (spot.right + gap <= maxLeft) return { left: spot.right + gap, top: y(spot.top) }
  if (spot.left - gap - card.width >= edge) return { left: spot.left - gap - card.width, top: y(spot.top) }
  if (spot.bottom + gap <= maxTop) return { left: aligned, top: spot.bottom + gap }
  if (spot.top - gap - card.height >= edge) return { left: aligned, top: spot.top - gap - card.height }
  return { left: aligned, top: spot.top >= viewport.height - spot.bottom ? edge : maxTop }
}
