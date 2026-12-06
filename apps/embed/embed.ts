import type { App } from '@modelcontextprotocol/ext-apps'
import { z } from 'zod'
import { fromApplicationSchema, type ToApplication } from './hostBridgeProtocol'

/** The part of the MCP App bridge the wrapper uses. */
export type EmbedApp = Pick<App, 'registerTool' | 'connect' | 'getHostCapabilities' | 'sendMessage' | 'callServerTool' | 'openLink' | 'ontoolresult'>

const copy = {
  en: { open: 'Open eFitware', blocked: 'eFitware can’t be shown inside this chat.', notLoading: 'Not loading?' },
  de: { open: 'eFitware öffnen', blocked: 'eFitware kann in diesem Chat nicht angezeigt werden.', notLoading: 'Lädt nicht?' }
}

/** The `open_efitware` result fields the wrapper reads. */
const openResultSchema = z.object({ appOrigin: z.string(), path: z.string().optional().catch(undefined) })
/** The `issue_embed_ticket` structured result: a compact JWS ticket. */
const ticketResultSchema = z.object({ ticket: z.string().max(1024).regex(/^[\w-]+\.[\w-]+\.[\w-]+$/) })

/** The exact `https://host[:port]` origin, or undefined for anything else (path, query, hash, userinfo, wildcard, other scheme). */
const exactHttpsOrigin = (value: unknown) => {
  if (typeof value !== 'string' || !URL.canParse(value)) return undefined
  const url = new URL(value)
  return url.protocol === 'https:' && url.origin === value && /^[a-z0-9.-]+$/.test(url.hostname) ? value : undefined
}

/** `origin + path` when `path` is absolute within `origin`; external, protocol-relative and backslash paths are refused. */
const internalUrl = (origin: string, path: unknown) => {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return undefined
  return URL.canParse(path, origin) && new URL(path, origin).origin === origin ? origin + path : undefined
}

/** Whether one CSP `frame-src` source expression admits the HTTPS `origin`. */
const admits = (rule: string, origin: URL) => {
  if (rule === '*' || rule === 'https:') return true
  const match = /^(?:https:\/\/)?(\*\.)?([a-z0-9.-]+)(?::(\d+))?\/?$/i.exec(rule)
  if (!match) return false
  const [, wildcard, host = '', port] = match
  const hostname = host.toLowerCase()
  const hostMatches = wildcard ? origin.hostname.endsWith(`.${hostname}`) : origin.hostname === hostname
  return hostMatches && (port === '443' ? '' : port ?? '') === origin.port
}

/**
 * Embeds the whole eFitware application in an MCP Apps host. The application
 * origin comes from the `open_efitware` result, so the same immutable bytes
 * serve staging and production. Nothing is shown before a valid origin.
 */
