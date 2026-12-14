import http from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { SerialPort } from 'serialport'
import { z } from 'zod'
import { decodedToJson, decodePayload } from '@shared/defs/decode'
import { encodeForm, formFromJson } from '@shared/defs/encode'
import { partOf, type FieldDef, type MsgDef, type PartDef, type PartKind } from '@shared/defs/schema'
import { encodeMsp, parseHex, toHex } from '@shared/msp'
import type { McpSettings, McpStatus, SessionConfig, WireEntry } from '@shared/types'
import type { Capture } from './capture'
import { getDefs, type DefsContext } from './definitions'
import { I2C_INSTRUCTIONS, I2cRemote, registerI2cReadTools, registerI2cWriteTools } from './i2cRemote'
import type { I2cSimulator } from './i2cSim'
import type { ProxySession } from './proxy'

const PATH = '/mcp'
const MAX_BODY_BYTES = 4 * 1024 * 1024

const INSTRUCTIONS = `INAV Debug Tool (MSP pass-through mode) is a proxy/sniffer sitting between an INAV flight controller (FC) and the INAV Configurator.
It captures every MSP frame passing in both directions and can inject frames of its own.
Typical flow: get_status to see what is connected, get_traffic_summary / get_messages to inspect captured traffic,
describe_message to learn the fields of a message, send_msp to query or command the FC.
Message arguments accept a name ("MSP_STATUS") or a numeric code (101, "0x2000").
Sending commands changes the state of a real aircraft: never send MSP_SET_* or motor/RC related messages unless the user asked for it.`

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

const ok = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }] })
const fail = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true })

const hexCode = (code: number): string => '0x' + code.toString(16).toUpperCase().padStart(code > 0xff ? 4 : 2, '0')

/** Resolves "MSP_STATUS", 101 or "0x2000" to a code and its definition (undefined for codes not in the file). */
function resolveMessage(ctx: DefsContext, ref: string | number): { code: number; msg: MsgDef | undefined } {
  const text = String(ref).trim()
  if (/^(0x[0-9a-f]+|\d+)$/i.test(text)) {
    const code = Number(text)
    if (code > 0xffff) throw new Error(`Message code ${text} is out of range (0-65535)`)
    return { code, msg: ctx.defs.byCode.get(code) }
  }
  const wanted = text.toUpperCase()
  const exact = ctx.defs.messages.find((m) => m.name.toUpperCase() === wanted)
  if (exact) return { code: exact.code, msg: exact }
  const similar = ctx.defs.messages.filter((m) => m.name.toUpperCase().includes(wanted)).slice(0, 8).map((m) => m.name)
  throw new Error(`Unknown message "${text}".${similar.length ? ` Did you mean: ${similar.join(', ')}?` : ' Use list_messages to search.'}`)
}

function entryToJson(ctx: DefsContext, entry: WireEntry, includeHex: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: entry.id,
    time: new Date(entry.ts).toISOString(),
    direction: entry.dir === 'toFc' ? 'configurator_to_fc' : 'fc_to_configurator'
  }
  if (entry.kind !== 'msp' || entry.code === undefined) {
    out.kind = 'non_msp_data'
    out.bytes = entry.raw.length
    out.text = Buffer.from(entry.raw.subarray(0, 400)).toString('latin1')
    if (includeHex) out.hex = toHex(entry.raw)
    return out
  }
  const msg = ctx.defs.byCode.get(entry.code)
  const payload = entry.payload ?? new Uint8Array(0)
  out.type = entry.type
  out.message = msg?.name ?? null
  out.code = entry.code
  out.protocol = entry.proto
  out.payload_bytes = payload.length
  if (entry.crcOk === false) out.checksum_ok = false
  if (entry.injected) out.injected_by_debug_tool = true
  if (entry.swallowed) out.hidden_from_configurator = true
  if (!entry.forwarded && !entry.swallowed) out.not_forwarded = true

  let decoded = false
  if (msg && entry.type !== 'error' && payload.length > 0) {
    const kind: PartKind = entry.type === 'request' ? 'request' : 'reply'
    const result = decodePayload(msg, kind, payload, ctx.enums)
    if (result.part) {
      decoded = true
      out.decoded = decodedToJson(result)
      if (result.variant) out.variant = result.variant.key
      if (result.error) out.decode_error = result.error
      else if (result.leftover > 0) out.undecoded_trailing_bytes = result.leftover
    }
  }
  if (payload.length > 0 && (includeHex || !decoded)) out.payload_hex = toHex(payload)
  return out
}

