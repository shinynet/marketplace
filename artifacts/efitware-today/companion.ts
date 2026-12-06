// Pure, deterministic behavior of the eFitware Today & Quick-Log companion.
// The page (TodayApp.vue) only renders this state and forwards gestures; every
// account date, retry and conflict rule lives here so Vitest can prove it.

/** Connector display name the page passes to `callTool` (the claude.ai eFitware connector). */
export const EFITWARE_SERVER = 'eFitware'

export const READ_TOOLS = ['get_training_context', 'get_calendar', 'get_workout', 'get_goals', 'get_goal_check_ins'] as const
/** Allow these without per-action approval; anything less degrades the companion to read-only. */
export const WRITE_TOOLS = ['create_workout', 'start_workout', 'log_set', 'log_sets', 'update_workout', 'create_goal_check_in'] as const
export type ReadTool = typeof READ_TOOLS[number]
export type WriteTool = typeof WRITE_TOOLS[number]
export type Tool = ReadTool | WriteTool

/** Calls one eFitware tool and resolves its JSON payload; rejects with the runtime's McpError shape. */
export type ToolCaller = (tool: Tool, input: Record<string, unknown>) => Promise<unknown>
export type KeyFactory = () => string

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined
const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const YMD = /^(\d{4})-(\d{2})-(\d{2})$/
const OBJECT_ID = /^[0-9a-f]{24}$/

// ---------------------------------------------------------------------------
// Account day and week. Only `context.today` is a date source: the desktop
// clock and time zone are never consulted. `todayYmd` is already the calendar
// day in `context.timezone`, so weekday arithmetic on that civil date is exact
// (no instant is converted through any zone).

