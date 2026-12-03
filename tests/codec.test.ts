import { describe, expect, it } from 'vitest'
import { parseHex } from '@shared/msp'
import messagesJson from '../src/shared/assets/msp_messages.json'
import enumsJson from '../src/shared/assets/inav_enums.json'
import { decodePayload, summarize, type DecodedNode } from '../src/shared/defs/decode'
import { defaultForm, encodeForm, formFromDecoded } from '../src/shared/defs/encode'
import { loadEnums } from '../src/shared/defs/enums'
import { loadDefinitions, partOf, type PartKind } from '../src/shared/defs/schema'

const defs = loadDefinitions(messagesJson)
const enums = loadEnums(enumsJson)
const byName = (nodes: DecodedNode[], name: string): DecodedNode => {
  const node = nodes.find((n) => n.name === name)
  if (!node) throw new Error(`no node ${name}`)
  return node
}

describe('definitions', () => {
  it('loads the bundled INAV files', () => {
    expect(defs.messages.length).toBeGreaterThan(250)
    expect(defs.byCode.get(1)?.name).toBe('MSP_API_VERSION')
    expect(enums.get('videoSystem_e')?.byValue.get(1)).toBe('VIDEO_SYSTEM_PAL')
    expect(enums.get('armingFlag_e')?.isFlags).toBe(true)
    expect(enums.get('features_e')?.entries.find((e) => e.name === 'FEATURE_FW_AUTOTRIM')?.value).toBe(2 ** 31)
  })

  it('rejects files that are not message definitions', () => {
    expect(() => loadDefinitions({ foo: 1 })).toThrow(/messages/)
    expect(() => loadDefinitions({ messages: { X: { code: 'a' } } })).toThrow(/code/)
  })
})

describe('decodePayload', () => {
  it('decodes MSP_API_VERSION', () => {
    const res = decodePayload(defs.byName.get('MSP_API_VERSION')!, 'reply', Uint8Array.of(0, 2, 5), enums)
    expect(res.error).toBeUndefined()
    expect(res.leftover).toBe(0)
    expect(res.nodes.map((n) => n.value)).toEqual([0, 2, 5])
    expect(summarize(res, Uint8Array.of(0, 2, 5))).toBe('mspProtocolVersion=0, apiVersionMajor=2, apiVersionMinor=5')
  })

  it('decodes fixed strings and length-prefixed trailing strings (MSP_BOARD_INFO)', () => {
    const payload = Uint8Array.from([...'MATK'].map((c) => c.charCodeAt(0)).concat([1, 0, 2, 3, 4], [...'F405'].map((c) => c.charCodeAt(0))))
    const res = decodePayload(defs.byName.get('MSP_BOARD_INFO')!, 'reply', payload, enums)
    expect(res.error).toBeUndefined()
    expect(byName(res.nodes, 'boardIdentifier').value).toBe('MATK')
    expect(byName(res.nodes, 'hardwareRevision').value).toBe(1)
    expect(byName(res.nodes, 'targetName').value).toBe('F405')
    expect(res.leftover).toBe(0)
  })

  it('decodes a repeating payload (MSP_MODE_RANGES)', () => {
    const res = decodePayload(defs.byName.get('MSP_MODE_RANGES')!, 'reply', Uint8Array.of(0, 0, 32, 48, 1, 1, 0, 48), enums)
    expect(res.repeating).toBe(true)
    expect(res.nodes).toHaveLength(2)
    expect(res.nodes[1].children?.map((n) => n.value)).toEqual([1, 1, 0, 48])
  })

  it('decodes nested groups driven by a count field (MSP2_INAV_DRONECAN_NODES)', () => {
    const msg = defs.byName.get('MSP2_INAV_DRONECAN_NODES')!
    const node = [42, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0]
    const res = decodePayload(msg, 'reply', Uint8Array.from([2, ...node, ...node]), enums)
    expect(res.error).toBeUndefined()
    expect(res.leftover).toBe(0)
    const group = res.nodes[1]
    expect(group.kind).toBe('group')
    expect(group.children).toHaveLength(2)
    expect(group.children![1].children![0].value).toBe(42)
  })

  it('picks the matching variant', () => {
    const msg = defs.byName.get('MSP2_COMMON_SET_TZ')!
    expect(decodePayload(msg, 'request', Uint8Array.of(60, 0), enums).variant?.key).toBe('dataSize == 2')
    const three = decodePayload(msg, 'request', Uint8Array.of(60, 0, 1), enums)
    expect(three.variant?.key).toBe('dataSize == 3')
    expect(three.nodes.map((n) => n.value)).toEqual([60, 1])
  })

  it('marks omitted optional fields and reports truncated payloads', () => {
    const msg = defs.byName.get('MSP_SET_RC_TUNING')!
    const full = encodeForm(msg.request, defaultForm(msg.request!, enums)).bytes
    const short = decodePayload(msg, 'request', full.subarray(0, full.length - 1), enums)
    expect(short.error).toBeUndefined()
    expect(short.nodes.at(-1)?.missing).toBe(true)
    const broken = decodePayload(defs.byName.get('MSP_API_VERSION')!, 'reply', Uint8Array.of(0), enums)
    expect(broken.error).toMatch(/too short/)
  })

  it('resolves enum names and reports extra bytes', () => {
    const msg = defs.byName.get('MSP2_INAV_TIMER_OUTPUT_MODE')!
    const res = decodePayload(msg, 'reply', Uint8Array.of(3, 2), enums)
    expect(res.nodes.at(-1)?.children?.at(-1)?.detail ?? res.nodes.at(-1)?.detail).toBe('OUTPUT_MODE_SERVOS')
    const extra = decodePayload(defs.byName.get('MSP_API_VERSION')!, 'reply', Uint8Array.of(0, 2, 5, 9, 9), enums)
    expect(extra.leftover).toBe(2)
  })
})