function fieldSummary(fields: FieldDef[]): unknown[] {
  return fields.map((f) => {
    if (f.payload) return { repeating_group: f.repeating ?? true, name: 'items', fields: fieldSummary(f.payload) }
    const out: Record<string, unknown> = { name: f.name, type: `${f.ctype ?? 'bytes'}${f.array ? `[${f.array_size || ''}]` : ''}` }
    if (f.units) out.units = f.units
    if (f.enum) out.enum = f.enum
    if (f.bitmask) out.bitmask = true
    if (f.optional) out.optional = true
    if (f.value !== undefined) out.fixed_value = f.value
    if (f.desc) out.description = f.desc
    return out
  })
}

function partSummary(part: PartDef | null): unknown {
  if (!part) return null
  return part.repeating !== undefined ? { repeats: part.repeating, fields: fieldSummary(part.payload) } : { fields: fieldSummary(part.payload) }
}

function collectEnums(fields: FieldDef[], into: Set<string>): void {
  for (const f of fields) {
    if (f.enum) into.add(f.enum)
    if (f.payload) collectEnums(f.payload, into)
  }
}

const messageRef = z.union([z.string(), z.number().int()]).describe('Message name (e.g. "MSP_STATUS") or numeric code (101, "0x2000")')

export interface McpDeps {
  session: ProxySession
  capture: Capture
  /** The I2C device simulator; its tools (i2c_*) are offered when it is given. */
  i2c?: I2cSimulator
}

/** MCP server (Streamable HTTP on localhost) that lets an AI agent inspect the capture and send MSP. */
export class McpHost {
  private settings: McpSettings = { enabled: false, port: 5762, allowWrite: true }
  private server: http.Server | null = null
  private error: string | null = null

  constructor(private deps: McpDeps) {}

  status(): McpStatus {
    return {
      settings: this.settings,
      running: !!this.server,
      url: `http://127.0.0.1:${this.settings.port}${PATH}`,
      error: this.error
    }
  }

  async apply(settings: McpSettings): Promise<McpStatus> {
    this.settings = settings
    await this.stop()
    this.error = null
    if (settings.enabled) {
      try {
        await this.listen(settings.port)
      } catch (e) {
        this.error = e instanceof Error ? e.message : String(e)
      }
    }
    return this.status()
  }

