<template>
  <el-dialog :model-value="modelValue" title="地图选点" width="min(760px, calc(100vw - 24px))"
    append-to-body destroy-on-close @opened="map?.invalidateSize()" @closed="closeMap" @update:model-value="emit('update:modelValue', $event)">
    <form class="map-search" @submit.prevent="search">
      <el-input v-model="query" aria-label="地点名称或地址" maxlength="120" :placeholder="city ? `搜索${city}的公司、园区或地址` : '搜索公司、园区或地址'" />
      <el-button native-type="submit" :loading="searching" :disabled="query.trim().length < 2">搜索</el-button>
    </form>
    <p v-if="notice" class="map-note" role="status">{{ notice }}</p>
    <div v-if="results.length" class="map-results" aria-label="地点搜索结果">
      <button v-for="item in results" :key="`${item.lat},${item.lng},${item.name}`" type="button" @click="pickResult(item)">
        <strong>{{ item.name }}</strong><span>{{ item.address }}</span>
      </button>
    </div>
    <div ref="surface" class="map-surface" aria-label="地点地图" />
    <div class="pin-row">
      <span>{{ tileFailed ? '地图底图加载失败时，可从搜索结果选择地点。' : '可点地图微调到实际入口或集合点。' }}</span>
      <el-button v-if="!tileFailed" link @click="useCenter">选地图中心</el-button>
    </div>
    <div class="map-fields">
      <label>地点名称<el-input v-model="name" maxlength="100" @input="confirmedPin = false" /></label>
      <label>详细地址<el-input v-model="address" maxlength="200" @input="confirmedPin = false" /></label>
    </div>
    <template v-if="manualPin">
      <p v-if="lookingUp" class="map-note" role="status">正在查找标记附近的地址…</p>
      <div v-if="suggested" class="pin-row map-suggestion">
        <span>地图参考地址 · {{ suggested.address }}</span>
        <el-button link type="primary" @click="applySuggested">用地图地址</el-button>
      </div>
      <el-checkbox v-model="confirmedPin">已核对名称、地址与地图标记</el-checkbox>
    </template>
    <template #footer>
      <el-button @click="emit('update:modelValue', false)">取消</el-button>
      <el-button type="primary" :disabled="!pin || !name.trim() || !address.trim() || (manualPin && !confirmedPin)" @click="confirm">使用此地点</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { circleMarker, map as createMap, tileLayer, type CircleMarker, type Map as LeafletMap } from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { isAxiosError } from 'axios'
import http from '../../api/http'
import { toMapCoordinate, toPositionCoordinate } from '../../../../src/shared/position-map-coordinates'

type Point = { lat: number; lng: number; name: string; address: string }
const props = defineProps<{ modelValue: boolean; city: string; initial?: Partial<Point> }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; select: [Point] }>()
const surface = ref<HTMLElement>()
const pin = ref<{ lat: number; lng: number }>()
const query = ref(props.initial?.name || props.initial?.address || '')
const name = ref(props.initial?.name || '')
const address = ref(props.initial?.address || '')
const notice = ref('')
const results = ref<Point[]>([])
const searching = ref(false)
const tileFailed = ref(false)
const manualPin = ref(false)
const confirmedPin = ref(false)
const lookingUp = ref(false)
const suggested = ref<Point>()
let map: LeafletMap | undefined
let marker: CircleMarker | undefined
let searchRequest: AbortController | undefined
let addressRequest: AbortController | undefined
onBeforeUnmount(closeMap)
watch(surface, element => { if (element) openMap(element) }, { flush: 'post' })

function setPin(point: {lat: number; lng: number}) {
  if (point.lat < 17 || point.lat > 55 || point.lng < 72 || point.lng > 136) {
    notice.value = '请选择中国大陆范围内的地点'
    return false
  }
  pin.value = point
  if (!map) return true
  if (!marker) marker = circleMarker(point, { radius: 8, weight: 3, color: 'white', fillColor: '#1867d2', fillOpacity: 1 }).addTo(map)
  else marker.setLatLng(point)
  return true
}

function useCenter() {
  if (map) void pickMap(map.getCenter())
}

