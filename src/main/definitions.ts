import { promises as fs } from 'node:fs'
import bundledEnums from '@shared/assets/inav_enums.json'
import bundledMessages from '@shared/assets/msp_messages.json'
import { loadEnums, type EnumTable } from '@shared/defs/enums'
import { loadDefinitions, type Definitions } from '@shared/defs/schema'
import type { CustomDefinitions } from '@shared/types'

export interface DefsContext {
  defs: Definitions
  enums: EnumTable
  source: string
}

const enums = loadEnums(bundledEnums)
const bundled: DefsContext = { defs: loadDefinitions(bundledMessages), enums, source: 'msp_messages.json (bundled)' }
let current: DefsContext = bundled

/** Definitions the main process decodes with: the user's custom file when one is loaded, else the bundled copy. */
export function getDefs(): DefsContext {
  return current
}

export async function readCustomDefinitions(file: string): Promise<CustomDefinitions | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as CustomDefinitions
  } catch {
    return null
  }
}

/** Re-reads the stored custom definition file; falls back to the bundled one when it is missing or invalid. */
export async function reloadDefs(file: string): Promise<void> {
  const custom = await readCustomDefinitions(file)
  current = bundled
  if (!custom) return
  try {
    current = { defs: loadDefinitions(JSON.parse(custom.text)), enums, source: custom.fileName }
  } catch {
    // The renderer reports the problem to the user; keep decoding with the bundled file.
  }
}
