<template>
  <Teleport to="body">
    <dialog ref="dialog" class="onboarding-dialog" aria-labelledby="onboarding-title"
      aria-describedby="onboarding-detail" @keydown.esc.stop @cancel.prevent="emit('skip')">
      <div class="onboarding-shade" :class="{ 'has-spotlight': spot }" :style="spotStyle" aria-hidden="true" />
      <button v-if="mode === 'menu' && spot" type="button" class="onboarding-hotspot" :style="spotStyle"
        :aria-label="menuLabel" :disabled="busy" @click="emit('next')" />
      <section ref="card" class="onboarding-card" :style="cardPosition" :aria-busy="busy || undefined">
        <div class="onboarding-top">
          <span>{{ mode === 'welcome' ? '新手引导' : `${stepNumber} / ${total}` }}</span>
          <button class="onboarding-close" type="button" aria-label="关闭新手引导" @click="emit('skip')">×</button>
        </div>
        <h2 id="onboarding-title" ref="heading" tabindex="-1">{{ title }}</h2>
        <p id="onboarding-detail">{{ detail }}</p>
        <p v-if="error" class="onboarding-error" role="alert">{{ error }}</p>
        <div class="onboarding-actions">
          <button type="button" class="onboarding-secondary" @click="emit('skip')">跳过</button>
          <div class="onboarding-step-actions">
            <button v-if="mode === 'tour' && stepNumber > 1" type="button" class="onboarding-secondary"
              :disabled="busy" @click="emit('previous')">上一步</button>
            <button type="button" class="onboarding-primary" :disabled="busy" @click="emit('next')">
              {{ busy ? '正在打开…' : primaryLabel }}
            </button>
          </div>
        </div>
      </section>
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { placeGuideCard, visibleSpotlight, type GuideRect } from '../layouts/onboarding-guide'

const props = defineProps<{
  mode: 'welcome' | 'menu' | 'tour'
  title: string
  detail: string
  stepNumber: number
  total: number
  selector: string
  menuLabel: string
  busy: boolean
  error: string
}>()

const emit = defineEmits<{ next: []; previous: []; skip: [] }>()
const dialog = ref<HTMLDialogElement>()
const card = ref<HTMLElement>()
const heading = ref<HTMLElement>()
const spot = ref<GuideRect | null>(null)
const cardPosition = ref({ left: '12px', top: '12px' })
let target: HTMLElement | null = null
let targetParent: HTMLElement | null = null
let frame = 0
let observer: ResizeObserver | undefined
let layoutChanges: MutationObserver | undefined

const primaryLabel = computed(() => {
  if (props.mode === 'welcome') return '开始引导'
  if (props.mode === 'menu') return props.menuLabel
  return props.stepNumber === props.total ? '完成' : '下一步'
})

const spotStyle = computed(() => {
  const rect = spot.value
  return rect ? {
    left: `${rect.left}px`, top: `${rect.top}px`,
    width: `${rect.right - rect.left}px`, height: `${rect.bottom - rect.top}px`,
  } : undefined
})

function measure() {
  const box = dialog.value
  const panel = card.value
  if (!box?.open || !panel) return
  if (props.selector && !target?.isConnected) findTarget()
  const viewport = { width: box.clientWidth, height: box.clientHeight }
  const container = target?.closest('.main-scroll, .sidebar')
  const bounds = container?.getBoundingClientRect()
  spot.value = target?.isConnected ? visibleSpotlight(target.getBoundingClientRect(), viewport, bounds) : null
  const pos = placeGuideCard(spot.value, viewport, { width: panel.offsetWidth, height: panel.offsetHeight })
  cardPosition.value = { left: `${pos.left}px`, top: `${pos.top}px` }
}

function queueMeasure() {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(measure)
}

function findTarget() {
  const next = props.selector ? document.querySelector<HTMLElement>(props.selector) : null
  if (next === target) return
  if (target) observer?.unobserve(target)
  if (targetParent) observer?.unobserve(targetParent)
  target = next
  targetParent = target?.parentElement ?? null
  if (target) observer?.observe(target)
  if (targetParent) observer?.observe(targetParent)
}

