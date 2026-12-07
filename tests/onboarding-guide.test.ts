import { describe, expect, it } from 'vitest'
import { navigationForRole } from '../frontend-vue/src/layouts/navigation'
import { guideSteps, guideStatusKey, shouldPromptGuide, resumedGuideIndex, visibleSpotlight, placeGuideCard } from '../frontend-vue/src/layouts/onboarding-guide'

describe('system onboarding guide', () => {
  it('follows the confirmed order and only includes pages available to the role', () => {
    const navigation = navigationForRole('admin')
    expect(guideSteps(navigation, 'admin').map(step => step.path)).toEqual([
      '/agent-devices', '/service-positions', '/recruitment-flow', '/conversations', '/archive',
    ])
    expect(guideSteps(navigation.filter(group => group.key !== 'knowledge'), 'admin').map(step => step.path))
      .not.toContain('/recruitment-flow')
    expect(guideSteps(navigation, 'admin').find(step => step.path === '/recruitment-flow'))
      .toMatchObject({ anchor: 'reception-test', detail: expect.stringContaining('接待测试') })
    const recruiterSteps = guideSteps(navigationForRole('recruiter'), 'recruiter')
    expect(recruiterSteps.map(step => step.path)).toEqual(['/agent-devices', '/service-positions', '/conversations'])
    expect(recruiterSteps.map(step => step.detail).join('')).not.toContain('接待测试')
  })

  it('prompts only on the home page and keeps completion scoped to an account', () => {
    expect(guideStatusKey(12)).not.toBe(guideStatusKey(13))
    expect(shouldPromptGuide('/dashboard', null)).toBe(true)
    expect(shouldPromptGuide('/cities', null)).toBe(false)
    expect(shouldPromptGuide('/dashboard', 'skipped')).toBe(false)
    expect(shouldPromptGuide('/dashboard', 'completed')).toBe(false)
  })

  it('resumes only on the saved page when that step is still available', () => {
    const steps = guideSteps(navigationForRole('admin'), 'admin')
    expect(resumedGuideIndex(steps, '/conversations', 'active:/conversations')).toBe(3)
    expect(resumedGuideIndex(steps, '/agent-devices', 'active:/conversations')).toBe(-1)
    expect(resumedGuideIndex(steps, '/conversations', 'completed')).toBe(-1)
    expect(resumedGuideIndex([], '/conversations', 'active:/conversations')).toBe(-1)
  })

  it('clips a highlight to the visible portion of a scroll container', () => {
    const viewport = { width: 390, height: 760 }
    const pane = { left: 62, top: 100, right: 375, bottom: 760 }
    expect(visibleSpotlight({ left: 60, top: 85, right: 240, bottom: 140 }, viewport, pane))
      .toEqual({ left: 62, top: 100, right: 246, bottom: 146 })
    expect(visibleSpotlight({ left: 62, top: 60, right: 240, bottom: 85 }, viewport, pane)).toBeNull()
  })

  it('puts the card beside a desktop menu item and below a target on a narrow screen', () => {
    const card = { width: 340, height: 210 }
    const target = { left: 10, top: 180, right: 220, bottom: 225 }
    expect(placeGuideCard(target, { width: 1440, height: 900 }, card)).toMatchObject({ left: 236, top: 180 })
    const phone = placeGuideCard({ ...target, right: 365 }, { width: 390, height: 740 }, card)
    expect(phone.top).toBeGreaterThan(target.bottom)
    expect(phone.left).toBeGreaterThanOrEqual(12)
    expect(phone.left + card.width).toBeLessThanOrEqual(378)
  })

  it('keeps controls within the viewport when neither adjacent side has enough room', () => {
    const card = { width: 330, height: 250 }
    const placement = placeGuideCard({ left: 13, top: 130, right: 352, bottom: 270 }, { width: 366, height: 410 }, card)
    expect(placement.left).toBeGreaterThanOrEqual(12)
    expect(placement.top).toBeGreaterThanOrEqual(12)
    expect(placement.top + card.height).toBeLessThanOrEqual(398)
  })
})
