import { z } from 'zod'

/**
 * The EF-3158/EF-3159 embedded host protocol, seen from the wrapper side. The
 * message shapes are copied from the application's single protocol owner
 * (`app/platform/embedded/hostBridge.ts`, recorded in PROVENANCE.json); this
 * file never imports application source. `efitware:ready` is the EF-3159
 * handshake the framed application posts once its bridge is installed.
 */

/** What the framed eFitware application sends the wrapper. */
export const fromApplicationSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('efitware:ready'), version: z.literal(1) }),
  z.object({ type: z.literal('efitware:sendMessage'), version: z.literal(1), requestId: z.string(), text: z.string() }),
  z.object({ type: z.literal('efitware:open'), version: z.literal(1), path: z.string() }),
  z.object({ type: z.literal('efitware:requestTicket'), version: z.literal(1), requestId: z.string() })
])
export type FromApplication = z.infer<typeof fromApplicationSchema>

/** What the wrapper sends the framed application. `unsupported`: the host cannot add a message. */
export type ToApplication
  = | { type: 'efitware:sendMessageResult', version: 1, requestId: string, isError?: boolean, unsupported?: boolean }
    | { type: 'efitware:navigate', version: 1, path: string }
    | { type: 'efitware:invalidate', version: 1 }
    | { type: 'efitware:authTicket', version: 1, requestId: string, ticket?: string }