describe('builder encoding', () => {
  it('round-trips the default form of every message through the decoder', () => {
    const problems: string[] = []
    for (const msg of defs.messages) {
      const holders = msg.variants.length ? msg.variants.map((v) => ({ holder: v, key: v.key as string | undefined })) : [{ holder: msg, key: undefined }]
      for (const { holder, key } of holders) {
        for (const kind of ['request', 'reply'] as PartKind[]) {
          const part = partOf(holder, kind)
          if (!part) continue
          const where = `${msg.name}${key ? ` [${key}]` : ''} ${kind}`
          const encoded = encodeForm(part, defaultForm(part, enums))
          if (encoded.errors.length) problems.push(`${where}: encode ${encoded.errors[0].message}`)
          const decoded = decodePayload(msg, kind, encoded.bytes, enums, key)
          if (decoded.error || decoded.leftover) problems.push(`${where}: decode ${decoded.error ?? `leftover ${decoded.leftover}`}`)
          const form = formFromDecoded(decoded, enums)
          if (!form) continue
          const again = encodeForm(part, form)
          if (again.errors.length || again.bytes.join() !== encoded.bytes.join()) problems.push(`${where}: re-encode differs`)
        }
      }
    }
    expect(problems).toEqual([])
  })

  it('validates ranges and formats', () => {
    const msg = defs.byName.get('MSP_SET_NAME')!
    const form = defaultForm(msg.request!, enums)
    form.items[0][0] = { t: 'v', text: 'QUAD', on: true }
    expect(Array.from(encodeForm(msg.request, form).bytes)).toEqual([81, 85, 65, 68])

    const api = defs.byName.get('MSP_API_VERSION')!
    const bad = defaultForm(api.reply!, enums)
    bad.items[0][0] = { t: 'v', text: '256', on: true }
    bad.items[0][1] = { t: 'v', text: 'abc', on: true }
    bad.items[0][2] = { t: 'v', text: '0x7F', on: true }
    const res = encodeForm(api.reply, bad)
    expect(res.errors).toHaveLength(2)
    expect(res.bytes[2]).toBe(0x7f)
  })

  it('keeps count fields in sync with repeating groups', () => {
    const msg = defs.byName.get('MSP2_INAV_QUERY_OUTPUT_ASSIGNMENT')!
    const variant = msg.variants.find((v) => v.request)!
    const form = defaultForm(variant.request!, enums)
    const group = form.items[0][1]
    if (group.t !== 'g') throw new Error('expected group')
    group.items.push(group.items[0].map((v) => ({ ...v })), group.items[0].map((v) => ({ ...v })))
    const bytes = encodeForm(variant.request, form).bytes
    expect(bytes[0]).toBe(3)
    expect(bytes.length).toBe(1 + 3 * 2)
  })

  it('parses hex helper input', () => {
    expect(parseHex('01 02')).toEqual(Uint8Array.of(1, 2))
  })
})
