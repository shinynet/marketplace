<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import {
  MESSAGES, checkInRequest, confirmAfterConflict, conflictComparison, defaultValues, displayLoadUnit, finishWorkoutRequest, logSetRequest,
  logSetsRequest, loadToday, materialize, materializeRequest, missingWriteTools, performWrite, readWorkout, reminderFor,
  readOnlyHintFor, restrictsWrites, startWorkoutRequest, readFailure,
  type AgendaItem, type Failure, type GoalWeek, type LoggedSet, type QuickLogValues, type TodayState, type Workout,
  type WorkoutExercise, type WriteOutcome, type WriteRequest
} from './companion.ts'
import type { DesktopPermissionState, Runtime } from './runtime.d.ts'

const props = defineProps<{ runtime: Runtime }>()

type Pending =
  | { label: string, outcome: Extract<WriteOutcome, { status: 'ambiguous' | 'conflict' }> }
  | { label: string, item: AgendaItem, request: WriteRequest, failure: Failure }

const state = ref<TodayState>()
const loading = ref(false)
const busy = ref(false)
const readOnlyHint = ref<string>()
const active = ref<Workout>()
// Shallow: the retained request must be resent exactly as sent, never as a reactive proxy.
const pending = shallowRef<Pending>()
const notice = ref<string>()
const forms = reactive<Record<string, { weight?: number, reps?: number, duration?: number }>>({})
/** One create_workout key per occurrence, kept across retries until it succeeds. */
const materializeKeys = new Map<string, WriteRequest>()
const desktopPermissions = ref<Record<'menu-bar' | 'notifications', DesktopPermissionState>>()
const installState = ref<'available' | 'installed' | 'unavailable'>()
let remindedDay: string | undefined

const newKey = () => crypto.randomUUID()
const online = () => navigator.onLine
const day = computed(() => state.value?.day)
/**
 * Ordinary write controls stay off while a lost-response retry or a conflict is
 * unresolved: the user either retries the retained request, confirms against the
 * latest version, or dismisses. Nothing else can mint a second key meanwhile.
 * They also stay off during any refresh, including the readback after a dismissal,
 * so the user sees whether a lost save landed before a new save is possible.
 */
const canWrite = computed(() => !readOnlyHint.value && !busy.value && !loading.value && !pending.value && !!props.runtime.call)
const conflictRows = computed(() => {
  const current = pending.value
  return current && !('item' in current) && current.outcome.status === 'conflict' && current.outcome.fresh
    ? conflictComparison(current.outcome.request, current.outcome.fresh)
    : []
})
const statusLabel: Record<string, string> = {
  planned: 'Planned', in_progress: 'In progress', completed: 'Completed', skipped: 'Skipped', abandoned: 'Abandoned', missed: 'Missed'
}

const restrictWrites = (failure: Failure) => {
  readOnlyHint.value = failure.message
}

const refreshTools = async () => {
  const listed = await props.runtime.listedTools().catch(() => undefined)
  // Unlisted means "unknown": keep writes available and degrade on the first refusal instead.
  if (listed === undefined) return
  readOnlyHint.value = readOnlyHintFor(missingWriteTools(listed))
}

const refresh = async () => {
  const call = props.runtime.call
  if (!call || loading.value) return
  loading.value = true
  notice.value = undefined
  try {
    const [next] = await Promise.all([loadToday(call, online()), refreshTools()])
    state.value = next
    if (active.value) {
      try {
        active.value = await readWorkout(call, active.value.id)
      } catch (error) {
        notice.value = readFailure(error, online()).message
      }
    }
    await updateDesktop()
  } finally {
    loading.value = false
  }
}

// ----- Writes -------------------------------------------------------------

const applyOutcome = async (label: string, outcome: WriteOutcome) => {
  if (outcome.status === 'saved') {
    pending.value = undefined
    if (outcome.workout) active.value = outcome.workout
    await refresh()
    notice.value = `${label}: saved.`
    return
  }
  if (outcome.status === 'failed') {
    pending.value = undefined
    if (restrictsWrites(outcome.failure)) restrictWrites(outcome.failure)
    notice.value = outcome.failure.message
    return
  }
  if (outcome.status === 'conflict' && outcome.fresh) {
    // Show what the server holds now; the user's edit lives only in the pending request.
    seedForms(outcome.fresh, true)
    active.value = outcome.fresh
  }
  pending.value = { label, outcome }
}

