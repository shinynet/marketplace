import { createApp, shallowReactive } from 'vue'
import TodayApp from './TodayApp.vue'
import { EFITWARE_SERVER, type Tool, type ToolCaller } from './companion.ts'
import type { McpNamespace, Runtime } from './runtime.d.ts'
import './styles.css'

// Shallow: the platform namespaces are frozen and must never be proxied.
const runtime = shallowReactive<Runtime>({ call: undefined, listedTools: async () => undefined, desktop: null })

const bridge = (mcp: McpNamespace): ToolCaller => async (tool: Tool, input: Record<string, unknown>) => {
  // Never cache: every read is a fresh account read and writes must never replay.
  // Plain JSON only: the runtime rejects inputs it cannot structured-clone (such as reactive proxies).
  const result = await mcp.callTool(EFITWARE_SERVER, tool, JSON.parse(JSON.stringify(input)), { cache: false })
  // Older runtimes resolved tool failures with isError; normalize to the current rejection shape.
  if (result.isError) throw { code: 'tool_error', message: 'Tool error', result }
  return result.payload
}

createApp(TodayApp, { runtime }).mount('#app')

const use = window.claude?.use
if (!use) runtime.call = null
else {
  void use('mcp').then((mcp) => {
    runtime.call = mcp ? bridge(mcp) : null
    if (mcp) runtime.listedTools = async () => {
      const listed = await mcp.listTools(EFITWARE_SERVER)
      return listed.servers.find(server => server.server === EFITWARE_SERVER)?.tools.map(tool => tool.name)
    }
  }, () => { runtime.call = null })
  void use('desktop').then((desktop) => { runtime.desktop = desktop }, () => undefined)
}
