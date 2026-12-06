import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ACCESS_REVOKED, MESSAGES, READ_TOOLS, REVISION_CONFLICT, WRITE_TOOLS, accountDay, checkInRequest, classifyFailure, confirmAfterConflict,
  finishWorkoutRequest, loadToday, logSetRequest, logSetsRequest, materialize, materializeRequest, missingWriteTools,
  conflictComparison, performWrite, readOnlyHintFor, readWorkout, restrictsWrites, startWorkoutRequest,
  type Tool, type ToolCaller, type Workout
} from './companion.ts'

type Handler = (input: Record<string, unknown>) => unknown
interface Fake { call: ToolCaller, calls: { tool: Tool, input: Record<string, unknown> }[] }

/** Records every call; each tool answers from a queue (last entry repeats), thrown values reject. */
const fakeConnector = (handlers: Partial<Record<Tool, Handler | Handler[]>>): Fake => {
  const calls: Fake['calls'] = []
  const seen = new Map<Tool, number>()
  const call: ToolCaller = async (tool, input) => {
    calls.push({ tool, input: structuredClone(input) })
    const entry = handlers[tool]
    if (!entry) throw new Error(`unexpected ${tool}`)
    const queue = Array.isArray(entry) ? entry : [entry]
    const index = seen.get(tool) ?? 0
    seen.set(tool, index + 1)
    return queue[Math.min(index, queue.length - 1)]!(input)
  }
  return { call, calls }
}
const fail = (error: unknown): Handler => () => { throw error }
const toolError = (code: string, status: number) => ({
  code: 'tool_error',
  message: 'Tool error',
  result: { isError: true, content: [], structuredContent: { error: { code, status, message: code } } }
})
let keys = 0
const key = () => `00000000-0000-4000-8000-${String(++keys).padStart(12, '0')}`
beforeEach(() => { keys = 0 })

const context = (today: string, timezone = 'America/Denver', unitSystem = 'imperial') => () => ({ context: { today, timezone, unitSystem, weekStart: 'sunday', locale: 'en' } })
const workoutPayload = (revision: string, completed = false) => () => ({
  workout: {
    id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    title: 'Upper A',
    status: completed ? 'in_progress' : 'planned',
    revision,
    exercises: [{
      id: 'we-bench',
      exerciseName: 'Bench press',
      resolvedUnits: { load: 'lb' },
      sets: [{ id: 's1', completed, plannedWeight: { value: 185, unit: 'lb' }, plannedReps: { min: 5, max: 5 } }]
    }]
  }
})
const R1 = `workout:1:${'1'.repeat(64)}`
const R2 = `workout:1:${'2'.repeat(64)}`

