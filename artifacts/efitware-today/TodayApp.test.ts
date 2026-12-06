// @vitest-environment happy-dom
import { createApp, shallowReactive, type App } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'
import TodayApp from './TodayApp.vue'
import { READ_TOOLS, REVISION_CONFLICT, WRITE_TOOLS, type Tool, type ToolCaller } from './companion.ts'
import type { Runtime } from './runtime.d.ts'

type Handler = (input: Record<string, unknown>) => unknown
const R1 = `workout:1:${'1'.repeat(64)}`
const R2 = `workout:1:${'2'.repeat(64)}`
const WORKOUT_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa'

const connector = (handlers: Partial<Record<Tool, Handler[]>>) => {
  const calls: { tool: Tool, input: Record<string, unknown> }[] = []
  const seen = new Map<Tool, number>()
  const call: ToolCaller = async (tool, input) => {
    calls.push({ tool, input: structuredClone(input) })
    const queue = handlers[tool]
    if (!queue) throw new Error(`unexpected ${tool}`)
    const index = seen.get(tool) ?? 0
    seen.set(tool, index + 1)
    return queue[Math.min(index, queue.length - 1)]!(input)
  }
  return { call, calls, of: (tool: Tool) => calls.filter(entry => entry.tool === tool).map(entry => entry.input) }
}
const fail = (error: unknown): Handler => () => { throw error }

let app: App | undefined
afterEach(() => {
  app?.unmount()
  document.body.innerHTML = ''
})
const mount = (call: ToolCaller) => {
  const root = document.createElement('div')
  document.body.append(root)
  const runtime = shallowReactive<Runtime>({ call, listedTools: async () => [...READ_TOOLS, ...WRITE_TOOLS], desktop: null })
  app = createApp(TodayApp, { runtime })
  app.mount(root)
  return root
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
const button = (root: HTMLElement, text: string) => {
  const found = [...root.querySelectorAll('button')].find(candidate => candidate.textContent?.trim() === text)
  if (!found) throw new Error(`no button "${text}"`)
  return found
}
const press = async (target: HTMLButtonElement) => {
  // A disabled control must not act even if something dispatches a click at it.
  if (!target.disabled) target.click()
  await settle()
}

const base = (agendaItems: unknown[]): Partial<Record<Tool, Handler[]>> => ({
  get_training_context: [() => ({ context: { today: '2026-12-05', timezone: 'America/Denver', unitSystem: 'imperial' } })],
  get_calendar: [() => ({ agenda: { date: '2026-12-05', items: agendaItems } })],
  get_goals: [() => ({ data: [{ id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'Pull-ups', status: 'active' }], meta: { total: 1 } })],
  get_goal_check_ins: [() => ({ data: [], meta: { total: 0 } })]
})

describe('TodayApp write gating', () => {
  it('keeps Check in from minting a second key while a lost check-in awaits retry', async () => {
    const fake = connector({ ...base([]), create_goal_check_in: [fail({ code: 'server_unavailable', message: 'timeout' }), () => ({ id: 'x' })] })
    const root = mount(fake.call)
    await settle()

    await press(button(root, 'Check in'))
    expect(fake.of('create_goal_check_in')).toHaveLength(1)
    expect(button(root, 'Check in').disabled).toBe(true)
    await press(button(root, 'Check in'))
    expect(fake.of('create_goal_check_in')).toHaveLength(1)

    await press(button(root, 'Retry'))
    const sent = fake.of('create_goal_check_in')
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
    expect(button(root, 'Check in').disabled).toBe(false)
  })

  it('keeps Check in disabled until the readback after Dismiss and refresh completes', async () => {
    let releaseReadback: (() => void) | undefined
    const checkIns: Handler[] = [
      () => ({ data: [], meta: { total: 0 } }),
      // The readback after dismissal: held until the test releases it.
      () => new Promise((resolve) => { releaseReadback = () => resolve({ data: [{ date: '2026-12-05' }], meta: { total: 1 } }) })
    ]
    const fake = connector({ ...base([]), get_goal_check_ins: checkIns, create_goal_check_in: [fail({ code: 'server_unavailable', message: 'timeout' })] })
    const root = mount(fake.call)
    await settle()
    await press(button(root, 'Check in'))

    await press(button(root, 'Dismiss and refresh'))
    expect(button(root, 'Refreshing…')).toBeTruthy()
    expect(button(root, 'Check in').disabled).toBe(true)
    await press(button(root, 'Check in'))
    expect(fake.of('create_goal_check_in')).toHaveLength(1)

    releaseReadback?.()
    await settle()
    expect(button(root, 'Refresh')).toBeTruthy()
    expect(root.textContent).toContain('Checked in this week')
    expect(button(root, 'Check in').disabled).toBe(false)
  })

  it('shows refreshed server values beside the pending edit after a 409 and blocks the ordinary Log set', async () => {
    const workout = (revision: string, weight: number, reps: number) => () => ({
      workout: {
        id: WORKOUT_ID, title: 'Upper A', status: 'in_progress', revision,
        exercises: [{ id: 'we-bench', exerciseName: 'Bench press', resolvedUnits: { load: 'lb' }, sets: [
          { id: 's1', completed: false, plannedWeight: { value: weight, unit: 'lb' }, plannedReps: { min: reps, max: reps } }
        ] }]
      }
    })
    const conflict = { code: 'tool_error', message: 'conflict', result: { isError: true, structuredContent: { error: { code: REVISION_CONFLICT, status: 409 } } } }
    const fake = connector({
      ...base([{ id: WORKOUT_ID, name: 'Upper A', status: 'in_progress', displayStatus: 'in_progress' }]),
      get_workout: [workout(R1, 185, 5), workout(R2, 190, 3)],
      log_set: [fail(conflict), () => ({ ok: true })]
    })
    const root = mount(fake.call)
    await settle()
    await press(button(root, 'Open'))

    const reps = () => root.querySelectorAll<HTMLInputElement>('.sets input')[1]!
    reps().value = '6'
    reps().dispatchEvent(new Event('input'))
    await press(button(root, 'Log set'))

    expect(fake.of('log_set')).toHaveLength(1)
    const loads = root.querySelectorAll<HTMLInputElement>('.sets input')
    expect([loads[0]!.value, loads[1]!.value]).toEqual(['190', '3'])
    const row = [...root.querySelectorAll('.compare tbody tr')].map(tr => [...tr.children].map(cell => cell.textContent?.trim()))
    expect(row).toEqual([['Bench press set 1', '185 lb × 6 (logged)', '190 lb × 3 (not logged)']])

    expect(button(root, 'Log set').disabled).toBe(true)
    expect(button(root, 'Finish workout').disabled).toBe(true)
    await press(button(root, 'Log set'))
    expect(fake.of('log_set')).toHaveLength(1)

    await press(button(root, 'Save again on latest version'))
    const [first, second] = fake.of('log_set')
    expect(second).toEqual({ ...first, idempotencyKey: second!.idempotencyKey, expectedRevision: R2 })
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey)
    expect(first!.set).toEqual({ weight: { value: 185, unit: 'lb' }, reps: 6, completed: true })
  })
})
