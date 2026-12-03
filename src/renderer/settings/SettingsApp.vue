<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, reactive, ref, toRaw, watch, computed } from 'vue'
import { emit, type UnlistenFn } from '@tauri-apps/api/event'
import { disable, enable, isEnabled } from '@tauri-apps/plugin-autostart'
import { loadSettings, onSettingsChanged, saveSettings } from '@/main/settingsStore'
import { listPetConfigs } from '@/pets/registry'
import { DEFAULT_SETTINGS, GENDERS, MAX_NAME_LENGTH, PET_SIZES, SLEEP_OPTIONS } from '@/shared/defaults'
import { type AppSettings, UPDATE_NOW_EVENT } from '@/shared/types'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { getVersion } from '@tauri-apps/api/app'
import { openFeedback } from '@/main/feedback'
import { findUpdate } from '@/main/updater'
import { APP_AUTHOR, APP_CONTACT } from '@/shared/appInfo'

const welcome = new URLSearchParams(location.search).has('welcome')
const canStart = computed(() => form.petName.trim() !== '' && form.ownerName.trim() !== '')

async function start(): Promise<void> {
  window.clearTimeout(saveTimer)
  await saveSettings({ ...toRaw(form), onboarded: true })
  await getCurrentWindow().close()
}

const pets = listPetConfigs().map(({ id, name }) => ({ id, name }))
const sizes = PET_SIZES
const genders = GENDERS
const sleepOptions = SLEEP_OPTIONS
const maxName = MAX_NAME_LENGTH
const form = reactive<AppSettings>({ ...DEFAULT_SETTINGS })
const autostart = ref(false)
let ready = false
let saveTimer: number | undefined
let unlisten: UnlistenFn | undefined

async function sync(s: AppSettings): Promise<void> {
  ready = false
  Object.assign(form, s)
  await nextTick()
  ready = true
}

// Debounced so dragging the volume slider doesn't write to disk on every tick.
watch(
  form,
  () => {
    if (!ready) return
    window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => void saveSettings({ ...toRaw(form) }), 150)
  },
  { deep: true },
)

async function onAutostart(e: Event): Promise<void> {
  const on = (e.target as HTMLInputElement).checked
  try {
    if (on) await enable()
    else await disable()
  } catch (err) {
    console.warn('[autostart] failed', err)
  }
  autostart.value = await isEnabled().catch(() => false)
}

const author = APP_AUTHOR
const contact = APP_CONTACT
const version = ref('')
const updateStatus = ref<'idle' | 'checking' | 'uptodate' | 'available' | 'installing' | 'error'>('idle')
const newVersion = ref('')

async function checkUpdates(): Promise<void> {
  updateStatus.value = 'checking'
  try {
    const update = await findUpdate()
    if (update) {
      newVersion.value = update.version
      updateStatus.value = 'available'
    } else {
      updateStatus.value = 'uptodate'
    }
  } catch (err) {
    console.warn('[update] check failed', err)
    updateStatus.value = 'error'
  }
}

/** The pet window owns the tray icon, so it does the install and restart. */
async function updateNow(): Promise<void> {
  updateStatus.value = 'installing'
  await emit(UPDATE_NOW_EVENT)
}

onMounted(async () => {
  await sync(await loadSettings())
  autostart.value = await isEnabled().catch(() => false)
  unlisten = await onSettingsChanged((s) => void sync(s)) // e.g. tray changed the pet or mute
  version.value = await getVersion().catch(() => '')
})
onBeforeUnmount(() => unlisten?.())
</script>

