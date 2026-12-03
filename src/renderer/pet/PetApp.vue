<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { dayPart, greetingPrompt, menuPrompt, offerPrompt, randomPrompt, welcomeBackPrompt, type Persona, type Prompt, type Reaction, notePrompt, updatePrompt } from '@/pets/dialogue'
import { Presence } from '@/main/presence'
import { ToastWindow } from '@/main/toastWindow'
import { loadPet, type LoadedAnimation, type LoadedPet } from '@/pets/loader'
import { listPetConfigs } from '@/pets/registry'
import { PetRenderer } from '@/pets/renderer'
import { PetStateMachine, type MachineOptions } from '@/pets/stateMachine'
import { BubbleWindow } from '@/main/bubbleWindow'
import { ClickThrough } from '@/main/clickThrough'
import { PetWindow } from '@/main/petWindow'
import { loadPosition, loadSettings, onSettingsChanged, saveSettings } from '@/main/settingsStore'
import { openSettings } from '@/main/settingsWindow'
import { PetTray, type TrayActions, type TrayState } from '@/main/tray'
import { Walker } from '@/main/walker'
import { PetAudio } from '@/renderer/audio'
import { DEFAULT_SETTINGS, SIZE_SCALE } from '@/shared/defaults'
import { SHOW_PET_EVENT, type AppSettings, type PetState, type Rect, type ToastAction, type PetSoundKind, UPDATE_NOW_EVENT } from '@/shared/types'
import { GazeTracker, type Gaze } from '@/main/gaze'
import { getVersion } from '@tauri-apps/api/app'
import type { Update } from '@tauri-apps/plugin-updater'
import { openFeedback } from '@/main/feedback'
import { downloadUpdate, findUpdate, installUpdate } from '@/main/updater'

const WALK_SPEED = 36 // logical px per second
const HOLD_MS = 600
const HOVER_MS = 2000
const DOUBLE_CLICK_MS = 300
const DRAG_THRESHOLD = 4
const POLL_AWAKE_MS = 50
const POLL_ASLEEP_MS = 250
const TOAST_TTL_MS = 20_000
const GREETING_DELAY_MS = 1500
const BUBBLE_TTL_MS = 15_000
const GREETING_TTL_MS = 6_000
const REPLY_TTL_MS = 4_000
const PANT_EVERY_MIN_MS = 3 * 60_000
const PANT_EVERY_SPREAD_MS = 3 * 60_000
const PANT_DURATION_MS = 8_000
const CHECKIN_MIN_MS = 8 * 60_000
const CHECKIN_SPREAD_MS = 4 * 60_000
const OFFER_MIN_MS = 5 * 60_000
const OFFER_SPREAD_MS = 2 * 60_000
const WELCOME_BACK_MIN_AWAY_MS = 0

// Lonely escalation: awake time without attention. Lower these while testing.
const LONELY_TICK_MS = 5_000
const LONELY_BARK_MS = 3 * 60_000
const LONELY_WHINE_MS = 6 * 60_000
const LONELY_CRY_MS = 9 * 60_000
const LONELY_CRY_REPEAT_MS = 4 * 60_000

// Update check: first one 20 s after launch, then every 6 hours. Lower these while testing.
const UPDATE_FIRST_CHECK_MS = 20_000
const UPDATE_EVERY_MS = 6 * 60 * 60_000

interface Press {
  sx: number
  sy: number
  rect: Rect | null
  moved: boolean
  held: boolean
}

const spriteEl = ref<HTMLCanvasElement | null>(null)
const fxEl = ref<HTMLCanvasElement | null>(null)
const dragging = ref(false)

const pets = listPetConfigs()
let settings: AppSettings = { ...DEFAULT_SETTINGS }
let loaded: LoadedPet | null = null
let visible = false
let queue: Promise<void> = Promise.resolve()
const unlisten: UnlistenFn[] = []

let renderer: PetRenderer
let audio: PetAudio
let petWindow: PetWindow
let walker: Walker
let machine: PetStateMachine
let clickThrough: ClickThrough
let bubble: BubbleWindow
let tray: PetTray | undefined

let gazeTracker: GazeTracker
let gazeDir: Gaze = [0, 0]

