// The subset of the Claude Artifact runtime (`window.claude`) this companion uses.
// Authoritative shapes come from the platform's served type definitions.

import type { ToolCaller } from './companion.ts'

/** What the page receives from main.ts. */
export interface Runtime {
  /** `undefined` until the viewer answers; `null` when connectors are unavailable in this view. */
  call: ToolCaller | null | undefined
  /** eFitware tool names this view can call, or `undefined` when they could not be listed. */
  listedTools: () => Promise<string[] | undefined>
  desktop: DesktopNamespace | null
}

export interface McpCallResult { payload?: unknown, isError?: boolean, structuredContent?: unknown }
export interface McpNamespace {
  callTool(server: string, tool: string, input?: unknown, options?: { cache?: false }): Promise<McpCallResult>
  listTools(server?: string): Promise<{ servers: { server: string, tools: { name: string }[] }[] }>
}

export type DesktopPermission = 'notifications' | 'menu-bar'
export type DesktopPermissionState = 'granted' | 'prompt' | 'denied' | 'unavailable'
export interface DesktopNamespace {
  install?: { state(): Promise<'available' | 'installed' | 'unavailable'>, request(): Promise<string>, open?: () => Promise<void> }
  permissions?: {
    state(name: DesktopPermission): Promise<DesktopPermissionState>
    request(names: DesktopPermission[]): Promise<Record<string, DesktopPermissionState>>
    manage(): Promise<void>
  }
  window?: { show(): Promise<void> }
  notification?: { show(options: { body: string }): Promise<void> }
  tray?: {
    set(options: { title?: string, toolTip?: string, menu?: { label?: string, type?: 'separator', enabled?: boolean, click?: () => void }[] }): Promise<boolean>
    remove(): Promise<void>
  }
}

declare global {
  interface Window {
    claude?: { use(name: 'mcp'): Promise<McpNamespace | null>, use(name: 'desktop'): Promise<DesktopNamespace | null> }
  }
}