function openMap(element: HTMLElement) {
  if (map) return
  const initial = props.initial
  const existing = pin.value ?? (initial?.lat && initial.lng ? toMapCoordinate({lat:initial.lat,lng:initial.lng}) : undefined)
  map = createMap(element, { maxZoom: 19 }).setView(existing || [34.5, 105], existing ? 16 : 4)
  tileLayer('https://tile.openstreetmap.de/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> · <a href="https://openstreetmap.de/karte/" target="_blank" rel="noopener">OSM DE</a>',
  }).on('tileerror', event => { if (!event.target.getContainer()?.querySelector('.leaflet-tile-loaded')) tileFailed.value = true })
    .on('tileload', () => { tileFailed.value = false }).addTo(map)
  map.on('click', event => { if (!tileFailed.value) void pickMap(event.latlng) })
  if (existing) setPin(existing)
}

function closeMap() {
  searchRequest?.abort()
  searchRequest = undefined
  clearAddressLookup()
  map?.remove()
  map = undefined
  marker = undefined
  pin.value = undefined
  results.value = []
  notice.value = ''
  searching.value = false
  tileFailed.value = false
}

async function search() {
  searchRequest?.abort()
  const request = new AbortController()
  searchRequest = request
  searching.value = true
  results.value = []
  notice.value = ''
  try {
    const { data } = await http.get<{ items: Point[] }>('/api/v1/position-map/search', {
      params: { q: query.value.trim(), city: props.city }, signal: request.signal,
    })
    if (request.signal.aborted) return
    results.value = data.items
    if (data.items.length) map?.setView([data.items[0].lat, data.items[0].lng], 14)
    else notice.value = '没有搜到地点。可以搜附近道路或地标，再在地图上点选。'
  } catch (error) {
    if (!request.signal.aborted) notice.value = isAxiosError(error) ? error.response?.data?.detail || '搜索暂不可用' : '搜索暂不可用'
  } finally {
    if (searchRequest === request) searching.value = false
  }
}

function pickResult(item: Point) {
  clearAddressLookup()
  name.value = item.name
  address.value = item.address
  setPin(item)
  map?.setView([item.lat, item.lng], 16)
}

function clearAddressLookup() {
  addressRequest?.abort()
  addressRequest = undefined
  manualPin.value = false
  confirmedPin.value = false
  lookingUp.value = false
  suggested.value = undefined
}

async function pickMap(point: { lat: number; lng: number }) {
  if (!setPin(point)) return
  clearAddressLookup()
  manualPin.value = true
  lookingUp.value = true
  const request = new AbortController()
  addressRequest = request
  try {
    const { data } = await http.get<{ items: Point[] }>('/api/v1/position-map/search', {
      params: { lat: point.lat, lng: point.lng, city: props.city }, signal: request.signal,
    })
    if (request.signal.aborted) return
    suggested.value = data.items[0]
    if (suggested.value) {
      if (!name.value.trim()) name.value = suggested.value.name
      if (!address.value.trim()) address.value = suggested.value.address
    }
  } catch {
    // The selected coordinate stays usable with an operator-verified address.
  } finally {
    if (addressRequest === request) lookingUp.value = false
  }
}

function applySuggested() {
  if (!suggested.value) return
  name.value = suggested.value.name
  address.value = suggested.value.address
  confirmedPin.value = false
}

function confirm() {
  if (!pin.value || !name.value.trim() || !address.value.trim() || (manualPin.value && !confirmedPin.value)) return
  const point = toPositionCoordinate(pin.value)
  emit('select', { name: name.value.trim(), address: address.value.trim(), lat: +point.lat.toFixed(6), lng: +point.lng.toFixed(6) })
  emit('update:modelValue', false)
}
</script>

<style scoped>
.map-search,.pin-row { display:flex; gap:8px; align-items:center; }
.map-results { display:grid; max-height:125px; overflow:auto; margin-block:8px; }
.map-results button { display:grid; text-align:left; gap:3px; padding:8px; background:var(--el-bg-color); color:inherit; border:0; border-bottom:1px solid var(--el-border-color-lighter); cursor:pointer; }
.map-results button:hover { background:var(--el-fill-color-light); }
.map-results span,.pin-row,.map-note { color:var(--el-text-color-secondary); font-size:13px; }
.map-surface { height:clamp(210px,37vh,340px); margin-block:10px; border:1px solid var(--el-border-color); border-radius:6px; isolation:isolate; }
.pin-row { justify-content:space-between; flex-wrap:wrap; }
.map-fields { display:grid; gap:8px; margin-top:8px; }
.map-fields label { display:grid; gap:4px; }
.map-suggestion { margin-top:6px; }
</style>