let press: Press | null = null
let holdTimer: number | undefined
let hoverTimer: number | undefined
let sneezeTimer: number | undefined
let checkInTimer: number | undefined
let bubbleTimer: number | undefined

let panting = false
let pantTimer: number | undefined
let pantEndTimer: number | undefined

let toast: ToastWindow
let offerTimer: number | undefined
let toastTimer: number | undefined

let lickSoundTimer: number | undefined

let lonelyTimer: number | undefined
let lonelyMs = 0
let lonelyStage = 0 // 0 none, 1 barked, 2 whined, 3 cried
let lastCryMs = 0

const callTimers: number[] = []

let presence: Presence

let acting = false // a feed or play session is running
const actionTimers: number[] = []

let updateTimer: number | undefined
let pendingUpdate: Update | null = null
let offeredVersion = '' // asked about once per launch
let updating = false

let currentPrompt: Prompt | null = null
let lastClickAt = 0
const recentTaps: number[] = []

const trayActions: TrayActions = {
  toggleVisible: () => void setVisible(!visible),
  choosePet: (id) => void saveSettings({ ...settings, petId: id }),
  toggleMute: () => void saveSettings({ ...settings, muted: !settings.muted }),
  openSettings: () => void openSettings(),
  quit: () => void quit(),
  feed: () => void showPet().then(feedPet),
  play: () => void showPet().then(playPet),
  checkUpdates: () => void showPet().then(() => checkForUpdate(true)),
  feedback: () => void openFeedback(),
}

function trayState(): TrayState {
  return {
    visible,
    petId: settings.petId,
    pets: pets.map(({ id, name }) => ({ id, name })),
    muted: settings.muted,
  }
}

function persona(): Persona {
  return { petName: settings.petName || loaded?.config.name || 'Buddy', ownerName: settings.ownerName }
}

/** Wandering is paused while the pet is talking, so the bubble never gets left behind. */
function machineOptions(): MachineOptions {
  return { wandering: settings.wandering && !currentPrompt, sleepAfterMs: settings.sleepAfterMin * 60_000 }
}

// ---------- boot / settings ----------

async function boot(): Promise<void> {
  settings = await loadSettings()
  renderer = new PetRenderer(spriteEl.value!, fxEl.value!)
  audio = new PetAudio()
  petWindow = new PetWindow()
  walker = new Walker(petWindow)
  bubble = new BubbleWindow(petWindow, () => window.devicePixelRatio || 1)
  bubble.onChoice = onChoice
  toast = new ToastWindow(petWindow, () => window.devicePixelRatio || 1)
  toast.onChoice = onToastChoice
  presence = new Presence((awayMs) => void onReturn(awayMs), WELCOME_BACK_MIN_AWAY_MS)
  renderer.onFinish = () => machine.animationFinished()
  machine = new PetStateMachine({ onEnter: handleEnter }, machineOptions())
  clickThrough = new ClickThrough((x, y) => renderer.hitTest(x, y), handleHit)
  gazeTracker = new GazeTracker(onGaze)

  await applySettings(settings, true)
  await petWindow.place(await loadPosition())

  tray = new PetTray(trayActions)
  await tray.init(trayState())

  unlisten.push(
    await onSettingsChanged((next) => {
      queue = queue.then(() => applySettings(next)).catch((e) => console.warn('[settings] apply failed', e))
    }),
    await listen(SHOW_PET_EVENT, () => void showPet()),
    await getCurrentWindow().onScaleChanged(() => void resizeWindow(false)),
    await listen(UPDATE_NOW_EVENT, () => void onUpdateNow()),
  )
  await setVisible(true)

  // First run: ask for the names before the pet says anything. Otherwise greet as usual.
  if (settings.onboarded) scheduleGreeting()
  else await openSettings(true)
}