function syncTarget() {
  layoutChanges?.disconnect()
  const scope = props.mode === 'menu' ? '.sidebar' : props.mode === 'welcome' ? '.top-header' : '.main-scroll'
  const container = document.querySelector(scope)
  if (container) layoutChanges?.observe(container, { childList: true, subtree: true, characterData: true })
  findTarget()
  if (target) {
    target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  }
  measure()
  queueMeasure()
}

onMounted(() => {
  dialog.value?.showModal()
  observer = new ResizeObserver(queueMeasure)
  layoutChanges = new MutationObserver(queueMeasure)
  if (card.value) observer.observe(card.value)
  window.addEventListener('resize', queueMeasure)
  window.addEventListener('scroll', queueMeasure, true)
  syncTarget()
  heading.value?.focus({ preventScroll: true })
})

watch(() => [props.mode, props.selector, props.stepNumber], () => {
  syncTarget()
  heading.value?.focus({ preventScroll: true })
}, { flush: 'post' })

onUnmounted(() => {
  cancelAnimationFrame(frame)
  observer?.disconnect()
  layoutChanges?.disconnect()
  window.removeEventListener('resize', queueMeasure)
  window.removeEventListener('scroll', queueMeasure, true)
  dialog.value?.close()
})
</script>

<style scoped>
.onboarding-dialog {
  position: fixed;
  inset: 0;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  overflow: hidden;
  border: 0;
  background: transparent;
  color: var(--rk-ink-1, #26314f);
}

.onboarding-dialog::backdrop {
  background: transparent;
}

.onboarding-shade {
  position: absolute;
  inset: 0;
  background: rgba(17, 28, 53, .64);
  pointer-events: none;
}

.onboarding-shade.has-spotlight {
  inset: auto;
  border-radius: 12px;
  background: transparent;
  box-shadow: 0 0 0 200vmax rgba(17, 28, 53, .64), inset 0 0 0 2px #89b1ff;
}

.onboarding-hotspot {
  position: absolute;
  padding: 0;
  border: 0;
  border-radius: 12px;
  background: transparent;
  cursor: pointer;
}

.onboarding-card {
  position: absolute;
  z-index: 1;
  box-sizing: border-box;
  width: min(348px, calc(100% - 24px));
  max-height: calc(100% - 24px);
  overflow: auto;
  padding: 16px 18px 18px;
  border: 1px solid #d7e2f7;
  border-radius: 18px;
  background: #fff;
  background-image: linear-gradient(90deg, #4285f4, #28a6a0 60%, #7960cd);
  background-repeat: no-repeat;
  background-size: 100% 3px;
  box-shadow: 0 14px 42px rgba(12, 24, 49, .26);
}

.onboarding-top,
.onboarding-actions,
.onboarding-step-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.onboarding-top,
.onboarding-actions {
  justify-content: space-between;
}

.onboarding-top {
  color: #536587;
  font-size: 12px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}

.onboarding-card h2 {
  margin: 1px 0 6px;
  font-size: 20px;
  font-weight: 700;
  line-height: 1.4;
}

.onboarding-card h2:focus {
  outline: none;
}

.onboarding-card p {
  margin: 0;
  color: #4c5d77;
  font-size: 14px;
  line-height: 1.6;
}

.onboarding-actions {
  flex-wrap: wrap;
  margin-top: 15px;
}

.onboarding-card button {
  box-sizing: border-box;
  min-height: 36px;
  border: 0;
  border-radius: 9px;
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.onboarding-card button:disabled {
  cursor: wait;
  opacity: .6;
}

.onboarding-dialog button:focus-visible {
  outline: 2px solid #315fd6;
  outline-offset: 2px;
}

.onboarding-card .onboarding-close {
  width: 30px;
  min-height: 30px;
  padding: 0;
  background: transparent;
  color: #536587;
  font-size: 22px;
  font-weight: 400;
}

.onboarding-close:hover,
.onboarding-secondary:hover {
  background: #edf2fc;
}

.onboarding-secondary {
  padding: 0 9px;
  background: transparent;
  color: #442f6f;
}

.onboarding-primary {
  min-width: 72px;
  padding: 0 13px;
  background: #315bd2;
  color: #fff;
}

.onboarding-primary:hover:not(:disabled) {
  background: #2449b4;
}

.onboarding-card .onboarding-error {
  margin-top: 8px;
  color: #ab3235;
}
</style>