const parseYmd = (ymd: string): [number, number, number] => {
  const match = YMD.exec(ymd)
  if (!match) throw new Error(`Invalid account date: ${ymd}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}
const civilDay = (ymd: string): number => {
  const [y, m, d] = parseYmd(ymd)
  return Date.UTC(y, m - 1, d) / 86_400_000
}
const fromCivilDay = (day: number): string => new Date(day * 86_400_000).toISOString().slice(0, 10)
/** 0 = Sunday … 6 = Saturday, for the civil date itself. */
const weekdayOf = (ymd: string): number => ((Math.floor(civilDay(ymd)) + 4) % 7 + 7) % 7

export interface AccountDay {
  todayYmd: string
  timezone: string
  /** Monday of the account-local Monday–Sunday week containing `todayYmd`. */
  mondayYmd: string
  isSunday: boolean
  unitSystem: 'metric' | 'imperial'
}

export const accountDay = (todayYmd: string, timezone: string, unitSystem: 'metric' | 'imperial' = 'metric'): AccountDay => {
  const weekday = weekdayOf(todayYmd)
  const sinceMonday = (weekday + 6) % 7
  return { todayYmd, timezone, mondayYmd: fromCivilDay(civilDay(todayYmd) - sinceMonday), isSunday: weekday === 0, unitSystem }
}

export const parseTrainingContext = (payload: unknown): AccountDay => {
  const context = isRecord(payload) && isRecord(payload.context) ? payload.context : undefined
  const today = str(context?.today)
  const timezone = str(context?.timezone)
  if (!today || !YMD.test(today) || !timezone) throw new Error('get_training_context returned no account today/timezone')
  return accountDay(today, timezone, context?.unitSystem === 'imperial' ? 'imperial' : 'metric')
}

// ---------------------------------------------------------------------------
// Today's agenda (get_calendar) and goals (get_goals + bounded check-ins).

export type DisplayStatus = 'planned' | 'in_progress' | 'completed' | 'skipped' | 'abandoned' | 'missed'
export interface AgendaItem {
  id: string
  name: string
  displayStatus: DisplayStatus
  modality?: string
  /** Present once the session exists as a workout. */
  workoutId?: string
  /** Present on a scheduled (possibly unmaterialized) occurrence. */
  scheduleId?: string
}

export const calendarInput = (day: AccountDay) => ({ from: day.todayYmd, to: day.todayYmd, date: day.todayYmd })

export const parseAgenda = (payload: unknown, day: AccountDay): AgendaItem[] => {
  const agenda = isRecord(payload) && isRecord(payload.agenda) ? payload.agenda : undefined
  if (!agenda || agenda.date !== day.todayYmd || !Array.isArray(agenda.items)) return []
  return agenda.items.filter(isRecord).flatMap((item): AgendaItem[] => {
    const id = str(item.id)
    if (!id) return []
    const explicit = str(item.workoutId)
    const workoutId = explicit && OBJECT_ID.test(explicit) ? explicit : OBJECT_ID.test(id) ? id : undefined
    const scheduleId = str(item.scheduleId)
    const status = str(item.displayStatus) ?? str(item.status) ?? 'planned'
    return [{
      id,
      name: str(item.name) ?? 'Workout',
      displayStatus: (['planned', 'in_progress', 'completed', 'skipped', 'abandoned', 'missed'].includes(status) ? status : 'planned') as DisplayStatus,
      ...(str(item.modality) ? { modality: str(item.modality) } : {}),
      ...(workoutId ? { workoutId } : {}),
      ...(scheduleId && OBJECT_ID.test(scheduleId) ? { scheduleId } : {})
    }]
  })
}

export interface Goal { id: string, name: string, targetDate?: string }
export interface GoalWeek extends Goal {
  /** Check-ins dated inside [mondayYmd, todayYmd]. */
  checkInsThisWeek: number
  checkedInThisWeek: boolean
  dueThisWeek: boolean
  dueToday: boolean
}

export const parseGoals = (payload: unknown): { goals: Goal[], total: number } => {
  const data = isRecord(payload) && Array.isArray(payload.data) ? payload.data : []
  const goals = data.filter(isRecord).flatMap((goal): Goal[] => {
    const id = str(goal.id)
    if (!id || goal.status !== 'active') return []
    const targetDate = str(goal.targetDate)
    return [{ id, name: str(goal.name) ?? 'Goal', ...(targetDate ? { targetDate: targetDate.slice(0, 10) } : {}) }]
  })
  const meta = isRecord(payload) && isRecord(payload.meta) ? payload.meta : undefined
  return { goals, total: num(meta?.total) ?? goals.length }
}

export const checkInsInput = (goalId: string, day: AccountDay) => ({ goalId, dateFrom: day.mondayYmd, dateTo: day.todayYmd, limit: 50 })

/** Counts check-ins the bounded read returned that really fall inside this account week. */
export const countWeekCheckIns = (payload: unknown, day: AccountDay): number => {
  const data = isRecord(payload) && Array.isArray(payload.data) ? payload.data : []
  return data.filter(isRecord).filter((entry) => {
    const date = str(entry.date)?.slice(0, 10)
    return date !== undefined && date >= day.mondayYmd && date <= day.todayYmd
  }).length
}

/**
 * Weekly status comes only from the date-bounded check-in read. Anything
 * `get_goals` says about a latest check-in is ignored: a future-dated entry
 * there would otherwise hide that this week has none.
 */
export const goalWeek = (goal: Goal, checkInsThisWeek: number, day: AccountDay): GoalWeek => {
  const checkedInThisWeek = checkInsThisWeek > 0
  return {
    ...goal,
    checkInsThisWeek,
    checkedInThisWeek,
    dueThisWeek: !checkedInThisWeek,
    dueToday: goal.targetDate === day.todayYmd || (day.isSunday && !checkedInThisWeek)
  }
}

// ---------------------------------------------------------------------------
// Workout readback.

export interface LoggedSet {
  id: string
  completed: boolean
  weight?: Measurement
  plannedWeight?: Measurement
  reps?: number
  plannedReps?: { min: number, max: number }
  duration?: number
  plannedDuration?: number
}
export interface Measurement { value: number, unit: string }
export interface WorkoutExercise { weId: string, name: string, loadUnit?: string, sets: LoggedSet[] }
export interface Workout { id: string, title: string, status: string, revision: string, exercises: WorkoutExercise[] }

const measurement = (value: unknown): Measurement | undefined => {
  if (!isRecord(value)) return undefined
  const amount = num(value.value)
  const unit = str(value.unit)
  return amount === undefined || !unit ? undefined : { value: amount, unit }
}

export const parseWorkout = (payload: unknown): Workout => {
  const record = isRecord(payload) && isRecord(payload.workout) ? payload.workout : payload
  if (!isRecord(record)) throw new Error('get_workout returned no workout')
  const id = str(record.id)
  const revision = str(record.revision)
  if (!id || !revision) throw new Error('get_workout returned no workout id/revision')
  const exercises = (Array.isArray(record.exercises) ? record.exercises : []).filter(isRecord).flatMap((exercise): WorkoutExercise[] => {
    const weId = str(exercise.id)
    if (!weId) return []
    const units = isRecord(exercise.resolvedUnits) ? exercise.resolvedUnits : undefined
    const loadUnit = str(units?.load)
    const sets = (Array.isArray(exercise.sets) ? exercise.sets : []).filter(isRecord).flatMap((set): LoggedSet[] => {
      const setId = str(set.id)
      if (!setId) return []
      const planned = isRecord(set.plannedReps) && num(set.plannedReps.min) !== undefined && num(set.plannedReps.max) !== undefined
        ? { min: num(set.plannedReps.min)!, max: num(set.plannedReps.max)! }
        : undefined
      const parsed: LoggedSet = { id: setId, completed: set.completed === true }
      const weight = measurement(set.weight)
      const plannedWeight = measurement(set.plannedWeight)
      if (weight) parsed.weight = weight
      if (plannedWeight) parsed.plannedWeight = plannedWeight
      if (num(set.reps) !== undefined) parsed.reps = num(set.reps)
      if (planned) parsed.plannedReps = planned
      if (num(set.duration) !== undefined) parsed.duration = num(set.duration)
      if (num(set.plannedDuration) !== undefined) parsed.plannedDuration = num(set.plannedDuration)
      return [parsed]
    })
    return [{ weId, name: str(exercise.exerciseName) ?? str(exercise.name) ?? 'Exercise', ...(loadUnit ? { loadUnit } : {}), sets }]
  })
  return { id, title: str(record.title) ?? str(record.name) ?? 'Workout', status: str(record.status) ?? 'planned', revision, exercises }
}

/** The unit a set's load is shown (and therefore sent) in. */
export const displayLoadUnit = (set: LoggedSet, exercise: WorkoutExercise, day: AccountDay): string =>
  set.weight?.unit ?? set.plannedWeight?.unit ?? exercise.loadUnit ?? (day.unitSystem === 'imperial' ? 'lb' : 'kg')

// ---------------------------------------------------------------------------
// Failures. Tool failures reach the page as a rejected call whose `result`
// carries the MCP envelope (`isError`, `structuredContent.error.{code,status}`);
// HTTP status codes never reach the page.

export type FailureKind =
  | 'conflict'
  | 'ambiguous'
  | 'disconnected'
  | 'revoked'
  | 'write_restricted'
  | 'offline'
  | 'unavailable'
  | 'rejected'

export interface Failure { kind: FailureKind, message: string, code?: string }

export const REVISION_CONFLICT = 'MCP_REVISION_CONFLICT'
export const ACCESS_REVOKED = 'MCP_ACCESS_REVOKED'

export const toolError = (error: unknown): { code?: string, status?: number, message?: string } | undefined => {
  const result = isRecord(error) && isRecord(error.result) ? error.result : undefined
  const structured = isRecord(result?.structuredContent) ? result.structuredContent : undefined
  const envelope = isRecord(structured?.error) ? structured.error : undefined
  if (!envelope) return undefined
  return { code: str(envelope.code), status: num(envelope.status), message: str(envelope.message) }
}

const ALLOW_WRITES = `To log from here, allow ${EFITWARE_SERVER}'s write tools without per-action approval in Claude Settings → Connectors.`

export const MESSAGES = {
  offline: 'You are offline. Reconnect to refresh today. Claude Desktop also needs an online sign-in before it can open installed apps.',
  disconnected: `The ${EFITWARE_SERVER} connector is not connected. Add it in Claude Settings → Connectors, then refresh.`,
  revoked: `Your ${EFITWARE_SERVER} sign-in expired or was revoked. Reconnect ${EFITWARE_SERVER} in Claude Settings → Connectors.`,
  unavailable: 'Connectors are not available in this view. Open the companion in Claude Desktop or claude.ai while signed in.',
  writeRestricted: `Read-only: this view cannot save to ${EFITWARE_SERVER}. ${ALLOW_WRITES}`,
  ambiguous: 'The save may or may not have reached eFitware. Retry sends the same request, so it cannot be recorded twice.',
  readUnavailable: 'eFitware did not answer. Refresh to try again.',
  conflict: 'This workout changed elsewhere. Review the latest version below, then confirm to save again.'
} as const

export const classifyFailure = (error: unknown, online = true): Failure => {
  const code = isRecord(error) ? str(error.code) : undefined
  const fallback = isRecord(error) ? str(error.message) : error instanceof Error ? error.message : undefined
  if (!online) return { kind: 'offline', message: MESSAGES.offline, code }
  if (code === 'tool_error') {
    const envelope = toolError(error)
    if (envelope?.code === REVISION_CONFLICT || envelope?.status === 409) return { kind: 'conflict', message: MESSAGES.conflict, code: envelope?.code ?? REVISION_CONFLICT }
    if (envelope?.status !== undefined && envelope.status >= 500) return { kind: 'ambiguous', message: MESSAGES.ambiguous, code: envelope.code }
    // Checked before the generic 403: a revoked grant needs reconnecting, not an approval change.
    if (envelope?.code === ACCESS_REVOKED) return { kind: 'revoked', message: MESSAGES.revoked, code: envelope.code }
    if (envelope?.status === 401) return { kind: 'revoked', message: MESSAGES.revoked, code: envelope.code }
    if (envelope?.status === 403) return { kind: 'write_restricted', message: MESSAGES.writeRestricted, code: envelope.code }
    return { kind: 'rejected', message: envelope?.message ?? fallback ?? 'eFitware rejected the request.', code: envelope?.code }
  }
  switch (code) {
    case 'server_unavailable':
    case 'upstream_error':
    case 'cancelled':
    case 'response_too_large':
    case 'rate_limited':
      return { kind: 'ambiguous', message: MESSAGES.ambiguous, code }
    case 'needs_reauth':
      return { kind: 'revoked', message: MESSAGES.revoked, code }
    case 'server_not_connected':
    case 'server_not_found':
    case 'selection_required':
      return { kind: 'disconnected', message: MESSAGES.disconnected, code }
    case 'not_in_manifest':
    case 'blocked_by_policy':
    case 'approval_required':
    case 'consent_required':
      return { kind: 'write_restricted', message: MESSAGES.writeRestricted, code }
    case 'not_granted':
    case 'capability_disabled':
    case 'capability_removed':
      return { kind: 'unavailable', message: MESSAGES.unavailable, code }
  }
  // A network-level throw without a runtime code is a lost response: outcome unknown.
  if (error instanceof TypeError) return { kind: 'ambiguous', message: MESSAGES.ambiguous }
  return { kind: 'rejected', message: fallback ?? 'Something went wrong talking to eFitware.', code }
}

/** A read has no outcome to doubt: an unanswered read just needs another refresh. */
export const readFailure = (error: unknown, online = true): Failure => {
  const failure = classifyFailure(error, online)
  return failure.kind === 'ambiguous' ? { ...failure, message: MESSAGES.readUnavailable } : failure
}

/** Failures that mean the write tools are not usable here: keep reading, stop offering writes. */
export const restrictsWrites = (failure: Failure) => failure.kind === 'write_restricted'

/** Read-only hint naming exactly which write tools are missing; `undefined` when all six are callable. */
export const readOnlyHintFor = (missing: readonly WriteTool[]): string | undefined => missing.length === 0
  ? undefined
  : `Read-only: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not available. ${ALLOW_WRITES}`

/** Write tools missing from the connector's listed tools (empty when all six are callable). */
export const missingWriteTools = (listed: readonly string[] | undefined): WriteTool[] =>
  listed === undefined ? [...WRITE_TOOLS] : WRITE_TOOLS.filter(tool => !listed.includes(tool))

// ---------------------------------------------------------------------------
// Loading today.

export interface Section<T> { data?: T, failure?: Failure }
export interface TodayState {
  day?: AccountDay
  agenda: Section<AgendaItem[]>
  goals: Section<GoalWeek[]>
  /** Page-level failure when the account day itself could not be read. */
  failure?: Failure
}

const loadGoals = async (call: ToolCaller, day: AccountDay): Promise<GoalWeek[]> => {
  const goals: Goal[] = []
  for (let page = 1; page <= 20; page++) {
    const parsed = parseGoals(await call('get_goals', { status: 'active', limit: 50, page, today: day.todayYmd }))
    goals.push(...parsed.goals)
    if (parsed.goals.length === 0 || page * 50 >= parsed.total) break
  }
  return Promise.all(goals.map(async goal =>
    goalWeek(goal, countWeekCheckIns(await call('get_goal_check_ins', checkInsInput(goal.id, day)), day), day)))
}

/** Reads the account day first, then today's agenda and this week's goals from it. */
export const loadToday = async (call: ToolCaller, online = true): Promise<TodayState> => {
  let day: AccountDay
  try {
    day = parseTrainingContext(await call('get_training_context', {}))
  } catch (error) {
    return { agenda: {}, goals: {}, failure: readFailure(error, online) }
  }
  const [agenda, goals] = await Promise.all([
    call('get_calendar', calendarInput(day)).then(payload => ({ data: parseAgenda(payload, day) }), (error: unknown) => ({ failure: readFailure(error, online) })),
    loadGoals(call, day).then(data => ({ data }), (error: unknown) => ({ failure: readFailure(error, online) }))
  ])
  return { day, agenda, goals }
}

export const readWorkout = async (call: ToolCaller, workoutId: string) => parseWorkout(await call('get_workout', { workoutId }))

// ---------------------------------------------------------------------------
// Writes. One intent = one idempotencyKey. A lost/5xx response is retried only
// with the identical request; a revision conflict stops, re-reads, and only an
// explicit confirmation produces a new request with a new key and revision.

export interface WriteRequest { tool: WriteTool, input: Record<string, unknown> }

export type WriteOutcome =
  | { status: 'saved', payload: unknown, workout?: Workout }
  | { status: 'ambiguous', request: WriteRequest, failure: Failure }
  | { status: 'conflict', request: WriteRequest, failure: Failure, fresh?: Workout, freshFailure?: Failure }
  | { status: 'failed', request: WriteRequest, failure: Failure }

const workoutIdOf = (request: WriteRequest) => str(request.input.workoutId)

/**
 * Sends `request` exactly as given. Callers retry an ambiguous outcome by
 * passing the returned `request` back unchanged; this function never mints a
 * key or touches `expectedRevision`.
 */
export const performWrite = async (call: ToolCaller, request: WriteRequest, online = true): Promise<WriteOutcome> => {
  let payload: unknown
  try {
    payload = await call(request.tool, request.input)
  } catch (error) {
    const failure = classifyFailure(error, online)
    if (failure.kind === 'ambiguous' || failure.kind === 'offline') return { status: 'ambiguous', request, failure }
    if (failure.kind !== 'conflict') return { status: 'failed', request, failure }
    const workoutId = workoutIdOf(request)
    if (!workoutId) return { status: 'conflict', request, failure }
    try {
      return { status: 'conflict', request, failure, fresh: await readWorkout(call, workoutId) }
    } catch (readError) {
      return { status: 'conflict', request, failure, freshFailure: readFailure(readError, online) }
    }
  }
  const workoutId = workoutIdOf(request)
  if (!workoutId) return { status: 'saved', payload }
  // Read back so the next save always carries the latest revision.
  try {
    return { status: 'saved', payload, workout: await readWorkout(call, workoutId) }
  } catch {
    return { status: 'saved', payload }
  }
}

export interface ConflictRow { label: string, mine: string, server: string }

const describeValues = (values: Record<string, unknown>): string => {
  const weight = measurement(values.weight)
  const parts = [
    weight ? `${weight.value} ${weight.unit}` : undefined,
    num(values.reps) !== undefined ? `× ${num(values.reps)}` : undefined,
    num(values.duration) !== undefined ? `${num(values.duration)} s` : undefined
  ].filter((part): part is string => part !== undefined)
  return parts.length > 0 ? parts.join(' ') : '—'
}

/**
 * The pending edit next to what the server holds now, per affected set, so the
 * user decides with both in view. Root-level writes compare the workout status.
 */
export const conflictComparison = (request: WriteRequest, fresh: Workout): ConflictRow[] => {
  if (request.tool === 'update_workout' || request.tool === 'start_workout') {
    const patch = isRecord(request.input.patch) ? request.input.patch : {}
    return [{ label: 'Workout status', mine: str(patch.status) ?? (request.tool === 'start_workout' ? 'start' : '—'), server: fresh.status }]
  }
  const entries = request.tool === 'log_sets' && Array.isArray(request.input.entries)
    ? request.input.entries.filter(isRecord)
    : request.tool === 'log_set' ? [request.input] : []
  return entries.flatMap((entry): ConflictRow[] => {
    const exercise = fresh.exercises.find(candidate => candidate.weId === entry.weId)
    const index = exercise?.sets.findIndex(set => set.id === entry.setId) ?? -1
    const set = index >= 0 ? exercise?.sets[index] : undefined
    const label = set && exercise ? `${exercise.name} set ${index + 1}` : exercise ? `${exercise.name} set` : 'Set'
    const server = set
      ? `${describeValues({ weight: set.weight ?? set.plannedWeight, reps: set.reps ?? set.plannedReps?.max, duration: set.duration ?? set.plannedDuration })} (${set.completed ? 'logged' : 'not logged'})`
      : 'removed from the workout'
    return [{ label, mine: `${describeValues(isRecord(entry.set) ? entry.set : {})} (logged)`, server }]
  })
}

/** After the user confirms against the fresh workout: same change, NEW key, NEW revision. */
export const confirmAfterConflict = (request: WriteRequest, fresh: Workout, newKey: KeyFactory): WriteRequest => ({
  tool: request.tool,
  input: { ...request.input, idempotencyKey: newKey(), expectedRevision: fresh.revision }
})

export interface QuickLogValues { weight?: Measurement, reps?: number, duration?: number }

/** A completed set: without `completed: true` it would only be a draft and would not start the session. */
const loggedSet = (values: QuickLogValues): Record<string, unknown> => ({
  ...(values.weight ? { weight: { value: values.weight.value, unit: values.weight.unit } } : {}),
  ...(values.reps !== undefined ? { reps: values.reps } : {}),
  ...(values.duration !== undefined ? { duration: values.duration } : {}),
  completed: true
})

export const logSetRequest = (workout: Workout, weId: string, setId: string, values: QuickLogValues, key: KeyFactory): WriteRequest => ({
  tool: 'log_set',
  input: { workoutId: workout.id, weId, setId, set: loggedSet(values), idempotencyKey: key(), expectedRevision: workout.revision }
})

export const logSetsRequest = (workout: Workout, entries: { weId: string, setId: string, values: QuickLogValues }[], key: KeyFactory): WriteRequest => ({
  tool: 'log_sets',
  input: {
    workoutId: workout.id,
    entries: entries.map(entry => ({ weId: entry.weId, setId: entry.setId, set: loggedSet(entry.values) })),
    idempotencyKey: key(),
    expectedRevision: workout.revision
  }
})

export const startWorkoutRequest = (workout: Workout, key: KeyFactory): WriteRequest => ({
  tool: 'start_workout',
  input: { workoutId: workout.id, idempotencyKey: key(), expectedRevision: workout.revision }
})

/** Only built from the explicit Finish action; nothing in the companion finishes a workout automatically. */
export const finishWorkoutRequest = (workout: Workout, key: KeyFactory): WriteRequest => ({
  tool: 'update_workout',
  input: { workoutId: workout.id, patch: { status: 'completed' }, idempotencyKey: key(), expectedRevision: workout.revision }
})

export const checkInRequest = (goal: Goal, day: AccountDay, key: KeyFactory, note?: string): WriteRequest => ({
  tool: 'create_goal_check_in',
  input: { goalId: goal.id, date: day.todayYmd, idempotencyKey: key(), ...(note ? { note } : {}) }
})

/** Pre-fills the Quick-Log form from what was logged or planned, in the displayed unit. */
export const defaultValues = (set: LoggedSet, exercise: WorkoutExercise, day: AccountDay): QuickLogValues => {
  const weight = set.weight ?? set.plannedWeight
  const unit = displayLoadUnit(set, exercise, day)
  return {
    ...(weight ? { weight: { value: Math.round(weight.value * 100) / 100, unit } } : {}),
    ...(set.reps !== undefined ? { reps: set.reps } : set.plannedReps ? { reps: set.plannedReps.max } : {}),
    ...(set.duration !== undefined ? { duration: set.duration } : set.plannedDuration !== undefined ? { duration: set.plannedDuration } : {})
  }
}

// ---------------------------------------------------------------------------
// Materializing a scheduled occurrence. The key is minted once per intent and
// kept by the caller across retries of the same occurrence.

export type MaterializeOutcome =
  | { status: 'ready', workout: Workout }
  | { status: 'ambiguous', request: WriteRequest, failure: Failure }
  | { status: 'failed', request: WriteRequest, failure: Failure }

export const materializeRequest = (item: AgendaItem, day: AccountDay, key: string): WriteRequest => {
  if (!item.scheduleId) throw new Error('Only a scheduled occurrence can be materialized')
  return { tool: 'create_workout', input: { scheduleId: item.scheduleId, date: day.todayYmd, idempotencyKey: key } }
}

export const materialize = async (call: ToolCaller, request: WriteRequest, online = true): Promise<MaterializeOutcome> => {
  let payload: unknown
  try {
    payload = await call(request.tool, request.input)
  } catch (error) {
    const failure = classifyFailure(error, online)
    return failure.kind === 'ambiguous' || failure.kind === 'offline' ? { status: 'ambiguous', request, failure } : { status: 'failed', request, failure }
  }
  const created = isRecord(payload) && isRecord(payload.workout) ? payload.workout : payload
  const workoutId = isRecord(created) ? str(created.id) : undefined
  if (!workoutId) return { status: 'failed', request, failure: { kind: 'rejected', message: 'eFitware created the workout but returned no id. Refresh today.' } }
  try {
    return { status: 'ready', workout: await readWorkout(call, workoutId) }
  } catch (error) {
    return { status: 'failed', request, failure: readFailure(error, online) }
  }
}

/** Reminder copy for planned sessions still untouched today (one per account day). */
export const reminderFor = (day: AccountDay, agenda: AgendaItem[]): string | undefined => {
  const planned = agenda.filter(item => item.displayStatus === 'planned')
  if (planned.length === 0) return undefined
  const names = planned.map(item => item.name).join(', ')
  return `Today (${day.todayYmd}): ${names}`.slice(0, 300)
}