async function applySettings(next: AppSettings, first = false): Promise<void> {
  const prev = settings
  settings = next
  audio.volume = next.volume
  audio.muted = next.muted
  machine.setOptions(machineOptions())
  const petChanged = first || next.petId !== prev.petId
  // A gender change reloads the sprites so the collar colour updates.
  if (petChanged || next.gender !== prev.gender) await switchPet(next.petId)
  if (petChanged || next.size !== prev.size) await resizeWindow(!first)
  if (next.checkIns !== prev.checkIns) scheduleCheckIn()
  if (next.notifications !== prev.notifications) {
    scheduleOffer()
    if (!next.notifications) closeToast()
  }
  if (next.autoUpdate !== prev.autoUpdate) scheduleUpdateCheck(UPDATE_FIRST_CHECK_MS)
  // The welcome was just completed: now the pet can introduce itself
  if (!prev.onboarded && next.onboarded) scheduleGreeting()
  await tray?.update(trayState())
}

async function switchPet(id: string): Promise<void> {
  const cfg = pets.find((p) => p.id === id) ?? pets[0]
  if (!cfg) {
    console.error('[pets] no pets found in /assets/pets')
    return
  }
  loaded = await loadPet(cfg, settings.gender)
  audio.setPet(loaded)
  if (visible) renderer.play(animFor(machine.state))
}

async function resizeWindow(anchor: boolean): Promise<void> {
  if (!loaded) return
  const scale = SIZE_SCALE[settings.size]
  const w = Math.round(loaded.config.frame.width * scale)
  const h = Math.round(loaded.config.frame.height * scale)
  await petWindow.setLogicalSize(w, h, anchor)
  renderer.resize(w, h)
}

// ---------- show / hide / quit ----------

async function setVisible(next: boolean): Promise<void> {
  if (next === visible) return
  visible = next
  if (next) {
    await petWindow.show()
    renderer.start()
    machine.resume()
    clickThrough.start(POLL_AWAKE_MS)
    scheduleSneeze()
    schedulePant()
    scheduleCheckIn()
    scheduleOffer()
    presence.start()
    scheduleUpdateCheck(UPDATE_FIRST_CHECK_MS)
    lonelyTimer = window.setInterval(lonelyTick, LONELY_TICK_MS)
  } else {
    // Hidden: stop polling, timers and drawing completely.
    clickThrough.stop()
    window.clearTimeout(sneezeTimer)
    window.clearTimeout(pantTimer)
    window.clearTimeout(pantEndTimer)
    setPanting(false)
    window.clearTimeout(checkInTimer)
    window.clearTimeout(offerTimer)
    presence.stop()
    window.clearTimeout(updateTimer)
    closeToast()
    await endTalk()
    walker.stop()
    gazeTracker?.stop()
    window.clearInterval(lickSoundTimer)
    cancelActions()
    machine.pause()
    renderer.stop()
    await petWindow.hide()
    window.clearInterval(lonelyTimer)
    attend()
  }
  await tray?.update(trayState())
}

async function showPet(): Promise<void> {
  if (visible) await petWindow.show()
  else await setVisible(true)
}

async function quit(): Promise<void> {
  await tray?.dispose()
  await invoke('quit_app')
}

function canTalk(): boolean {
  const s = machine.state
  return visible && !currentPrompt && !press && !toast?.isOpen && (s === 'idle' || s === 'sit' || s === 'lick')
}

function scheduleCheckIn(delayMs?: number): void {
  window.clearTimeout(checkInTimer)
  if (!visible || !settings.checkIns) return
  const delay = delayMs ?? CHECKIN_MIN_MS + Math.random() * CHECKIN_SPREAD_MS
  checkInTimer = window.setTimeout(() => {
    if (!settings.onboarded || press || currentPrompt || toast.isOpen || acting) {
      scheduleCheckIn(30_000) // busy: try again soon
      return
    }
    if (machine.state === 'sleep') {
      if (dayPart() === 'night') {
        scheduleCheckIn(60_000) // at night it stays asleep
        return
      }
      machine.touch() // wake the pet so it can ask
      window.setTimeout(() => sayWhenReady(() => randomPrompt(persona())), 1200)
    } else {
      sayWhenReady(() => randomPrompt(persona()))
    }
    scheduleCheckIn()
  }, delay)
}