const write = async (label: string, request: WriteRequest) => {
  const call = props.runtime.call
  if (!call) return
  busy.value = true
  try {
    await applyOutcome(label, await performWrite(call, request, online()))
  } finally {
    busy.value = false
  }
}

/** Ambiguous outcome: the identical request (same idempotencyKey and expectedRevision). */
const retryPending = async () => {
  const current = pending.value
  if (!current) return
  if ('item' in current) return startItem(current.item)
  if (current.outcome.status === 'ambiguous') await write(current.label, current.outcome.request)
}

/** Conflict: only after the user reviewed the fresh workout. New key, new revision. */
const confirmPending = async () => {
  const current = pending.value
  if (!current || 'item' in current || current.outcome.status !== 'conflict' || !current.outcome.fresh) return
  await write(current.label, confirmAfterConflict(current.outcome.request, current.outcome.fresh, newKey))
}

/** Drops the pending request and re-reads, so the user sees whether a lost save landed. */
const dismissPending = async () => {
  const current = pending.value
  if (current && 'item' in current) materializeKeys.delete(current.item.id)
  pending.value = undefined
  await refresh()
}

// ----- Agenda ------------------------------------------------------------

const openItem = async (item: AgendaItem) => {
  const call = props.runtime.call
  if (!call || !item.workoutId) return
  busy.value = true
  try {
    active.value = await readWorkout(call, item.workoutId)
  } catch (error) {
    notice.value = readFailure(error, online()).message
  } finally {
    busy.value = false
  }
}

/** Materializes a scheduled occurrence that has no workout yet, then reads it back. */
const startItem = async (item: AgendaItem) => {
  const call = props.runtime.call
  if (!call || !day.value) return
  const request = materializeKeys.get(item.id) ?? materializeRequest(item, day.value, newKey())
  materializeKeys.set(item.id, request)
  busy.value = true
  try {
    const outcome = await materialize(call, request, online())
    if (outcome.status === 'ready') {
      materializeKeys.delete(item.id)
      pending.value = undefined
      active.value = outcome.workout
      await refresh()
    } else if (outcome.status === 'ambiguous') {
      pending.value = { label: `Create ${item.name}`, item, request, failure: outcome.failure }
    } else {
      materializeKeys.delete(item.id)
      pending.value = undefined
      if (restrictsWrites(outcome.failure)) restrictWrites(outcome.failure)
      notice.value = outcome.failure.message
    }
  } finally {
    busy.value = false
  }
}

// ----- Quick-Log ---------------------------------------------------------

const formKey = (exercise: WorkoutExercise, set: LoggedSet) => `${exercise.weId}/${set.id}`
const formFor = (exercise: WorkoutExercise, set: LoggedSet) => forms[formKey(exercise, set)] ?? {}
/** Seeds open sets' forms from server values; `overwrite` replaces edits (after a conflict). */
const seedForms = (workout: Workout, overwrite = false) => {
  if (!day.value) return
  for (const exercise of workout.exercises) {
    for (const set of exercise.sets) {
      const key = formKey(exercise, set)
      if ((forms[key] && !overwrite) || set.completed) continue
      const defaults = defaultValues(set, exercise, day.value)
      forms[key] = { weight: defaults.weight?.value, reps: defaults.reps, duration: defaults.duration }
    }
  }
}
// Ordinary readbacks keep the user's unsent edits.
watch(active, (workout) => { if (workout) seedForms(workout) })
const tracksWeight = (set: LoggedSet) => set.weight !== undefined || set.plannedWeight !== undefined
const tracksReps = (set: LoggedSet) => set.reps !== undefined || set.plannedReps !== undefined
const tracksDuration = (set: LoggedSet) => set.duration !== undefined || set.plannedDuration !== undefined
const valuesFor = (exercise: WorkoutExercise, set: LoggedSet): QuickLogValues => {
  const form = formFor(exercise, set)
  const values: QuickLogValues = {}
  if (day.value && tracksWeight(set) && typeof form.weight === 'number') values.weight = { value: form.weight, unit: displayLoadUnit(set, exercise, day.value) }
  if (tracksReps(set) && typeof form.reps === 'number') values.reps = form.reps
  if (tracksDuration(set) && typeof form.duration === 'number') values.duration = form.duration
  return values
}