  stop(): Promise<void> {
    const server = this.server
    this.server = null
    if (!server) return Promise.resolve()
    return new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  private listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => void this.handle(req, res))
      server.once('error', reject)
      // Loopback only: the tools can command a flight controller.
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject)
        this.server = server
        resolve()
      })
    })
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (code: number, message: string): void => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
    }
    try {
      if ((req.url ?? '').split('?')[0] !== PATH) return reply(404, `Not found. The MCP endpoint is ${PATH}`)
      // Stateless server: every request is self-contained, so there is no stream to open or session to delete.
      if (req.method !== 'POST') return reply(405, 'Method not allowed')

      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += (chunk as Buffer).length
        if (size > MAX_BODY_BYTES) return reply(413, 'Request body too large')
        chunks.push(chunk as Buffer)
      }
      let body: unknown
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return reply(400, 'Body is not valid JSON')
      }

      const port = this.settings.port
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        // Reject requests a web page could trigger through DNS rebinding.
        enableDnsRebindingProtection: true,
        allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`]
      })
      const server = this.createServer()
      res.on('close', () => {
        void transport.close()
        void server.close()
      })
      await server.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch (e) {
      if (!res.headersSent) reply(500, e instanceof Error ? e.message : String(e))
    }
  }

  private createServer(): McpServer {
    const { session, capture } = this.deps
    const server = new McpServer({ name: 'inav-debug-tool', version: '0.1.0' }, { instructions: this.deps.i2c ? `${INSTRUCTIONS}\n\n${I2C_INSTRUCTIONS}` : INSTRUCTIONS })
    const i2c = this.deps.i2c ? new I2cRemote(this.deps.i2c) : null
    /** Turns thrown errors into tool errors the model can read and react to. */
    const guard = <A>(fn: (args: A) => Promise<ToolResult> | ToolResult) => async (args: A): Promise<ToolResult> => {
      try {
        return await fn(args)
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e))
      }
    }

    server.registerTool(
      'get_status',
      {
        title: 'Proxy status',
        description: 'Whether the proxy session is running, what the flight controller and configurator links are doing, how much traffic is captured and which definition file is loaded.',
        inputSchema: {},
        annotations: { readOnlyHint: true }
      },
      guard(() => {
        const s = session.status()
        const entries = capture.all()
        const ctx = getDefs()
        return ok({
          session_running: s.running,
          flight_controller: { link: s.config?.fc ?? null, state: s.fc, error: s.fcError },
          configurator: { listening: s.config?.net ?? null, state: s.net, peer: s.netPeer, error: s.netError },
          bytes_to_fc: s.bytesToFc,
          bytes_to_configurator: s.bytesToCfg,
          captured_entries: entries.length,
          first_id: entries[0]?.id ?? null,
          last_id: entries[entries.length - 1]?.id ?? null,
          definitions: { source: ctx.source, format_version: ctx.defs.version, messages: ctx.defs.messages.length },
          sending_allowed: this.settings.allowWrite
        })
      })
    )

    server.registerTool(
      'get_traffic_summary',
      {
        title: 'Traffic summary',
        description: 'Per-message counts of captured requests, responses and errors. Use it first to see what is on the wire before pulling individual messages - polling traffic is very repetitive.',
        inputSchema: { after_id: z.number().int().optional().describe('Only count entries with an id greater than this') },
        annotations: { readOnlyHint: true }
      },
      guard(({ after_id }) => {
        const ctx = getDefs()
        const rows = new Map<number, { message: string | null; code: number; requests: number; responses: number; errors: number; last_id: number }>()
        let nonMspBytes = 0
        let counted = 0
        for (const e of capture.all()) {
          if (after_id !== undefined && e.id <= after_id) continue
          counted++
          if (e.kind !== 'msp' || e.code === undefined) {
            nonMspBytes += e.raw.length
            continue
          }
          let row = rows.get(e.code)
          if (!row) rows.set(e.code, (row = { message: ctx.defs.byCode.get(e.code)?.name ?? null, code: e.code, requests: 0, responses: 0, errors: 0, last_id: 0 }))
          if (e.type === 'request') row.requests++
          else if (e.type === 'error') row.errors++
          else row.responses++
          row.last_id = e.id
        }
        const all = capture.all()
        return ok({
          entries_counted: counted,
          time_span_seconds: all.length > 1 ? Number(((all[all.length - 1].ts - all[0].ts) / 1000).toFixed(1)) : 0,
          non_msp_bytes: nonMspBytes,
          messages: [...rows.values()].sort((a, b) => b.requests + b.responses - (a.requests + a.responses))
        })
      })
    )

    server.registerTool(
      'get_messages',
      {
        title: 'Captured messages',
        description:
          'Returns captured traffic with decoded payloads, oldest first. Without filters it returns the newest `limit` entries. Pass `after_id` (the last id you saw) to read only new traffic. Filter by `messages` whenever possible to skip polling noise.',
        inputSchema: {
          messages: z.array(messageRef).optional().describe('Only these messages'),
          exclude_messages: z.array(messageRef).optional().describe('Skip these messages'),
          direction: z.enum(['configurator_to_fc', 'fc_to_configurator']).optional(),
          type: z.enum(['request', 'response', 'error']).optional(),
          after_id: z.number().int().optional().describe('Only entries with an id greater than this; the oldest matching ones are returned first'),
          limit: z.number().int().min(1).max(500).optional().describe('Maximum entries to return (default 50)'),
          include_hex: z.boolean().optional().describe('Also include the raw payload as hex (it is always included when a payload could not be decoded)')
        },
        annotations: { readOnlyHint: true }
      },
      guard(({ messages, exclude_messages, direction, type, after_id, limit = 50, include_hex = false }) => {
        const ctx = getDefs()
        const only = messages ? new Set(messages.map((m) => resolveMessage(ctx, m).code)) : null
        const exclude = new Set((exclude_messages ?? []).map((m) => resolveMessage(ctx, m).code))
        const dir = direction === undefined ? null : direction === 'configurator_to_fc' ? 'toFc' : 'toCfg'
        const filtered = !!only || exclude.size > 0 || !!type
        const matched = capture.all().filter((e) => {
          if (after_id !== undefined && e.id <= after_id) return false
          if (dir && e.dir !== dir) return false
          if (e.kind !== 'msp' || e.code === undefined) return !filtered
          if (type && e.type !== type) return false
          if (only && !only.has(e.code)) return false
          return !exclude.has(e.code)
        })
        // With after_id the caller is paging forward; otherwise the most recent traffic is the interesting part.
        const page = after_id !== undefined ? matched.slice(0, limit) : matched.slice(-limit)
        return ok({
          matched: matched.length,
          returned: page.length,
          more_available: matched.length > page.length,
          last_id: page[page.length - 1]?.id ?? after_id ?? null,
          entries: page.map((e) => entryToJson(ctx, e, include_hex))
        })
      })
    )

    server.registerTool(
      'list_messages',
      {
        title: 'Search message definitions',
        description: 'Searches the loaded MSP message definitions by part of the name or description. Returns name, code and a one-line description.',
        inputSchema: {
          query: z.string().optional().describe('Text to look for in the name or description, e.g. "gps" or "battery". Omit to list everything.'),
          limit: z.number().int().min(1).max(400).optional().describe('Maximum results (default 60)')
        },
        annotations: { readOnlyHint: true }
      },
      guard(({ query, limit = 60 }) => {
        const ctx = getDefs()
        const q = (query ?? '').trim().toLowerCase()
        const byName = ctx.defs.messages.filter((m) => !q || m.name.toLowerCase().includes(q))
        const byText = q ? ctx.defs.messages.filter((m) => !m.name.toLowerCase().includes(q) && m.description.toLowerCase().includes(q)) : []
        const found = [...byName, ...byText]
        return ok({
          total: found.length,
          messages: found.slice(0, limit).map((m) => ({
            name: m.name,
            code: m.code,
            hex: hexCode(m.code),
            has_request_payload: m.variants.length ? m.variants.some((v) => v.request) : !!m.request,
            has_reply_payload: m.variants.length ? m.variants.some((v) => v.reply) : !!m.reply,
            description: m.description
          }))
        })
      })
    )

    server.registerTool(
      'describe_message',
      {
        title: 'Describe a message',
        description: 'Full definition of one MSP message: request and reply fields with types, units and descriptions, payload variants, and the values of every enum the fields use. Call this before send_msp to learn the field names.',
        inputSchema: { message: messageRef },
        annotations: { readOnlyHint: true }
      },
      guard(({ message }) => {
        const ctx = getDefs()
        const { code, msg } = resolveMessage(ctx, message)
        if (!msg) return fail(`Code ${code} (${hexCode(code)}) is not in the loaded definitions (${ctx.source}).`)
        const used = new Set<string>()
        for (const holder of [msg, ...msg.variants]) for (const part of [holder.request, holder.reply]) if (part) collectEnums(part.payload, used)
        const enums: Record<string, Record<string, number>> = {}
        for (const name of used) {
          const def = ctx.enums.get(name)
          if (def) enums[name] = Object.fromEntries(def.entries.map((e) => [e.name, e.value]))
        }
        return ok({
          name: msg.name,
          code: msg.code,
          hex: hexCode(msg.code),
          msp_version: msg.mspv,
          description: msg.description,
          notes: msg.notes || undefined,
          not_implemented: msg.notImplemented || undefined,
          replaced_by: msg.replacedBy ?? undefined,
          ...(msg.variants.length
            ? { variants: msg.variants.map((v) => ({ variant: v.key, description: v.description, request: partSummary(v.request), reply: partSummary(v.reply) })) }
            : { request: partSummary(msg.request), reply: partSummary(msg.reply) }),
          enums: Object.keys(enums).length ? enums : undefined
        })
      })
    )

    server.registerTool(
      'list_serial_ports',
      { title: 'Serial ports', description: 'Serial ports present on this computer, to find the flight controller for start_session.', inputSchema: {}, annotations: { readOnlyHint: true } },
      guard(async () => ok((await SerialPort.list()).map((p) => ({ path: p.path, description: (p as { friendlyName?: string }).friendlyName ?? p.manufacturer ?? null }))))
    )

    if (i2c) registerI2cReadTools(server, i2c, guard)

    if (!this.settings.allowWrite) return server

    server.registerTool(
      'send_msp',
      {
        title: 'Send an MSP message',
        description:
          'Builds an MSP frame from the definitions and sends it. By default it sends a request to the flight controller and waits for the reply, which is returned decoded. ' +
          'Give `fields` as an object keyed by field name (see describe_message); enum fields accept the member name or the number; repeating payloads take an array of objects. ' +
          'Queries without a request payload need no fields. This talks to a real aircraft: only send commands that change settings or drive outputs when the user asked for it.',
        inputSchema: {
          message: messageRef,
          fields: z.union([z.record(z.string(), z.unknown()), z.array(z.record(z.string(), z.unknown()))]).optional().describe('Payload field values by name'),
          payload_hex: z.string().optional().describe('Raw payload bytes as hex instead of `fields`, e.g. "01 00 FF"'),
          kind: z.enum(['request', 'response', 'error']).optional().describe('Frame type (default "request")'),
          target: z.enum(['fc', 'configurator']).optional().describe('Where to send it (default: requests to the fc, responses and errors to the configurator)'),
          variant: z.string().optional().describe('Variant key for messages that have several payload variants'),
          protocol: z.enum(['v1', 'v2', 'v2overv1']).optional().describe('MSP protocol version (default: the one the message is defined for)'),
          wait_for_reply_ms: z.number().int().min(0).max(10000).optional().describe('How long to wait for the reply to a request sent to the FC (default 1000, 0 = do not wait)'),
          hide_reply_from_configurator: z.boolean().optional().describe('Do not forward the FC reply to the configurator, which did not ask for it (default true)')
        },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
      },
      guard(async ({ message, fields, payload_hex, kind = 'request', target, variant, protocol, wait_for_reply_ms = 1000, hide_reply_from_configurator = true }) => {
        const ctx = getDefs()
        const { code, msg } = resolveMessage(ctx, message)
        const to = target ?? (kind === 'request' ? 'fc' : 'configurator')
        let payload: Uint8Array = new Uint8Array(0)

        if (payload_hex !== undefined) {
          if (fields !== undefined) return fail('Give either `fields` or `payload_hex`, not both.')
          const bytes = parseHex(payload_hex)
          if (!bytes) return fail('`payload_hex` is not valid hex.')
          payload = bytes
        } else if (kind !== 'error') {
          if (!msg) return fail(`Code ${code} is not in the loaded definitions, so it can only be sent with \`payload_hex\`.`)
          const partKind: PartKind = kind === 'request' ? 'request' : 'reply'
          let part: PartDef | null
          if (msg.variants.length) {
            const withPayload = msg.variants.filter((v) => partOf(v, partKind))
            const keys = fields && !Array.isArray(fields) ? Object.keys(fields) : []
            let chosen
            if (variant !== undefined) chosen = msg.variants.find((v) => v.key === variant)
            // No fields: the variant without a payload. Otherwise the first one that knows every given field.
            else if (fields === undefined) chosen = msg.variants.find((v) => !partOf(v, partKind)) ?? msg.variants[0]
            else chosen = withPayload.find((v) => keys.every((k) => partOf(v, partKind)!.payload.some((f) => f.name === k))) ?? withPayload[0]
            if (!chosen) return fail(`Unknown variant. ${msg.name} has: ${msg.variants.map((v) => `"${v.key}"`).join(', ')}`)
            part = partOf(chosen, partKind)
          } else {
            part = partOf(msg, partKind)
          }
          if (!part) {
            if (fields !== undefined) return fail(`${msg.name} has no ${partKind} payload, so it takes no fields.`)
          } else {
            const { form, problems } = formFromJson(part, fields ?? (part.repeating !== undefined ? [] : {}), ctx.enums)
            const encoded = encodeForm(part, form)
            const all = [...problems, ...encoded.errors.map((e) => e.message)]
            if (all.length) return fail(`Cannot build ${msg.name}:\n- ${all.join('\n- ')}\nUse describe_message to see the expected fields.`)
            payload = encoded.bytes
          }
        }

        const proto = protocol ?? (code > 254 || msg?.mspv === 2 ? 'v2' : 'v1')
        const frame = encodeMsp({ proto, type: kind, code, payload })
        const waiting = kind === 'request' && to === 'fc' && wait_for_reply_ms > 0
        const firstNewId = session.nextEntryId
        const replyPromise = waiting
          ? capture.waitFor((e) => e.id >= firstNewId && e.dir === 'toCfg' && e.kind === 'msp' && e.code === code && e.type !== 'request' && !e.injected, wait_for_reply_ms)
          : null
        const sentAt = performance.timeOrigin + performance.now()
        const sent = session.inject({ target: to === 'fc' ? 'fc' : 'cfg', bytes: frame, swallowReply: hide_reply_from_configurator && to === 'fc' && kind === 'request' })
        if (!sent.ok) return fail(`Not sent: ${sent.error ?? 'unknown error'}. Check get_status.`)

        const result: Record<string, unknown> = { sent: { message: msg?.name ?? null, code, to, type: kind, protocol: proto, payload_bytes: payload.length, frame_hex: toHex(frame) } }
        if (replyPromise) {
          const reply = await replyPromise
          result.reply = reply ? entryToJson(ctx, reply, false) : null
          if (reply) result.reply_after_ms = Number(Math.max(0, reply.ts - sentAt).toFixed(1))
          if (!reply) result.note = `No reply within ${wait_for_reply_ms} ms. The flight controller may not support this message or is busy.`
          else if (reply.type === 'error') result.note = 'The flight controller answered with an MSP error: the command is unsupported or the payload was rejected.'
        }
        return ok(result)
      })
    )

    server.registerTool(
      'start_session',
      {
        title: 'Start the proxy session',
        description:
          'Connects to the flight controller and starts listening for the configurator. Give either a serial port or a TCP host/port for the flight controller (TCP is for INAV SITL). Replaces a running session.',
        inputSchema: {
          fc_serial_port: z.string().optional().describe('Serial port of the flight controller, e.g. "COM5" or "/dev/ttyACM0"'),
          baud_rate: z.number().int().optional().describe('Serial baud rate (default 115200)'),
          fc_tcp_host: z.string().optional().describe('Host of a flight controller reachable over TCP'),
          fc_tcp_port: z.number().int().min(1).max(65535).optional(),
          configurator_protocol: z.enum(['tcp', 'udp']).optional().describe('Protocol the configurator connects with (default tcp)'),
          configurator_port: z.number().int().min(1).max(65535).optional().describe('Port to listen on for the configurator (default 5761)')
        },
        annotations: { readOnlyHint: false, openWorldHint: true }
      },
      guard(async ({ fc_serial_port, baud_rate = 115200, fc_tcp_host, fc_tcp_port, configurator_protocol = 'tcp', configurator_port = 5761 }) => {
        let fc: SessionConfig['fc']
        if (fc_serial_port) fc = { kind: 'serial', path: fc_serial_port, baudRate: baud_rate }
        else if (fc_tcp_host && fc_tcp_port) fc = { kind: 'tcp', host: fc_tcp_host, port: fc_tcp_port }
        else return fail('Give `fc_serial_port`, or both `fc_tcp_host` and `fc_tcp_port`. Use list_serial_ports to find the port.')
        const status = await session.start({ fc, net: { proto: configurator_protocol, host: '127.0.0.1', port: configurator_port }, dropClientOnFcLoss: true })
        // Opening the FC link is asynchronous; give it a moment so the answer reflects the outcome.
        await new Promise((r) => setTimeout(r, 600))
        const now = session.status()
        return ok({
          session_running: status.running,
          flight_controller: now.fc,
          flight_controller_error: now.fcError,
          configurator_address: `${configurator_protocol}://127.0.0.1:${configurator_port}`
        })
      })
    )

    server.registerTool(
      'stop_session',
      { title: 'Stop the proxy session', description: 'Closes the flight controller link and stops listening for the configurator. Captured traffic stays available.', inputSchema: {}, annotations: { readOnlyHint: false } },
      guard(async () => {
        await session.stop()
        return ok({ session_running: false })
      })
    )

    if (i2c) registerI2cWriteTools(server, i2c, guard)

    return server
  }
}