async function say(prompt: Prompt): Promise<void> {
  currentPrompt = prompt
  machine.setOptions(machineOptions())
  if (prompt.kind !== 'greeting') audio.play('click') // a little bark/purr to get attention
  machine.click() // happy animation
  window.clearTimeout(bubbleTimer)
  bubbleTimer = window.setTimeout(() => void endTalk(), prompt.choices.length > 0 ? BUBBLE_TTL_MS : GREETING_TTL_MS)
  await bubble.open({ text: prompt.text, choices: prompt.choices.map(({ label, reply }) => ({ label, reply })) })
}

/** Speaks as soon as the pet is calm. Waits out short animations, gives up after about 6 s. */
function sayWhenReady(make: () => Prompt, tries = 12): void {
  if (!visible) return
  if (canTalk()) {
    void say(make())
    return
  }
  if (tries > 0) window.setTimeout(() => sayWhenReady(make, tries - 1), 500)
}

function scheduleGreeting(): void {
  window.setTimeout(() => {
    if (canTalk()) void say(greetingPrompt(persona()))
  }, GREETING_DELAY_MS)
}

function onChoice(index: number): void {
  attend()
  const choice = currentPrompt?.choices[index]
  if (!choice) return
  react(choice.react)
  window.clearTimeout(bubbleTimer)
  bubbleTimer = window.setTimeout(() => void endTalk(), REPLY_TTL_MS)
}

async function endTalk(): Promise<void> {
  window.clearTimeout(bubbleTimer)
  currentPrompt = null
  if (machine) machine.setOptions(machineOptions())
  await bubble?.close()
}

function react(r: Reaction): void {
  if (r === 'happy') {
    machine.click()
    audio.play('click')
  } else if (r === 'hearts') {
    renderer.burstHearts()
  } else if (r === 'play') {
    playPet()
  } else if (r === 'feed') {
    feedPet()
  } else if (r === 'update') {
    void applyUpdate()
  }
}

/** Runs `fn` after `ms`, unless the pet was hidden in the meantime. */
function later(ms: number, fn: () => void): void {
  actionTimers.push(
    window.setTimeout(() => {
      if (visible) fn()
    }, ms),
  )
}

function cancelActions(): void {
  for (const t of actionTimers) window.clearTimeout(t)
  actionTimers.length = 0
  acting = false
  renderer?.clearProps()
}

/** Drops a treat, the pet eats it, then hearts. Ignored while another session is running. */
function feedPet(): void {
  if (!visible || acting) return
  acting = true
  attend()
  machine.touch()
  renderer.dropTreat(loaded?.config.treat ?? 'bone')
  later(1150, () => {
    machine.click()
    audio.play('eat')
  })
  later(1500, () => renderer.burstHearts())
  later(2000, () => {
    acting = false
  })
}

/** Every 20-60 minutes, offer feed/play in a notification card. Stops completely when hidden. */
function scheduleOffer(delayMs?: number): void {
  window.clearTimeout(offerTimer)
  if (!visible || !settings.notifications) return
  const delay = delayMs ?? OFFER_MIN_MS + Math.random() * OFFER_SPREAD_MS
  offerTimer = window.setTimeout(() => {
    if (settings.onboarded && !acting && !currentPrompt && !press && !toast.isOpen) {
      void showOffer()
      scheduleOffer()
    } else {
      scheduleOffer(60_000) // busy: try again in a minute
    }
  }, delay)
}

async function showOffer(): Promise<void> {
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => void toast.close(), TOAST_TTL_MS)
  await toast.open(offerPrompt(persona()))
}

/** Asks the release server for a newer version. `manual` (tray) also reports "up to date" and errors. */
async function checkForUpdate(manual = false): Promise<void> {
  if (updating) return
  if (manual && currentPrompt) await endTalk()
  try {
    const update = await findUpdate()
    if (!update) {
      pendingUpdate = null
      if (manual) {
        const v = await getVersion()
        sayWhenReady(() => notePrompt(persona(), `You have the latest version (v${v}).`))
      }
      return
    }
    pendingUpdate = update
    if (!manual && update.version === offeredVersion) return
    sayWhenReady(() => {
      offeredVersion = update.version
      return updatePrompt(persona(), update.version)
    })
  } catch (err) {
    console.warn('[update] check failed', err) // automatic checks fail silently (offline, firewall)
    if (manual) sayWhenReady(() => notePrompt(persona(), 'Could not reach the update server. Please try again later.'))
  }
}