const logOne = (exercise: WorkoutExercise, set: LoggedSet, index: number) => {
  if (active.value) void write(`${exercise.name} set ${index + 1}`, logSetRequest(active.value, exercise.weId, set.id, valuesFor(exercise, set), newKey))
}
const logRemaining = (exercise: WorkoutExercise) => {
  const remaining = exercise.sets.filter(set => !set.completed)
  if (active.value && remaining.length > 0) {
    void write(`${exercise.name} remaining sets`, logSetsRequest(active.value, remaining.map(set => ({ weId: exercise.weId, setId: set.id, values: valuesFor(exercise, set) })), newKey))
  }
}
const start = () => { if (active.value) void write('Start workout', startWorkoutRequest(active.value, newKey)) }
const finish = () => { if (active.value) void write('Finish workout', finishWorkoutRequest(active.value, newKey)) }
const checkIn = (goal: GoalWeek) => { if (day.value) void write(`Check in: ${goal.name}`, checkInRequest(goal, day.value, newKey)) }

// ----- Desktop: menu bar item + reminder notifications (never full access) --------

const updateDesktop = async () => {
  const desktop = props.runtime.desktop
  installState.value = await desktop?.install?.state().catch(() => undefined)
  const permissions = desktop?.permissions
  if (!permissions) return
  const [menuBar, notifications] = await Promise.all([
    permissions.state('menu-bar').catch((): DesktopPermissionState => 'unavailable'),
    permissions.state('notifications').catch((): DesktopPermissionState => 'unavailable')
  ])
  desktopPermissions.value = { 'menu-bar': menuBar, notifications }
  const agenda = state.value?.agenda.data ?? []
  const planned = agenda.filter(item => item.displayStatus === 'planned' || item.displayStatus === 'in_progress').length
  if (menuBar === 'granted') {
    await desktop.tray?.set({
      title: planned > 0 ? `eFitware · ${planned}` : 'eFitware',
      toolTip: day.value ? `Today ${day.value.todayYmd}: ${planned} to train` : 'eFitware Today',
      menu: [
        { label: 'Open Today', click: () => { void desktop.window?.show() } },
        { label: 'Refresh', click: () => { void refresh() } }
      ]
    }).catch(() => undefined)
  }
  const reminder = day.value ? reminderFor(day.value, agenda) : undefined
  if (notifications === 'granted' && reminder && day.value && remindedDay !== day.value.todayYmd) {
    remindedDay = day.value.todayYmd
    await desktop.notification?.show({ body: reminder }).catch(() => undefined)
  }
}

const enableDesktop = async () => {
  await props.runtime.desktop?.permissions?.request(['menu-bar', 'notifications']).catch(() => undefined)
  await updateDesktop()
}
const manageDesktop = () => { void props.runtime.desktop?.permissions?.manage().catch(() => undefined) }
const installApp = () => {
  const install = props.runtime.desktop?.install
  if (!install) return
  void (installState.value === 'installed' && install.open ? install.open() : install.request()).catch(() => undefined)
}
const desktopPrompt = computed(() => Object.values(desktopPermissions.value ?? {}).includes('prompt'))
const desktopDenied = computed(() => Object.values(desktopPermissions.value ?? {}).includes('denied'))

// ----- Lifecycle ---------------------------------------------------------

const offline = ref(!navigator.onLine)
const onOnline = () => { offline.value = false; void refresh() }
const onOffline = () => { offline.value = true }
const onVisible = () => { if (document.visibilityState === 'visible') void refresh() }
let timer: ReturnType<typeof setInterval> | undefined

watch(() => props.runtime.call, (call) => { if (call) void refresh() }, { immediate: true })
watch(() => props.runtime.desktop, () => { void updateDesktop() })
onMounted(() => {
  window.addEventListener('online', onOnline)
  window.addEventListener('offline', onOffline)
  document.addEventListener('visibilitychange', onVisible)
  // Picks up a new account day; the date itself always comes from get_training_context.
  timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh() }, 5 * 60_000)
})
onBeforeUnmount(() => {
  window.removeEventListener('online', onOnline)
  window.removeEventListener('offline', onOffline)
  document.removeEventListener('visibilitychange', onVisible)
  if (timer) clearInterval(timer)
})
</script>