export const startEmbed = async ({ app, root, locale }: { app: EmbedApp, root: HTMLElement, locale: string }) => {
  const text = locale.startsWith('de') ? copy.de : copy.en
  let appOrigin: string | undefined
  let initialPath = '/'
  let connected = false
  let rendered = false
  let frame: HTMLIFrameElement | undefined
  let notice: HTMLElement | undefined

  const post = (message: ToApplication) => {
    if (appOrigin) frame?.contentWindow?.postMessage(message, appOrigin)
  }
  const result = (message: string, isError = false) => ({ content: [{ type: 'text' as const, text: message }], ...(isError ? { isError: true } : {}) })
  const notMounted = () => result('The eFitware workspace is not open in this view.', true)

  // App tools must be registered before connecting.
  app.registerTool('navigate_view', {
    description: 'Move the open eFitware workspace to an internal path such as /calendar.',
    inputSchema: z.object({ path: z.string() })
  }, ({ path }) => {
    if (!frame || !appOrigin) return notMounted()
    if (!internalUrl(appOrigin, path)) return result('path must be an internal eFitware path that starts with a single /.', true)
    post({ type: 'efitware:navigate', version: 1, path })
    return result(`Asked the workspace to open ${path}.`)
  })
  app.registerTool('refresh_view', {
    description: 'Reload the open eFitware workspace\'s data after eFitware MCP changes.'
  }, () => {
    if (!frame || !appOrigin) return notMounted()
    post({ type: 'efitware:invalidate', version: 1 })
    return result('Asked the workspace to refresh.')
  })

  const fallback = (message: string) => {
    const section = document.createElement('div')
    section.className = 'fallback'
    const paragraph = document.createElement('p')
    paragraph.textContent = message
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = text.open
    button.addEventListener('click', () => {
      if (appOrigin) void app.openLink({ url: appOrigin }).catch(() => undefined)
    })
    section.append(paragraph, button)
    return section
  }

  const render = () => {
    if (rendered || !connected || !appOrigin) return
    rendered = true
    const frameDomains = app.getHostCapabilities()?.sandbox?.csp?.frameDomains
    const origin = new URL(appOrigin)
    if (Array.isArray(frameDomains) && !frameDomains.some(rule => admits(rule, origin))) {
      root.replaceChildren(fallback(text.blocked))
      return
    }
    frame = document.createElement('iframe')
    frame.title = 'eFitware'
    frame.src = appOrigin + initialPath
    root.classList.add('framed')
    root.replaceChildren(frame)
    // A host that reports no frame domains may still block the frame: offer the link above it until the application confirms it loaded.
    if (frameDomains === undefined) {
      notice = fallback(text.notLoading)
      root.prepend(notice)
    }
  }

  const deliver = async (requestId: string, message: string) => {
    const reply = (outcome: { isError?: boolean, unsupported?: boolean }) => post({ type: 'efitware:sendMessageResult', version: 1, requestId, ...outcome })
    if (!app.getHostCapabilities()?.message) return reply({ unsupported: true })
    try {
      const { isError } = await app.sendMessage({ role: 'user', content: [{ type: 'text', text: message }] })
      reply(isError ? { isError: true } : {})
    } catch {
      reply({ isError: true })
    }
  }

  const issueTicket = async (requestId: string) => {
    const reply = (ticket?: string) => post({ type: 'efitware:authTicket', version: 1, requestId, ...(ticket ? { ticket } : {}) })
    if (!app.getHostCapabilities()?.serverTools) return reply()
    try {
      const response = await app.callServerTool({ name: 'issue_embed_ticket', arguments: {} })
      if (response.isError) return reply()
      const parsed = ticketResultSchema.safeParse(response.structuredContent)
      reply(parsed.success ? parsed.data.ticket : undefined)
    } catch {
      reply()
    }
  }

  window.addEventListener('message', (event) => {
    if (!frame || !appOrigin || event.origin !== appOrigin || event.source !== frame.contentWindow) return
    const parsed = fromApplicationSchema.safeParse(event.data)
    if (!parsed.success) return
    const message = parsed.data
    if (message.type === 'efitware:ready') {
      notice?.remove()
      notice = undefined
    } else if (message.type === 'efitware:sendMessage') {
      void deliver(message.requestId, message.text)
    } else if (message.type === 'efitware:requestTicket') {
      void issueTicket(message.requestId)
    } else {
      const url = internalUrl(appOrigin, message.path)
      if (url) void app.openLink({ url }).catch(() => undefined)
    }
  })

  // Only the tool call that opened this view reports here; later calls use navigate_view/refresh_view.
  app.ontoolresult = ({ structuredContent }) => {
    const parsed = openResultSchema.safeParse(structuredContent)
    const origin = parsed.success ? exactHttpsOrigin(parsed.data.appOrigin) : undefined
    if (appOrigin || !origin || !parsed.success) return
    appOrigin = origin
    const { path } = parsed.data
    if (path && internalUrl(origin, path)) initialPath = path
    render()
  }

  await app.connect()
  connected = true
  render()
}