/** First check shortly after launch, then every few hours. Stops completely when hidden or turned off. */
function scheduleUpdateCheck(delayMs = UPDATE_EVERY_MS): void {
  window.clearTimeout(updateTimer)
  if (!visible || !settings.autoUpdate) return
  updateTimer = window.setTimeout(async () => {
    if (settings.onboarded) await checkForUpdate(false)
    // Found one but couldn't ask yet (pet asleep or busy): look again in a few minutes
    const waiting = pendingUpdate !== null && offeredVersion !== pendingUpdate.version
    scheduleUpdateCheck(waiting ? 5 * 60_000 : UPDATE_EVERY_MS)
  }, delayMs)
}

/** Downloads, then installs. The tray icon is removed first so no ghost icon is left when the app closes. */
async function applyUpdate(): Promise<void> {
  const update = pendingUpdate
  if (!update || updating) return
  updating = true
  try {
    await downloadUpdate(update)
    await tray?.dispose()
    await installUpdate(update)
  } catch (err) {
    console.warn('[update] install failed', err)
    updating = false
    tray = new PetTray(trayActions) // put the tray back, since the app keeps running
    await tray.init(trayState()).catch(() => undefined)
    sayWhenReady(() => notePrompt(persona(), 'The update did not work. Please try again later.'))
  }
}

/** "Update now" pressed in Settings. */
async function onUpdateNow(): Promise<void> {
  try {
    pendingUpdate = await findUpdate()
  } catch (err) {
    console.warn('[update] check failed', err)
    return
  }
  await applyUpdate()
}

async function onReturn(awayMs: number): Promise<void> {
  if (!settings.welcomeBack || !settings.onboarded || !visible || acting || press) return
  attend()
  if (currentPrompt) await endTalk()
  machine.touch() // wakes the pet if it was asleep
  audio.play('click')
  window.setTimeout(() => sayWhenReady(() => welcomeBackPrompt(persona(), awayMs)), 1200)
}

function onToastChoice(action: ToastAction): void {
  attend()
  closeToast()
  if (action === 'feed') feedPet()
  else if (action === 'play') playPet()
}

function closeToast(): void {
  window.clearTimeout(toastTimer)
  void toast?.close()
}

/** A bouncing ball while the pet hops and makes its normal click sound. */
function playPet(): void {
  if (!visible || acting) return
  acting = true
  attend()
  machine.touch()
  renderer.bounceBall()
  for (let i = 0; i < 4; i++) {
    later(300 + i * 1000, () => {
      machine.click()
      audio.play('click')
      if (i % 2 === 1) renderer.burstHearts()
    })
  }
  later(4500, () => {
    acting = false
  })
}

/** Right-click on the pet: ask what to do. */
async function openMenu(): Promise<void> {
  if (!visible || acting || press) return
  attend()
  if (currentPrompt) await endTalk()
  machine.touch()
  void say(menuPrompt(persona()))
}

/** Occasional sneeze while the pet is awake and calm. Stops completely when hidden. */
function scheduleSneeze(): void {
  window.clearTimeout(sneezeTimer)
  if (!visible) return
  sneezeTimer = window.setTimeout(() => {
    if (machine.state === 'idle' || machine.state === 'sit') audio.play('sneeze')
    scheduleSneeze()
  }, 45_000 + Math.random() * 90_000)
}

/** The owner paid attention: the pet calms down and the loneliness countdown restarts. */
function attend(): void {
  lonelyMs = 0
  lonelyStage = 0
  cancelCallOut()
}

function cancelCallOut(): void {
  for (const t of callTimers) window.clearTimeout(t)
  callTimers.length = 0
}

/** Plays `kind` `times` times, `gapMs` apart. With `hop`, the pet also jumps on each one. */
function callOut(kind: PetSoundKind, times: number, gapMs: number, hop: boolean): void {
  cancelCallOut()
  for (let i = 0; i < times; i++) {
    callTimers.push(
      window.setTimeout(() => {
        if (!visible || machine.state === 'sleep') return
        if (hop) machine.emote()
        audio.play(kind)
      }, i * gapMs),
    )
  }
}

