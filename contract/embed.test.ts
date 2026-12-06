// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { startEmbed, type EmbedApp } from '../apps/embed/embed'

const appOrigin = 'https://app.efitware.test'
type ToolCallback = (args: Record<string, unknown>) => { isError?: boolean }

const harness = async ({ frameDomains, message = true, serverTools = true, sendMessage = async () => ({}), callServerTool = async () => ({ content: [], structuredContent: { ticket: 'hdr.pay.sig' } }) }: {
  frameDomains?: string[]
  message?: boolean
  serverTools?: boolean
  sendMessage?: () => Promise<{ isError?: boolean }>
  callServerTool?: () => Promise<{ content: never[], isError?: boolean, structuredContent?: Record<string, unknown> }>
} = {}) => {
  const tools = new Map<string, ToolCallback>()
  const fake = {
    registerTool: vi.fn((name: string, _config: unknown, callback: ToolCallback) => { tools.set(name, callback) }),
    connect: vi.fn(async () => {}),
    getHostCapabilities: () => ({
      ...(message ? { message: {} } : {}),
      ...(serverTools ? { serverTools: {} } : {}),
      sandbox: frameDomains ? { csp: { frameDomains } } : {}
    }),
    sendMessage: vi.fn(sendMessage),
    callServerTool: vi.fn(callServerTool),
    openLink: vi.fn(async () => ({})),
    ontoolresult: undefined as undefined | ((params: { content: never[], structuredContent?: Record<string, unknown> }) => void)
  }
  const root = document.createElement('main')
  document.body.replaceChildren(root)
  await startEmbed({ app: fake as unknown as EmbedApp, root, locale: 'en-US' })
  const open = (structuredContent: Record<string, unknown>) => fake.ontoolresult?.({ content: [], structuredContent })
  const frame = () => root.querySelector('iframe')
  const fallback = () => root.querySelector('.fallback button')
  const fromFrame = (data: unknown, overrides: { origin?: string, source?: unknown } = {}) => window.dispatchEvent(new MessageEvent('message', {
    data, origin: overrides.origin ?? appOrigin, source: (overrides.source ?? frame()!.contentWindow) as MessageEventSource
  }))
  const posted = () => vi.spyOn(frame()!.contentWindow!, 'postMessage').mockImplementation(() => {})
  const call = (name: string, args: Record<string, unknown> = {}) => tools.get(name)!(args)
  return { fake, root, open, frame, fallback, fromFrame, posted, call }
}

