<template>
  <div class="app-layout">
    <aside class="sidebar" :class="{ collapsed }">
      <div class="sidebar-logo">
        <YuanyiMark label="源绎" class="sidebar-brand" />
        <div v-if="!collapsed" class="sidebar-brand-copy">
          <span class="sidebar-brand-account" :title="auth.user?.username">{{ auth.user?.username }}</span>
          <span class="sidebar-brand-name">源绎AI系统</span>
        </div>
      </div>

      <el-menu
        ref="sidebarMenu"
        :default-active="navPath"
        :collapse="collapsed"
        :collapse-transition="false"
        :default-openeds="defaultOpeneds"
        class="sidebar-menu"
        router
        @open="handleGroupOpen"
        @close="handleGroupClose"
        @select="handleMenuSelect"
      >
        <template v-for="group in navigation" :key="group.key">
          <el-menu-item v-if="group.key === 'home'" index="/dashboard" aria-label="首页" tabindex="0" @keydown.enter.space.prevent="activateMenuItem">
            <el-icon><DataBoard /></el-icon><template #title>首页</template>
          </el-menu-item>
          <el-sub-menu v-else :index="group.key">
            <template #title><el-icon><component :is="groupIcon(group.key)" /></el-icon><span>{{ group.label }}</span></template>
            <el-menu-item v-for="item in group.items" :key="item.path" :index="item.path" :route="menuTarget(item.path)"
              :aria-label="item.label" :data-onboarding-menu="item.path" tabindex="0" @keydown.enter.space.prevent="activateMenuItem">
              <el-icon><component :is="itemIcon(item.path)" /></el-icon><template #title>{{ item.label }}</template>
            </el-menu-item>
          </el-sub-menu>
        </template>
      </el-menu>

      <button class="sidebar-footer" type="button" :aria-label="collapsed ? '展开侧栏' : '收起侧栏'" :aria-expanded="!collapsed" @click="toggleCollapsed">
        <el-icon><Expand v-if="collapsed" /><Fold v-else /></el-icon>
        <span v-if="!collapsed">收起侧栏</span>
      </button>
    </aside>

    <div class="main-area">
      <header class="top-header">
        <span v-if="pendingMenu" class="sidebar-navigation-status" role="status">正在打开{{ pendingMenu }}…</span>
        <div class="header-right">
          <button v-if="guideKey && steps.length" ref="guideTrigger" class="guide-trigger" type="button"
            data-onboarding="guide-trigger" aria-haspopup="dialog" @click="startGuide">新手引导</button>
          <el-avatar :size="32" class="user-avatar">{{ initial }}</el-avatar>
          <span class="user-name">{{ auth.user?.enterprise?.name }} {{ auth.user?.username || 'local-admin' }}</span>
          <el-button link class="logout-btn" @click="handleLogout">退出</el-button>
        </div>
      </header>
      <main class="main-scroll">
        <router-view v-slot="{ Component }">
          <component :is="Component" :key="route.fullPath" />
        </router-view>
      </main>
    </div>
    <OnboardingGuide v-if="guideMode && guideStep && !guideSuspended" :mode="guideMode"
      :title="guideMode === 'welcome' ? '熟悉招聘工作台' : guideStep.title"
      :detail="guideMode === 'welcome' ? '跟着引导找到账号状态、岗位配置和日常接待入口。' : guideStep.detail"
      :step-number="guideIndex + 1" :total="steps.length" :selector="guideSelector" :menu-label="guideMenuLabel"
      :busy="guideBusy" :error="guideError" @next="nextGuideStep" @previous="goToGuideStep(guideIndex - 1)"
      @skip="closeGuide('skipped')" />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, type MenuInstance } from 'element-plus'