/** Every few seconds: count awake time without attention and escalate bark, whine, cry. */
function lonelyTick(): void {
  const s = machine.state
  if (!settings.attentionCalls || !settings.onboarded) return
  if (s === 'sleep' || s === 'dangle') return // loneliness only counts while awake
  lonelyMs += LONELY_TICK_MS
  if (currentPrompt || toast?.isOpen || acting || press) return // busy: the stage waits
  if (lonelyStage === 0 && lonelyMs >= LONELY_BARK_MS) {
    lonelyStage = 1
    callOut('attention', 3, 900, true)
  } else if (lonelyStage === 1 && lonelyMs >= LONELY_WHINE_MS) {
    lonelyStage = 2
    callOut('whine', 2, 1800, false)
  } else if (lonelyStage === 2 && lonelyMs >= LONELY_CRY_MS) {
    lonelyStage = 3
    lastCryMs = lonelyMs
    callOut('cry', 1, 0, false)
  } else if (lonelyStage === 3 && lonelyMs - lastCryMs >= LONELY_CRY_REPEAT_MS) {
    lastCryMs = lonelyMs
    callOut('cry', 1, 0, false)
  }
}

function animFor(state: PetState): LoadedAnimation {
  if (panting && loaded?.pantAnimations) return loaded.pantAnimations[state]
  if ((gazeDir[0] !== 0 || gazeDir[1] !== 0) && (state === 'idle' || state === 'sit')) {
    const g = loaded?.gaze[`${state}:${gazeDir[0]},${gazeDir[1]}`]
    if (g) return g
  }
  return loaded!.animations[state]
}

/** The cursor moved to a new direction: turn the eyes without restarting the animation. */
function onGaze(g: Gaze): void {
  gazeDir = g
  const s = machine.state
  if (visible && !panting && (s === 'idle' || s === 'sit')) renderer.swap(animFor(s))
}

function setPanting(on: boolean): void {
  if (panting === on) return
  panting = on
  if (loaded && visible) renderer.play(animFor(machine.state)) // swap sheets now
}

/** Pants for a few seconds, with "heh, heh, heh" at the start and again halfway. */
function startPanting(): void {
  setPanting(true)
  for (const ms of [0, 3500]) {
    window.setTimeout(() => {
      if (panting) audio.play('pant')
    }, ms)
  }
  window.clearTimeout(pantEndTimer)
  pantEndTimer = window.setTimeout(() => setPanting(false), PANT_DURATION_MS)
}

function schedulePant(delayMs?: number): void {
  window.clearTimeout(pantTimer)
  if (!visible) return
  const delay = delayMs ?? PANT_EVERY_MIN_MS + Math.random() * PANT_EVERY_SPREAD_MS
  pantTimer = window.setTimeout(() => {
    if (!loaded?.pantAnimations || panting) {
      schedulePant() // cat, or already panting
      return
    }
    const s = machine.state
    if (s === 'idle' || s === 'sit') {
      startPanting()
      schedulePant()
    } else {
      schedulePant(15_000) // asleep or busy: try again soon
    }
  }, delay)
}

// ---------- state machine hook ----------

function handleEnter(state: PetState): void {
  if (!loaded) return
  renderer.play(animFor(state))
  // Eyes only follow the cursor while calm. Polling stops in every other state.
  if (state === 'idle' || state === 'sit') gazeTracker.start()
  else gazeTracker.stop()
  // Wet lick sound about once a second while licking, nothing otherwise
  window.clearInterval(lickSoundTimer)
  lickSoundTimer = undefined
  if (state === 'lick') {
    audio.play('lick')
    lickSoundTimer = window.setInterval(() => audio.play('lick'), 900)
  }
  if (state === 'walk-left' || state === 'walk-right') {
    const dpr = window.devicePixelRatio || 1
    void walker.start(state === 'walk-left' ? -1 : 1, WALK_SPEED * dpr, () => machine.blocked())
  } else {
    walker.stop()
  }
  // Asleep: poll slowly (still lets you wake the pet by hovering/clicking it).
  clickThrough.setInterval(state === 'sleep' ? POLL_ASLEEP_MS : POLL_AWAKE_MS)
}

// ---------- pointer interactions ----------