<template>
  <main>
    <h1>{{ welcome ? 'Welcome to Furever Pet!' : 'Furever Pet' }}</h1>
    <p v-if="welcome" class="hint">Give your pet a name and tell it yours. It will say hi right after.</p>

    <label class="row">
      <span>Pet</span>
      <select v-model="form.petId">
        <option v-for="p in pets" :key="p.id" :value="p.id">{{ p.name }}</option>
      </select>
    </label>

    <label class="row">
      <span>Pet name</span>
      <input v-model.lazy.trim="form.petName" type="text" :maxlength="maxName" placeholder="Name your pet" />
    </label>

    <div class="row">
      <span>Boy or girl</span>
      <div class="seg">
        <button v-for="g in genders" :key="g" type="button" :class="{ on: form.gender === g }" @click="form.gender = g">{{ g }}</button>
      </div>
    </div>
    <p class="hint">Boys wear a blue collar, girls a pink one.</p>

    <label class="row">
      <span>Your name</span>
      <input v-model.lazy.trim="form.ownerName" type="text" :maxlength="maxName" placeholder="So your pet can greet you" />
    </label>
    <label class="row"><span>Pet checks in on me</span><input v-model="form.checkIns" type="checkbox" /></label>

    <label class="row"><span>Feed/play reminders</span><input v-model="form.notifications" type="checkbox" /></label>

    <label class="row"><span>Welcome back greeting</span><input v-model="form.welcomeBack" type="checkbox" /></label>

    <label class="row"><span>Calls for attention when lonely</span><input v-model="form.attentionCalls" type="checkbox" /></label>

    <label class="row"><span>Check for updates automatically</span><input v-model="form.autoUpdate" type="checkbox" /></label>

    <div class="row">
      <span>Size</span>
      <div class="seg">
        <button v-for="s in sizes" :key="s" type="button" :class="{ on: form.size === s }" @click="form.size = s">{{ s }}</button>
      </div>
    </div>

    <label class="row">
      <span>Volume</span>
      <input v-model.number="form.volume" type="range" min="0" max="1" step="0.05" />
      <output>{{ Math.round(form.volume * 100) }}%</output>
    </label>

    <label class="row"><span>Mute sounds</span><input v-model="form.muted" type="checkbox" /></label>
    <label class="row"><span>Wander around</span><input v-model="form.wandering" type="checkbox" /></label>
    <label class="row">
      <span>Fall asleep after</span>
      <select v-model.number="form.sleepAfterMin">
        <option v-for="o in sleepOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
      </select>
    </label>
    <p class="hint">Time with no clicks, hovers or drags. "Never" also stops random naps.</p>
    <label class="row">
      <span>Launch at startup</span>
      <input type="checkbox" :checked="autostart" @change="onAutostart" />
    </label>
    <button v-if="welcome" type="button" class="start" :disabled="!canStart" @click="start">Start</button>

    <template v-if="!welcome">
      <h2>About</h2>
      <div class="row">
        <span>Furrever Pet v{{ version }}</span>
        <button type="button" class="small" :disabled="updateStatus === 'checking' || updateStatus === 'installing'" @click="checkUpdates">Check for updates</button>
      </div>
      <p v-if="updateStatus === 'checking'" class="hint">Checking…</p>
      <p v-else-if="updateStatus === 'uptodate'" class="hint">You have the latest version.</p>
      <p v-else-if="updateStatus === 'error'" class="hint">Could not reach the update server. Try again later.</p>
      <p v-else-if="updateStatus === 'installing'" class="hint">Updating. Furrever Pet restarts by itself.</p>
      <div v-else-if="updateStatus === 'available'" class="row">
        <span>Version {{ newVersion }} is available</span>
        <button type="button" class="small primary" @click="updateNow">Update now</button>
      </div>
      <div class="row">
        <span>Tell us what you think</span>
        <button type="button" class="small" @click="openFeedback">Send feedback</button>
      </div>
      <p class="hint">Made by {{ author }} · {{ contact }}</p>
    </template>
  </main>
</template>

<style>
:root {
  color-scheme: light dark;
  font-family: system-ui, 'Segoe UI', sans-serif;
}
body {
  margin: 0;
}
main {
  padding: 20px 24px;
  max-height: 100vh;
  overflow-y: auto;
  box-sizing: border-box;
}
h1 {
  font-size: 18px;
  margin: 0 0 16px;
}
h2 {
  font-size: 15px;
  margin: 20px 0 0;
}
.small {
  padding: 4px 10px;
  border: 1px solid rgba(128, 128, 128, 0.5);
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.small.primary {
  background: #e0a766;
  border-color: #e0a766;
  color: #2b2118;
  font-weight: 600;
}
.small:disabled {
  opacity: 0.5;
  cursor: default;
}
.row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 0;
  border-bottom: 1px solid rgba(128, 128, 128, 0.25);
  font-size: 14px;
}
.row > span {
  flex: 1;
}
.row input[type='range'] {
  flex: 1.2;
}
.row output {
  width: 40px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
select {
  padding: 4px 8px;
}
.seg {
  display: flex;
  gap: 4px;
}
.seg button {
  padding: 4px 10px;
  border: 1px solid rgba(128, 128, 128, 0.5);
  border-radius: 6px;
  background: transparent;
  color: inherit;
  text-transform: capitalize;
  cursor: pointer;
}
.seg button.on {
  background: #e0a766;
  border-color: #e0a766;
  color: #2b2118;
}
.row input[type='text'] {
  flex: 1.4;
  min-width: 0;
  padding: 4px 8px;
}
.hint {
  margin: 4px 0 0;
  font-size: 12px;
  opacity: 0.7;
}
.start {
  margin-top: 16px;
  width: 100%;
  padding: 8px;
  border: 0;
  border-radius: 8px;
  background: #e0a766;
  color: #2b2118;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.start:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