import OnboardingGuide from '../components/OnboardingGuide.vue'
import YuanyiMark from '../components/YuanyiMark.vue'
import { useAuthStore } from '../stores/auth'
import { navigationForRole, activeNavigationPath } from './navigation'
import { guideStatusKey, guideSteps, resumedGuideIndex, shouldPromptGuide, type GuideStatus } from './onboarding-guide'
import { readPositionContext } from '../utils/position-context'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const navigation = computed(() => navigationForRole(auth.user?.role || 'customer', !!auth.user?.enterprise))
const pendingMenu = ref('')
const positionPages = ['/recruitment-flow', '/knowledge', '/media']
let navigationAttempt = 0
function groupIcon(key: string): string {
  return ({operations:'ChatDotRound',basic:'Briefcase',knowledge:'ChatLineRound',system:'Tools'} as Record<string,string>)[key] || 'Grid'
}
function itemIcon(path: string): string {
  return ({'/conversations':'ChatLineRound','/recontact':'ChatDotSquare','/candidates':'User','/talent':'CollectionTag','/archive':'Tickets','/agent-devices':'Monitor','/cities':'Location','/service-positions':'Briefcase','/templates':'Collection','/recruitment-flow':'Share','/knowledge':'Reading','/media':'Picture','/users':'Lock','/settings':'Setting','/recruiters':'Avatar'} as Record<string,string>)[path] || 'Star'
}
function menuTarget(path: string): string {
  if (path === route.path) return route.fullPath
  if (!positionPages.includes(path)) return path
  const currentPosition = positionPages.includes(route.path)
    ? Number(route.query.position_id)
    : 0
  const id = Number.isSafeInteger(currentPosition) && currentPosition > 0
    ? currentPosition
    : readPositionContext(auth.user?.id ?? auth.user?.username ?? '')
  return id ? `${path}?position_id=${id}` : path
}

function activateMenuItem(event: KeyboardEvent): void {
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.click()
}

async function handleMenuSelect(path: string, _indexPath: string[], _item: unknown, result?: Promise<unknown>): Promise<void> {
  if (!result) return
  const attempt = ++navigationAttempt
  pendingMenu.value = navigation.value.flatMap(group => group.items).find(item => item.path === path)?.label ?? '页面'
  try {
    await result
  } catch {
    if (attempt === navigationAttempt) ElMessage.error('页面加载失败，请刷新后重试。')
  } finally {
    if (attempt === navigationAttempt) pendingMenu.value = ''
  }
}
// 对齐 theme/sidebar.js：收起状态记忆在 localStorage，窄屏（≤1200px）自动收起
const NAV_COLLAPSED_KEY = 'rk-nav-collapsed'
// 展开的分组也只记为显示偏好；展开状态本身由 el-menu 维护，父组件不回写，避免刚合上的分组又被弹开。
const NAV_OPENED_KEY = 'rk-nav-opened'

const collapsedPreference = ref(readCollapsedPreference())
const sidebarMenu = ref<MenuInstance>()
const guideTrigger = ref<HTMLButtonElement>()
const guideMode = ref<'welcome' | 'menu' | 'tour' | null>(null)
const guideIndex = ref(0)
const guideBusy = ref(false)
const guideSuspended = ref(false)
const guideError = ref('')
const menuSpotReady = ref(false)
const collapsed = computed(() => collapsedPreference.value && guideMode.value !== 'menu')
const dismissedGuides = new Set<string>()
const guideKey = computed(() => {
  const user = auth.user
  const identity = user?.id ?? (user ? `name:${user.username}` : '')
  return user ? guideStatusKey(user.enterprise ? `${user.enterprise.slug}:${identity}` : identity) : ''
})
const steps = computed(() => guideSteps(navigation.value, auth.user?.role || 'customer'))
const guideStep = computed(() => steps.value[guideIndex.value])
const guideMenuLabel = computed(() => {
  const item = navigation.value.flatMap(group => group.items).find(item => item.path === guideStep.value?.path)
  return item ? `打开${item.label}` : '打开页面'
})
const guideSelector = computed(() => {
  if (guideMode.value === 'welcome') return '[data-onboarding="guide-trigger"]'
  if (!guideStep.value) return ''
  if (guideMode.value === 'menu') return menuSpotReady.value ? `[data-onboarding-menu="${guideStep.value.path}"]` : ''
  return route.path === guideStep.value.path ? `[data-onboarding="${guideStep.value.anchor}"]` : ''
})