describe('account day and time zone', () => {
  const originalTz = process.env.TZ
  beforeEach(() => {
    // Desktop: Pacific/Tongatapu (UTC+13), already Monday 2026-12-07 19:30.
    // Account: America/Denver, still Sunday 2026-12-06 23:30, near local midnight.
    process.env.TZ = 'Pacific/Tongatapu'
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-07T06:30:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    process.env.TZ = originalTz
  })

  it('takes agenda, Monday and Sunday "due today" from context.today/context.timezone, never the desktop clock', async () => {
    expect(new Date().getDate()).toBe(7) // the desktop believes it is Monday the 7th
    const goals = { data: [{ id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'Pull-ups', status: 'active' }], meta: { total: 1 } }
    const fake = fakeConnector({
      get_training_context: context('2026-12-06'),
      get_calendar: () => ({ days: [], agenda: { date: '2026-12-06', items: [{ id: 'occ-x', name: 'Lower B', status: 'planned', displayStatus: 'planned', scheduleId: 'cccccccccccccccccccccccc' }] }, goalDays: [] }),
      get_goals: () => goals,
      get_goal_check_ins: () => ({ data: [], meta: { total: 0 } })
    })

    const today = await loadToday(fake.call)

    expect(today.day).toEqual({ todayYmd: '2026-12-06', timezone: 'America/Denver', mondayYmd: '2026-11-30', isSunday: true, unitSystem: 'imperial' })
    expect(fake.calls.find(call => call.tool === 'get_calendar')?.input).toEqual({ from: '2026-12-06', to: '2026-12-06', date: '2026-12-06' })
    expect(fake.calls.find(call => call.tool === 'get_goal_check_ins')?.input).toMatchObject({ goalId: 'bbbbbbbbbbbbbbbbbbbbbbbb', dateFrom: '2026-11-30', dateTo: '2026-12-06' })
    expect(today.agenda.data).toEqual([{ id: 'occ-x', name: 'Lower B', displayStatus: 'planned', scheduleId: 'cccccccccccccccccccccccc' }])
    expect(today.goals.data?.[0]).toMatchObject({ dueThisWeek: true, dueToday: true, checkedInThisWeek: false })
  })

  it('computes the account-local Monday across month and year boundaries', () => {
    expect(accountDay('2027-01-03', 'America/Denver')).toMatchObject({ mondayYmd: '2026-12-28', isSunday: true })
    expect(accountDay('2026-12-07', 'Pacific/Tongatapu')).toMatchObject({ mondayYmd: '2026-12-07', isSunday: false })
    expect(accountDay('2028-03-01', 'Europe/Berlin')).toMatchObject({ mondayYmd: '2028-02-28', isSunday: false })
  })

  it('treats a target date of today as due today on a weekday', async () => {
    const fake = fakeConnector({
      get_training_context: context('2026-12-02'),
      get_calendar: () => ({ agenda: { date: '2026-12-02', items: [] } }),
      get_goals: () => ({ data: [{ id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: '5K', status: 'active', targetDate: '2026-12-02' }], meta: { total: 1 } }),
      get_goal_check_ins: () => ({ data: [{ date: '2026-12-01' }], meta: { total: 1 } })
    })
    expect((await loadToday(fake.call)).goals.data?.[0]).toMatchObject({ checkedInThisWeek: true, dueThisWeek: false, dueToday: true })
  })
})

describe('weekly goal status', () => {
  it('ignores a future-dated latest check-in from get_goals when the bounded week has none', async () => {
    const fake = fakeConnector({
      get_training_context: context('2026-12-03'),
      get_calendar: () => ({ agenda: { date: '2026-12-03', items: [] } }),
      get_goals: () => ({
        data: [{ id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'Bodyweight', status: 'active', checkInCount: 4, latestCheckIn: { date: '2026-12-20', value: '180' } }],
        meta: { total: 1 }
      }),
      // The bounded read is authoritative; a stray out-of-range entry is not counted either.
      get_goal_check_ins: () => ({ data: [{ date: '2026-12-20' }], meta: { total: 1 } })
    })
    const goal = (await loadToday(fake.call)).goals.data?.[0]
    expect(fake.calls.find(call => call.tool === 'get_goal_check_ins')?.input).toMatchObject({ dateFrom: '2026-11-30', dateTo: '2026-12-03' })
    expect(goal).toMatchObject({ checkInsThisWeek: 0, checkedInThisWeek: false, dueThisWeek: true, dueToday: false })
  })
})