function handleHit(hit: boolean): void {
  window.clearTimeout(hoverTimer)
  if (!hit || press) return
  hoverTimer = window.setTimeout(() => {
    attend()
    machine.touch()
    renderer.burstHearts()
  }, HOVER_MS)
}

function onPointerDown(e: PointerEvent): void {
  if (e.button !== 0) return
  attend()
  const el = e.currentTarget as HTMLElement
  el.setPointerCapture(e.pointerId)
  const p: Press = { sx: e.screenX, sy: e.screenY, rect: null, moved: false, held: false }
  press = p
  clickThrough.captureLock = true
  window.clearTimeout(hoverTimer)
  machine.touch()
  void Promise.all([petWindow.getRect(), petWindow.refreshScreens()]).then(([r]) => {
    p.rect = r
  })
  holdTimer = window.setTimeout(() => {
    if (!p.moved) {
      p.held = true
      renderer.burstHearts()
    }
  }, HOLD_MS)
}

function onPointerMove(e: PointerEvent): void {
  const p = press
  if (!p || !p.rect) return
  const dx = e.screenX - p.sx
  const dy = e.screenY - p.sy
  if (!p.moved) {
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    p.moved = true
    window.clearTimeout(holdTimer)
    dragging.value = true
    walker.stop()
    machine.dragStart()
    audio.play('pickup')
    if (currentPrompt) void endTalk() // the bubble can't follow a drag, so dismiss it
  }
  const dpr = window.devicePixelRatio || 1
  petWindow.dragTo(p.rect.x + dx * dpr, p.rect.y + dy * dpr)
}

function endPress(e: PointerEvent, cancelled: boolean): void {
  window.clearTimeout(holdTimer)
  const p = press
  press = null
  clickThrough.captureLock = false
  const el = e.currentTarget as HTMLElement
  if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId)
  if (!p) return
  if (p.moved) {
    dragging.value = false
    machine.dragEnd()
    petWindow.persistSoon()
    return
  }
  if (cancelled || p.held) return
  const now = Date.now()
  recentTaps.push(now)
  while (recentTaps.length > 0 && now - recentTaps[0] > 2500) recentTaps.shift()
  if (recentTaps.length >= 6) {
    // Poked too much: the pet gets annoyed.
    recentTaps.length = 0
    lastClickAt = 0
    machine.click()
    audio.play('growl')
    return
  }
  if (now - lastClickAt < DOUBLE_CLICK_MS) {
    lastClickAt = 0
    machine.doubleClick()
    audio.play('doubleClick')
  } else {
    lastClickAt = now
    machine.click()
    audio.play('click')
  }
}

onMounted(() => {
  boot().catch((err) => console.error('[boot] failed', err))
})

onBeforeUnmount(() => {
  window.clearTimeout(sneezeTimer)
  window.clearTimeout(pantTimer)
  window.clearTimeout(pantEndTimer)
  window.clearTimeout(checkInTimer)
  window.clearTimeout(offerTimer)
  presence?.stop()
  window.clearTimeout(updateTimer)
  closeToast()
  window.clearTimeout(bubbleTimer)
  void bubble?.close()
  clickThrough?.stop()
  walker?.stop()
  gazeTracker?.stop()
  window.clearInterval(lickSoundTimer)
  cancelActions()
  machine?.pause()
  renderer?.stop()
  for (const fn of unlisten) fn()
  window.clearInterval(lonelyTimer)
  cancelCallOut()
})
</script>

<template>
  <div
    class="stage"
    :class="{ dragging }"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="endPress($event, false)"
    @pointercancel="endPress($event, true)"
    @contextmenu.prevent="openMenu"
  >
    <canvas ref="spriteEl" />
    <canvas ref="fxEl" />
  </div>
</template>

<style>
html,
body,
#app {
  margin: 0;
  width: 100%;
  height: 100%;
  background: transparent;
  overflow: hidden;
  user-select: none;
  -webkit-user-select: none;
}
.stage {
  position: relative;
  width: 100%;
  height: 100%;
  cursor: grab;
}
.stage.dragging {
  cursor: grabbing;
}
.stage canvas {
  position: absolute;
  inset: 0;
  display: block;
  pointer-events: none;
}
</style>