function resetGuide(): void {
  guideMode.value = null
  guideIndex.value = 0
  guideBusy.value = false
  guideSuspended.value = false
  guideError.value = ''
  menuSpotReady.value = false
}

function saveGuideStatus(status: GuideStatus | `active:${string}`): void {
  const key = guideKey.value
  if (key) {
    try { localStorage.setItem(key, status) } catch { /* Keep the preference for this visit. */ }
  }
}

function closeGuide(status: GuideStatus): void {
  if (guideKey.value) dismissedGuides.add(guideKey.value)
  saveGuideStatus(status)
  resetGuide()
  void nextTick(() => guideTrigger.value?.focus({ preventScroll: true }))
}

function checkGuideWelcome(): void {
  const key = guideKey.value
  if (!key || !steps.value.length || guideMode.value) return
  let status: string | null = null
  try { status = localStorage.getItem(key) } catch { /* The guide still works without storage. */ }
  const savedIndex = resumedGuideIndex(steps.value, route.path, status)
  if (savedIndex >= 0) {
    guideIndex.value = savedIndex
    guideMode.value = 'tour'
  } else if (!dismissedGuides.has(key) && shouldPromptGuide(route.path, status)) {
    guideMode.value = 'welcome'
  }
}

watch(guideKey, () => {
  resetGuide()
  checkGuideWelcome()
})

watch(() => route.path, path => {
  if (!guideBusy.value && ((guideMode.value === 'tour' && path !== guideStep.value?.path)
    || (guideMode.value === 'welcome' && path !== '/dashboard'))) {
    closeGuide('skipped')
  }
  checkGuideWelcome()
})

async function startGuide(): Promise<void> {
  const first = steps.value[0]
  if (!first) return
  const key = guideKey.value
  guideIndex.value = 0
  guideError.value = ''
  if (route.path === first.path || !window.matchMedia('(min-width: 901px)').matches) {
    await goToGuideStep(0)
    return
  }
  guideMode.value = 'menu'
  await nextTick()
  if (guideMode.value !== 'menu' || guideKey.value !== key) return
  const group = navigation.value.find(group => group.items.some(item => item.path === first.path))
  if (group) sidebarMenu.value?.open(group.key)
  await nextTick()
  menuSpotReady.value = guideMode.value === 'menu'
}

async function goToGuideStep(index: number): Promise<void> {
  const step = steps.value[index]
  if (!step || guideBusy.value) return
  const key = guideKey.value
  guideError.value = ''
  if (!guideMode.value) guideMode.value = 'tour'
  guideBusy.value = true
  try {
    // The flow editor's leave confirmation must be able to take focus.
    if (route.path === '/recruitment-flow' && route.path !== step.path) {
      guideSuspended.value = true
      await nextTick()
    }
    if (!guideMode.value || key !== guideKey.value) return
    if (route.path !== step.path) await router.push(menuTarget(step.path))
    if (!guideMode.value || key !== guideKey.value) return
    if (route.path !== step.path) {
      guideError.value = '页面未打开，可以再试一次。'
      return
    }
    guideIndex.value = index
    guideMode.value = 'tour'
    saveGuideStatus(`active:${step.path}`)
  } catch {
    if (guideMode.value && key === guideKey.value) guideError.value = '页面未打开，可以再试一次。'
  } finally {
    if (key === guideKey.value) {
      guideBusy.value = false
      guideSuspended.value = false
    }
  }
}

function nextGuideStep(): void {
  if (guideMode.value === 'welcome') void startGuide()
  else if (guideMode.value === 'menu' || route.path !== guideStep.value?.path) void goToGuideStep(guideIndex.value)
  else if (guideIndex.value + 1 === steps.value.length) closeGuide('completed')
  else void goToGuideStep(guideIndex.value + 1)
}

function readCollapsedPreference(): boolean {
  const stored = localStorage.getItem(NAV_COLLAPSED_KEY)
  if (stored === '1') return true
  if (stored === '0') return false
  return window.matchMedia('(max-width: 1200px)').matches
}

function toggleCollapsed(): void {
  collapsedPreference.value = !collapsedPreference.value
  localStorage.setItem(NAV_COLLAPSED_KEY, collapsedPreference.value ? '1' : '0')
}