describe('materialize, Quick-Log and ambiguous retries', () => {
  const day = accountDay('2026-12-05', 'America/Denver', 'imperial')
  const occurrence = { id: 'occ-1', name: 'Upper A', displayStatus: 'planned' as const, scheduleId: 'cccccccccccccccccccccccc' }

  it('creates the occurrence, reads it back and logs a completed set; a lost response retries the identical request', async () => {
    const fake = fakeConnector({
      create_workout: [fail({ code: 'server_unavailable', message: 'timeout', retryable: true }), () => ({ workout: { id: 'aaaaaaaaaaaaaaaaaaaaaaaa' } })],
      get_workout: [workoutPayload(R1), workoutPayload(R2, true)],
      log_set: [fail(toolError('INTERNAL', 503)), () => ({ ok: true })]
    })

    const create = materializeRequest(occurrence, day, key())
    const lost = await materialize(fake.call, create)
    expect(lost.status).toBe('ambiguous')
    const created = await materialize(fake.call, lost.status === 'ambiguous' ? lost.request : create)
    expect(created.status).toBe('ready')
    const creates = fake.calls.filter(call => call.tool === 'create_workout')
    expect(creates.map(call => call.input)).toEqual([
      { scheduleId: 'cccccccccccccccccccccccc', date: '2026-12-05', idempotencyKey: create.input.idempotencyKey },
      { scheduleId: 'cccccccccccccccccccccccc', date: '2026-12-05', idempotencyKey: create.input.idempotencyKey }
    ])
    expect(fake.calls[2]).toEqual({ tool: 'get_workout', input: { workoutId: 'aaaaaaaaaaaaaaaaaaaaaaaa' } })

    const workout = created.status === 'ready' ? created.workout : undefined as never
    expect(workout.revision).toBe(R1)
    const save = logSetRequest(workout, 'we-bench', 's1', { weight: { value: 187.5, unit: 'lb' }, reps: 5 }, key)
    const first = await performWrite(fake.call, save)
    expect(first.status).toBe('ambiguous')
    const second = await performWrite(fake.call, first.status === 'ambiguous' ? first.request : save)
    expect(second).toMatchObject({ status: 'saved', workout: { revision: R2 } })

    const logs = fake.calls.filter(call => call.tool === 'log_set').map(call => call.input)
    expect(logs).toHaveLength(2)
    expect(logs[0]).toEqual({
      workoutId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      weId: 'we-bench',
      setId: 's1',
      set: { weight: { value: 187.5, unit: 'lb' }, reps: 5, completed: true },
      idempotencyKey: save.input.idempotencyKey,
      expectedRevision: R1
    })
    expect(logs[1]).toEqual(logs[0])
    expect(fake.calls.some(call => call.tool === 'update_workout')).toBe(false)
  })

  it('sends log_sets and start_workout with one key per intent and the latest revision', () => {
    const workout: Workout = { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', title: 'Upper A', status: 'planned', revision: R1, exercises: [] }
    const many = logSetsRequest(workout, [{ weId: 'we-bench', setId: 's1', values: { weight: { value: 85, unit: 'kg' }, reps: 5 } }, { weId: 'we-bench', setId: 's2', values: { reps: 3 } }], key)
    expect(many.input).toEqual({
      workoutId: workout.id,
      entries: [
        { weId: 'we-bench', setId: 's1', set: { weight: { value: 85, unit: 'kg' }, reps: 5, completed: true } },
        { weId: 'we-bench', setId: 's2', set: { reps: 3, completed: true } }
      ],
      idempotencyKey: '00000000-0000-4000-8000-000000000001',
      expectedRevision: R1
    })
    expect(startWorkoutRequest(workout, key)).toEqual({ tool: 'start_workout', input: { workoutId: workout.id, idempotencyKey: '00000000-0000-4000-8000-000000000002', expectedRevision: R1 } })
  })

  it('keeps a goal check-in key across an ambiguous retry', async () => {
    const fake = fakeConnector({ create_goal_check_in: [fail({ code: 'upstream_error', message: 'lost' }), () => ({ id: 'x' })] })
    const request = checkInRequest({ id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'Pull-ups' }, day, key)
    const first = await performWrite(fake.call, request)
    expect(first.status).toBe('ambiguous')
    expect(await performWrite(fake.call, first.status === 'ambiguous' ? first.request : request)).toMatchObject({ status: 'saved' })
    expect(fake.calls.map(call => call.input)).toEqual([
      { goalId: 'bbbbbbbbbbbbbbbbbbbbbbbb', date: '2026-12-05', idempotencyKey: request.input.idempotencyKey },
      { goalId: 'bbbbbbbbbbbbbbbbbbbbbbbb', date: '2026-12-05', idempotencyKey: request.input.idempotencyKey }
    ])
  })
})

describe('revision conflict', () => {
  it('stops, re-reads get_workout and only saves again after confirmation with a new key and revision', async () => {
    const fake = fakeConnector({
      get_workout: [workoutPayload(R1), workoutPayload(R2), workoutPayload(`workout:1:${'3'.repeat(64)}`, true)],
      log_set: [fail(toolError(REVISION_CONFLICT, 409)), () => ({ ok: true })]
    })
    const workout = await readWorkout(fake.call, 'aaaaaaaaaaaaaaaaaaaaaaaa')
    const save = logSetRequest(workout, 'we-bench', 's1', { weight: { value: 185, unit: 'lb' }, reps: 5 }, key)

    const outcome = await performWrite(fake.call, save)
    expect(outcome).toMatchObject({ status: 'conflict', failure: { kind: 'conflict', message: MESSAGES.conflict }, fresh: { revision: R2 } })
    expect(fake.calls.map(call => call.tool)).toEqual(['get_workout', 'log_set', 'get_workout'])

    if (outcome.status !== 'conflict' || !outcome.fresh) throw new Error('expected fresh workout')
    const confirmed = confirmAfterConflict(outcome.request, outcome.fresh, key)
    expect(confirmed.input.idempotencyKey).not.toBe(save.input.idempotencyKey)
    expect(confirmed.input).toEqual({ ...save.input, idempotencyKey: confirmed.input.idempotencyKey, expectedRevision: R2 })
    expect(await performWrite(fake.call, confirmed)).toMatchObject({ status: 'saved' })
    expect(fake.calls.filter(call => call.tool === 'log_set')).toHaveLength(2)
  })
})

describe('conflict comparison', () => {
  it('shows the pending edit next to the latest server values for each affected set', () => {
    const fresh: Workout = {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaa', title: 'Upper A', status: 'in_progress', revision: R2,
      exercises: [{ weId: 'we-bench', name: 'Bench press', loadUnit: 'lb', sets: [
        { id: 's1', completed: true, weight: { value: 190, unit: 'lb' }, reps: 3 },
        { id: 's2', completed: false, plannedWeight: { value: 185, unit: 'lb' }, plannedReps: { min: 5, max: 5 } }
      ] }]
    }
    const request = logSetsRequest({ ...fresh, revision: R1 }, [
      { weId: 'we-bench', setId: 's1', values: { weight: { value: 185, unit: 'lb' }, reps: 5 } },
      { weId: 'we-bench', setId: 'gone', values: { reps: 5 } }
    ], key)
    expect(conflictComparison(request, fresh)).toEqual([
      { label: 'Bench press set 1', mine: '185 lb × 5 (logged)', server: '190 lb × 3 (logged)' },
      { label: 'Bench press set', mine: '× 5 (logged)', server: 'removed from the workout' }
    ])
    expect(conflictComparison(finishWorkoutRequest({ ...fresh, revision: R1 }, key), { ...fresh, status: 'completed' }))
      .toEqual([{ label: 'Workout status', mine: 'completed', server: 'completed' }])
  })
})

describe('explicit finish', () => {
  it('builds update_workout with status completed only from the finish action', () => {
    const workout: Workout = { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', title: 'Upper A', status: 'in_progress', revision: R1, exercises: [] }
    expect(finishWorkoutRequest(workout, key)).toEqual({
      tool: 'update_workout',
      input: { workoutId: workout.id, patch: { status: 'completed' }, idempotencyKey: '00000000-0000-4000-8000-000000000001', expectedRevision: R1 }
    })
    for (const request of [logSetRequest(workout, 'we', 's', { reps: 5 }, key), logSetsRequest(workout, [{ weId: 'we', setId: 's', values: {} }], key), startWorkoutRequest(workout, key)]) {
      expect(request.tool).not.toBe('update_workout')
      expect(JSON.stringify(request.input)).not.toContain('"status"')
    }
  })
})

describe('read-only degradation and connector errors', () => {
  it('lists missing write tools and keeps today readable', async () => {
    expect(WRITE_TOOLS).toEqual(['create_workout', 'start_workout', 'log_set', 'log_sets', 'update_workout', 'create_goal_check_in'])
    expect(missingWriteTools([...READ_TOOLS, ...WRITE_TOOLS])).toEqual([])
    expect(missingWriteTools([...READ_TOOLS, 'log_set'])).toEqual(['create_workout', 'start_workout', 'log_sets', 'update_workout', 'create_goal_check_in'])
    expect(readOnlyHintFor(['log_sets'])).toBe("Read-only: log_sets is not available. To log from here, allow eFitware's write tools without per-action approval in Claude Settings → Connectors.")

    const fake = fakeConnector({
      get_training_context: context('2026-12-05'),
      get_calendar: () => ({ agenda: { date: '2026-12-05', items: [{ id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Upper A', status: 'planned', displayStatus: 'planned' }] } }),
      get_goals: () => ({ data: [{ id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'Pull-ups', status: 'active' }], meta: { total: 1 } }),
      get_goal_check_ins: () => ({ data: [], meta: { total: 0 } }),
      log_set: fail({ code: 'approval_required', message: 'needs approval' })
    })
    const today = await loadToday(fake.call)
    expect(today.agenda.data).toEqual([{ id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Upper A', displayStatus: 'planned', workoutId: 'aaaaaaaaaaaaaaaaaaaaaaaa' }])
    expect(today.goals.data).toHaveLength(1)
    const workout: Workout = { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', title: 'Upper A', status: 'planned', revision: R1, exercises: [] }
    const refused = await performWrite(fake.call, logSetRequest(workout, 'we', 's', { reps: 5 }, key))
    expect(refused).toMatchObject({ status: 'failed', failure: { kind: 'write_restricted', message: MESSAGES.writeRestricted } })
    if (refused.status === 'failed') expect(restrictsWrites(refused.failure)).toBe(true)
  })

  it('names disconnected, revoked, offline and unavailable states clearly', () => {
    expect(classifyFailure({ code: 'server_not_connected', message: 'x' })).toMatchObject({ kind: 'disconnected', message: MESSAGES.disconnected })
    expect(classifyFailure({ code: 'needs_reauth', message: 'x' })).toMatchObject({ kind: 'revoked', message: MESSAGES.revoked })
    expect(classifyFailure(toolError('UNAUTHORIZED', 401))).toMatchObject({ kind: 'revoked' })
    expect(classifyFailure(toolError('FORBIDDEN', 403))).toMatchObject({ kind: 'write_restricted' })
    // A revoked grant answers 403 too, but needs reconnecting rather than an approval change.
    expect(classifyFailure(toolError(ACCESS_REVOKED, 403))).toEqual({ kind: 'revoked', message: MESSAGES.revoked, code: ACCESS_REVOKED })
    expect(classifyFailure({ code: 'blocked_by_policy', message: 'x' })).toMatchObject({ kind: 'write_restricted' })
    expect(classifyFailure({ code: 'not_granted', message: 'x' })).toMatchObject({ kind: 'unavailable', message: MESSAGES.unavailable })
    expect(classifyFailure(new TypeError('Failed to fetch'), false)).toMatchObject({ kind: 'offline' })
    expect(MESSAGES.offline).toContain('online sign-in')
    expect(classifyFailure(toolError('VALIDATION', 422))).toMatchObject({ kind: 'rejected', message: 'VALIDATION' })
  })

  it('shows a page-level message instead of crashing when the account day cannot be read', async () => {
    const revoked = await loadToday(fakeConnector({ get_training_context: fail({ code: 'needs_reauth', message: 'x' }) }).call)
    expect(revoked).toEqual({ agenda: {}, goals: {}, failure: { kind: 'revoked', message: MESSAGES.revoked, code: 'needs_reauth' } })
    const offline = await loadToday(fakeConnector({ get_training_context: fail(new TypeError('Failed to fetch')) }).call, false)
    expect(offline.failure).toMatchObject({ kind: 'offline', message: MESSAGES.offline })
  })

  it('keeps goals visible when only the agenda read fails', async () => {
    const today = await loadToday(fakeConnector({
      get_training_context: context('2026-12-05'),
      get_calendar: fail({ code: 'server_unavailable', message: 'x' }),
      get_goals: () => ({ data: [{ id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'Pull-ups', status: 'active' }], meta: { total: 1 } }),
      get_goal_check_ins: () => ({ data: [], meta: { total: 0 } })
    }).call)
    expect(today.agenda.failure).toMatchObject({ kind: 'ambiguous', message: MESSAGES.readUnavailable })
    expect(today.goals.data).toHaveLength(1)
  })

  it('declares only menu-bar and notification desktop permissions, never full access', () => {
    const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
    const manifest = /<script type="application\/json" id="claude-artifacts-manifest">(.*?)<\/script>/s.exec(html)?.[1]
    expect(JSON.parse(manifest ?? 'null')).toEqual({ permissions: ['menu-bar', 'notifications'] })
  })
})