<template>
  <main class="today">
    <header class="masthead">
      <div>
        <p class="eyebrow">
          eFitware
        </p>
        <h1>Today</h1>
        <p
          v-if="day"
          class="meta"
        >
          {{ day.todayYmd }} · {{ day.timezone }}
        </p>
      </div>
      <button
        type="button"
        class="ghost"
        :disabled="loading || !runtime.call"
        @click="refresh"
      >
        {{ loading ? 'Refreshing…' : 'Refresh' }}
      </button>
    </header>

    <p
      v-if="offline"
      class="banner warn"
      role="status"
    >
      {{ MESSAGES.offline }}
    </p>
    <p
      v-if="runtime.call === null"
      class="banner warn"
      role="status"
    >
      {{ MESSAGES.unavailable }}
    </p>
    <p
      v-else-if="runtime.call === undefined"
      class="banner"
      role="status"
    >
      Connecting to eFitware…
    </p>
    <p
      v-if="state?.failure"
      class="banner warn"
      role="alert"
    >
      {{ state.failure.message }}
    </p>
    <p
      v-if="readOnlyHint"
      class="banner"
      role="status"
    >
      {{ readOnlyHint }}
    </p>
    <p
      v-if="notice"
      class="banner"
      role="status"
    >
      {{ notice }}
    </p>

    <section
      v-if="pending"
      class="panel attention"
      aria-live="polite"
    >
      <h2>{{ pending.label }}</h2>
      <template v-if="'item' in pending">
        <p>{{ pending.failure.message }}</p>
        <div class="actions">
          <button
            type="button"
            :disabled="busy"
            @click="retryPending"
          >
            Retry
          </button>
          <button
            type="button"
            class="ghost"
            :disabled="busy"
            @click="dismissPending"
          >
            Dismiss and refresh
          </button>
        </div>
      </template>
      <template v-else-if="pending.outcome.status === 'ambiguous'">
        <p>{{ pending.outcome.failure.message }}</p>
        <div class="actions">
          <button
            type="button"
            :disabled="busy"
            @click="retryPending"
          >
            Retry
          </button>
          <button
            type="button"
            class="ghost"
            :disabled="busy"
            @click="dismissPending"
          >
            Dismiss and refresh
          </button>
        </div>
      </template>
      <template v-else>
        <p>{{ pending.outcome.failure.message }}</p>
        <p v-if="pending.outcome.freshFailure">
          {{ pending.outcome.freshFailure.message }}
        </p>
        <table
          v-if="conflictRows.length"
          class="compare"
        >
          <thead>
            <tr>
              <th scope="col">
                <span class="sr-only">Item</span>
              </th>
              <th scope="col">
                Your change
              </th>
              <th scope="col">
                Latest in eFitware
              </th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="row in conflictRows"
              :key="row.label"
            >
              <th scope="row">
                {{ row.label }}
              </th>
              <td>{{ row.mine }}</td>
              <td>{{ row.server }}</td>
            </tr>
          </tbody>
        </table>
        <div class="actions">
          <button
            type="button"
            :disabled="busy || !pending.outcome.fresh"
            @click="confirmPending"
          >
            Save again on latest version
          </button>
          <button
            type="button"
            class="ghost"
            :disabled="busy"
            @click="dismissPending"
          >
            Keep eFitware's values
          </button>
        </div>
      </template>
    </section>

    <section
      class="panel"
      aria-labelledby="agenda-heading"
    >
      <h2 id="agenda-heading">
        Training today
      </h2>
      <p
        v-if="state?.agenda.failure"
        class="muted"
      >
        {{ state.agenda.failure.message }}
      </p>
      <p
        v-else-if="state?.agenda.data?.length === 0"
        class="muted"
      >
        Nothing scheduled today.
      </p>
      <ul class="rows">
        <li
          v-for="item in state?.agenda.data ?? []"
          :key="item.id"
        >
          <div>
            <strong>{{ item.name }}</strong>
            <span
              class="chip"
              :data-status="item.displayStatus"
            >{{ statusLabel[item.displayStatus] }}</span>
          </div>
          <button
            v-if="item.workoutId"
            type="button"
            class="ghost"
            :disabled="busy || !!pending"
            @click="openItem(item)"
          >
            Open
          </button>
          <button
            v-else-if="item.scheduleId && item.displayStatus === 'planned'"
            type="button"
            :disabled="!canWrite"
            @click="startItem(item)"
          >
            Prepare to log
          </button>
        </li>
      </ul>
    </section>

    <section
      v-if="active && day"
      class="panel"
      aria-labelledby="workout-heading"
    >
      <div class="split">
        <h2 id="workout-heading">
          {{ active.title }}
        </h2>
        <span
          class="chip"
          :data-status="active.status"
        >{{ statusLabel[active.status] ?? active.status }}</span>
      </div>
      <div
        v-for="exercise in active.exercises"
        :key="exercise.weId"
        class="exercise"
      >
        <div class="split">
          <h3>{{ exercise.name }}</h3>
          <button
            v-if="exercise.sets.some(set => !set.completed)"
            type="button"
            class="ghost"
            :disabled="!canWrite"
            @click="logRemaining(exercise)"
          >
            Log remaining
          </button>
        </div>
        <ol class="sets">
          <li
            v-for="(set, index) in exercise.sets"
            :key="set.id"
            :class="{ done: set.completed }"
          >
            <span class="set-number">{{ index + 1 }}</span>
            <template v-if="set.completed">
              <span>
                <template v-if="set.weight">{{ set.weight.value }} {{ set.weight.unit }}</template>
                <template v-if="set.reps !== undefined"> × {{ set.reps }}</template>
                <template v-if="set.duration !== undefined"> {{ set.duration }} s</template>
              </span>
              <span class="muted">Logged</span>
            </template>
            <template v-else>
              <label v-if="tracksWeight(set)">
                <span class="sr-only">Load ({{ displayLoadUnit(set, exercise, day) }})</span>
                <input
                  v-model.number="formFor(exercise, set).weight"
                  type="number"
                  inputmode="decimal"
                  min="0"
                  step="0.01"
                >
                <span class="unit">{{ displayLoadUnit(set, exercise, day) }}</span>
              </label>
              <label v-if="tracksReps(set)">
                <span class="sr-only">Reps</span>
                <input
                  v-model.number="formFor(exercise, set).reps"
                  type="number"
                  inputmode="numeric"
                  min="0"
                  step="1"
                >
                <span class="unit">reps</span>
              </label>
              <label v-if="tracksDuration(set)">
                <span class="sr-only">Duration (seconds)</span>
                <input
                  v-model.number="formFor(exercise, set).duration"
                  type="number"
                  inputmode="numeric"
                  min="0"
                  step="1"
                >
                <span class="unit">s</span>
              </label>
              <button
                type="button"
                :disabled="!canWrite"
                @click="logOne(exercise, set, index)"
              >
                Log set
              </button>
            </template>
          </li>
        </ol>
      </div>
      <div class="actions">
        <button
          v-if="active.status === 'planned'"
          type="button"
          class="ghost"
          :disabled="!canWrite"
          @click="start"
        >
          Start (refresh plan)
        </button>
        <button
          v-if="active.status !== 'completed'"
          type="button"
          :disabled="!canWrite"
          @click="finish"
        >
          Finish workout
        </button>
      </div>
    </section>

    <section
      class="panel"
      aria-labelledby="goals-heading"
    >
      <h2 id="goals-heading">
        Goals this week
      </h2>
      <p
        v-if="day"
        class="meta"
      >
        {{ day.mondayYmd }} – {{ day.todayYmd }}
      </p>
      <p
        v-if="state?.goals.failure"
        class="muted"
      >
        {{ state.goals.failure.message }}
      </p>
      <p
        v-else-if="state?.goals.data?.length === 0"
        class="muted"
      >
        No active goals.
      </p>
      <ul class="rows">
        <li
          v-for="goal in state?.goals.data ?? []"
          :key="goal.id"
        >
          <div>
            <strong>{{ goal.name }}</strong>
            <span
              v-if="goal.dueToday"
              class="chip"
              data-status="due"
            >Due today</span>
            <span
              v-else-if="goal.dueThisWeek"
              class="chip"
              data-status="planned"
            >Due this week</span>
            <span
              v-else
              class="chip"
              data-status="completed"
            >Checked in this week</span>
          </div>
          <button
            type="button"
            class="ghost"
            :disabled="!canWrite"
            @click="checkIn(goal)"
          >
            Check in
          </button>
        </li>
      </ul>
    </section>

    <footer
      v-if="runtime.desktop"
      class="footer"
    >
      <button
        v-if="!runtime.desktop.permissions && installState && installState !== 'unavailable'"
        type="button"
        class="ghost"
        @click="installApp"
      >
        {{ installState === 'installed' ? 'Open desktop app' : 'Install as desktop app' }}
      </button>
      <button
        v-if="desktopPrompt"
        type="button"
        class="ghost"
        @click="enableDesktop"
      >
        Enable menu bar item &amp; reminders
      </button>
      <button
        v-else-if="desktopDenied"
        type="button"
        class="ghost"
        @click="manageDesktop"
      >
        Menu bar or reminders are off — manage
      </button>
    </footer>
  </main>
</template>