const narrowQuery = window.matchMedia('(max-width: 1200px)')
const onNarrowChange = (event: MediaQueryListEvent): void => {
  if (!localStorage.getItem(NAV_COLLAPSED_KEY)) collapsedPreference.value = event.matches
}

const initial = computed(() => (auth.user?.username || 'L').slice(0, 1).toUpperCase())
const navPath = computed(() => activeNavigationPath(route.path))

function readOpenedGroups(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(NAV_OPENED_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string') : []
  } catch { return [] }
}

// 只在挂载时算一次：当前页所在分组 + 上次留下的分组。之后交给 el-menu 自己维护，父组件不再写回。
const knownGroupKeys = new Set(navigation.value.map(group => group.key))
const defaultOpeneds = [...new Set([
  ...navigation.value.filter(group => group.items.some(item => item.path === navPath.value)).map(group => group.key),
  ...readOpenedGroups().filter(key => knownGroupKeys.has(key)),
])]
const openedGroupKeys = new Set(defaultOpeneds)

function rememberOpenedGroups(): void {
  try { localStorage.setItem(NAV_OPENED_KEY, JSON.stringify([...openedGroupKeys])) } catch { /* 记不住偏好不影响本次展开 */ }
}

// 这两个事件只记录偏好，不改 defaultOpeneds、不触发重渲染；收起时展开的是悬浮层，不记。
function handleGroupOpen(key: string): void {
  if (collapsed.value) return
  openedGroupKeys.add(key)
  rememberOpenedGroups()
}
function handleGroupClose(key: string): void {
  if (collapsed.value) return
  openedGroupKeys.delete(key)
  rememberOpenedGroups()
}

onMounted(() => {
  narrowQuery.addEventListener('change', onNarrowChange)
  checkGuideWelcome()
})

onUnmounted(() => {
  narrowQuery.removeEventListener('change', onNarrowChange)
})

onMounted(async () => {
  if (auth.isAuthed && !auth.user) {
    try {
      await auth.refresh()
    } catch {
      auth.logout()
      router.replace('/login')
    }
  }
})

function handleLogout(): void {
  auth.logout()
  router.replace('/login')
}
</script>

<style scoped>
.sidebar-logo .sidebar-brand {
  box-sizing: border-box;
  width: 38px;
  height: 38px;
  flex: 0 0 38px;
  padding: 4px;
  border-radius: 10px;
  border: 1px solid #dce3ef;
  background: linear-gradient(140deg, #fdfdff, #edf2fd 60%, #eef7f1);
}

.sidebar-brand-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}

.sidebar-brand-account {
  overflow: hidden;
  color: var(--rk-ink-1, #26314f);
  font-size: 15px;
  font-weight: 600;
  line-height: 20px;
  text-overflow: ellipsis;
}

.sidebar-brand-name {
  color: var(--rk-ink-2, #536176);
  font-size: 12px;
  line-height: 16px;
}

.sidebar {
  display: flex;
  flex-direction: column;
}

.sidebar.collapsed {
  width: 64px;
}

.sidebar.collapsed .sidebar-logo {
  justify-content: center;
  padding-left: 0;
  padding-right: 0;
}

.sidebar-footer {
  margin-top: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 16px 20px;
  border: 0;
  background: transparent;
  color: var(--bd-text-tertiary);
  cursor: pointer;
  font-size: 13px;
}

.sidebar-footer:hover {
  color: var(--bd-primary);
}

.sidebar-navigation-status {
  margin-right: auto;
  color: var(--rk-ink-2);
  font-size: 13px;
}

.guide-trigger {
  flex: none;
  min-height: 32px;
  padding: 0 10px;
  border: 0;
  border-radius: 99px;
  background: transparent;
  color: var(--rk-accent-deep, #3659ab);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.guide-trigger:hover {
  background: rgba(66, 110, 208, .1);
}

.guide-trigger:focus-visible {
  outline: 2px solid #315fd6;
  outline-offset: -2px;
}

@media (max-width: 480px) {
  .header-right .user-name {
    max-width: 72px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}
</style>