describe('full-workspace embed wrapper', () => {
  // The frame's window is enough; never load the (fictional) application.
  beforeAll(() => {
    (window as unknown as { happyDOM: { settings: { navigation: { disableChildFrameNavigation: boolean } } } }).happyDOM.settings.navigation.disableChildFrameNavigation = true
  })

  it('registers navigate_view and refresh_view before connecting', async () => {
    const { fake } = await harness()
    expect(fake.registerTool.mock.calls.map(([name]) => name)).toEqual(['navigate_view', 'refresh_view'])
    expect(Math.max(...fake.registerTool.mock.invocationCallOrder)).toBeLessThan(fake.connect.mock.invocationCallOrder[0]!)
  })

  it('shows nothing until open_efitware supplies an exact HTTPS origin', async () => {
    const { root, open, frame } = await harness({ frameDomains: [] })
    expect(root.childElementCount).toBe(0)
    for (const invalid of ['http://app.efitware.test', `${appOrigin}/`, `${appOrigin}/x`, `${appOrigin}?a=1`, `${appOrigin}#a`, 'https://user@app.efitware.test', 'https://*.efitware.test', 'javascript:alert(1)', 42]) open({ appOrigin: invalid })
    expect(root.childElementCount).toBe(0)
    open({ appOrigin })
    expect(frame()).toBeNull()
    expect(root.querySelector('.fallback')).not.toBeNull()
  })

  it('mounts the frame when frameDomains cover the origin, at a validated initial path', async () => {
    for (const rule of [appOrigin, 'https://*.efitware.test', 'app.efitware.test']) {
      const { open, frame, fallback } = await harness({ frameDomains: ['https://other.test', rule] })
      open({ appOrigin, path: '/calendar?date=2026-12-05' })
      expect(frame()?.src).toBe(`${appOrigin}/calendar?date=2026-12-05`)
      expect(fallback()).toBeNull()
    }
    const { open, frame } = await harness({ frameDomains: [appOrigin] })
    open({ appOrigin, path: '//evil.test/x' })
    expect(frame()?.src).toBe(`${appOrigin}/`)
  })

  it('offers only the link when defined frameDomains exclude the origin', async () => {
    for (const frameDomains of [[], ['https://other.test', 'http://app.efitware.test', 'https://*.app.efitware.test']]) {
      const { fake, open, frame, fallback } = await harness({ frameDomains })
      open({ appOrigin })
      expect(frame()).toBeNull()
      ;(fallback() as HTMLButtonElement).click()
      expect(fake.openLink).toHaveBeenCalledWith({ url: appOrigin })
    }
  })

  it('keeps the link above the frame without frameDomains until the exact-origin ready handshake', async () => {
    const { root, open, frame, fallback, fromFrame } = await harness()
    open({ appOrigin })
    expect(frame()).not.toBeNull()
    expect(fallback()).not.toBeNull()
    expect([...root.children].map(child => child.tagName)).toEqual(['DIV', 'IFRAME'])
    expect(root.firstElementChild!.contains(fallback())).toBe(true)
    fromFrame({ type: 'efitware:ready', version: 1 }, { origin: 'https://evil.test' })
    fromFrame({ type: 'efitware:ready', version: 1 }, { source: window })
    fromFrame({ type: 'efitware:ready', version: 2 })
    expect(fallback()).not.toBeNull()
    fromFrame({ type: 'efitware:ready', version: 1 })
    expect(fallback()).toBeNull()
    expect([...root.children]).toEqual([frame()])
  })

  it('dispatches exact navigate and invalidate envelopes and refuses non-internal paths', async () => {
    const { open, call, posted } = await harness({ frameDomains: [appOrigin] })
    expect(call('refresh_view').isError).toBe(true)
    open({ appOrigin })
    const postMessage = posted()
    expect(call('navigate_view', { path: '/progress' }).isError).toBeUndefined()
    expect(call('refresh_view').isError).toBeUndefined()
    for (const path of ['https://evil.test/', '//evil.test/', '/\\evil.test', 'progress', 'javascript:alert(1)']) expect(call('navigate_view', { path }).isError).toBe(true)
    expect(postMessage.mock.calls).toEqual([
      [{ type: 'efitware:navigate', version: 1, path: '/progress' }, appOrigin],
      [{ type: 'efitware:invalidate', version: 1 }, appOrigin]
    ])
  })

  it('forwards sendMessage to the host and replies with its outcome', async () => {
    const cases = [
      { options: {}, reply: {} },
      { options: { sendMessage: async () => ({ isError: true }) }, reply: { isError: true } },
      { options: { sendMessage: () => Promise.reject(new Error('refused')) }, reply: { isError: true } },
      { options: { message: false }, reply: { unsupported: true } }
    ]
    for (const { options, reply } of cases) {
      const { fake, open, fromFrame, posted } = await harness({ frameDomains: [appOrigin], ...options })
      open({ appOrigin })
      const postMessage = posted()
      fromFrame({ type: 'efitware:sendMessage', version: 1, requestId: 'r1', text: 'Plan my week' })
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: 'efitware:sendMessageResult', version: 1, requestId: 'r1', ...reply }, appOrigin))
      if (options.message !== false) expect(fake.sendMessage).toHaveBeenCalledWith({ role: 'user', content: [{ type: 'text', text: 'Plan my week' }] })
      else expect(fake.sendMessage).not.toHaveBeenCalled()
    }
  })

  it('opens only internal paths from the frame through the host', async () => {
    const { fake, open, fromFrame } = await harness({ frameDomains: [appOrigin] })
    open({ appOrigin })
    for (const path of ['https://evil.test/', '//evil.test/', '/\\evil.test', 'settings']) fromFrame({ type: 'efitware:open', version: 1, path })
    expect(fake.openLink).not.toHaveBeenCalled()
    fromFrame({ type: 'efitware:open', version: 1, path: '/settings/billing' })
    expect(fake.openLink).toHaveBeenCalledWith({ url: `${appOrigin}/settings/billing` })
  })

  it('ignores sendMessage and open from a spoofed origin or source', async () => {
    const { fake, open, fromFrame } = await harness({ frameDomains: [appOrigin] })
    open({ appOrigin })
    for (const spoof of [{ origin: 'https://evil.test' }, { source: window }]) {
      fromFrame({ type: 'efitware:sendMessage', version: 1, requestId: 'r1', text: 'x' }, spoof)
      fromFrame({ type: 'efitware:open', version: 1, path: '/settings' }, spoof)
    }
    await Promise.resolve()
    expect(fake.sendMessage).not.toHaveBeenCalled()
    expect(fake.openLink).not.toHaveBeenCalled()
  })

  it('relays an embed sign-in ticket to the exact origin with matching requestId', async () => {
    const { fake, open, fromFrame, posted } = await harness({ frameDomains: [appOrigin] })
    open({ appOrigin })
    const postMessage = posted()
    fromFrame({ type: 'efitware:requestTicket', version: 1, requestId: 'req-42' })
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
      { type: 'efitware:authTicket', version: 1, requestId: 'req-42', ticket: 'hdr.pay.sig' },
      appOrigin
    ))
    expect(fake.callServerTool).toHaveBeenCalledWith({ name: 'issue_embed_ticket', arguments: {} })
  })

  it('ignores requestTicket from a spoofed origin or source', async () => {
    const { fake, open, fromFrame, posted } = await harness({ frameDomains: [appOrigin] })
    open({ appOrigin })
    const postMessage = posted()
    for (const spoof of [{ origin: 'https://evil.test' }, { source: window }]) {
      fromFrame({ type: 'efitware:requestTicket', version: 1, requestId: 'req-spoof' }, spoof)
    }
    await Promise.resolve()
    expect(fake.callServerTool).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
  })

  it('replies without ticket when serverTools is absent, on tool error, rejection, or malformed payload', async () => {
    const cases = [
      { options: { serverTools: false }, expectsCall: false },
      { options: { callServerTool: async () => ({ content: [], isError: true, structuredContent: { ticket: 'hdr.pay.sig' } }) }, expectsCall: true },
      { options: { callServerTool: () => Promise.reject(new Error('refused')) }, expectsCall: true },
      { options: { callServerTool: async () => ({ content: [], structuredContent: { ticket: 'not-a-jwt' } }) }, expectsCall: true },
      { options: { callServerTool: async () => ({ content: [], structuredContent: { ticket: 'a.b.' + 'c'.repeat(1024) } }) }, expectsCall: true },
      { options: { callServerTool: async () => ({ content: [] }) }, expectsCall: true }
    ]
    for (const { options, expectsCall } of cases) {
      const { fake, open, fromFrame, posted } = await harness({ frameDomains: [appOrigin], ...options })
      open({ appOrigin })
      const postMessage = posted()
      fromFrame({ type: 'efitware:requestTicket', version: 1, requestId: 'req-fail' })
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
        { type: 'efitware:authTicket', version: 1, requestId: 'req-fail' },
        appOrigin
      ))
      if (expectsCall) expect(fake.callServerTool).toHaveBeenCalledWith({ name: 'issue_embed_ticket', arguments: {} })
      else expect(fake.callServerTool).not.toHaveBeenCalled()
    }
  })
})
