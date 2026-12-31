/**
 * The weights the engine loads from its own startup yaml.
 *
 * `api_v2.py` reads its yaml at boot and loads those two weight files for the
 * default voice. The plugin normally does not know what the engine holds, so it
 * marks the pair as `unknown` and re-sends `/set_gpt_weights` and
 * `/set_sovits_weights` before the first synthesis — reloading 300+ MB of
 * weights for nothing when the yaml already names the selected voice. Reading
 * the yaml lets the host prime its cache instead.
 *
 * @module dsh-gpt-sovits/startup-weights
 */

import { existsSync, readFileSync } from 'node:fs'

/** Normalize a weight path only enough to compare two relative spellings. */
export function normalizeWeightPath(value) {
  if (typeof value !== 'string') return ''
  return value
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/')
}

/**
 * Read `t2s_weights_path` and `vits_weights_path` from the `custom` section.
 *
 * YAML is not parsed in full: only the two scalar lines under `custom:` are
 * wanted, and the file is written by the engine itself. A missing or malformed
 * file returns `null`, which callers read as "do not prime".
 */
export function readStartupWeights(yamlPath) {
  if (typeof yamlPath !== 'string' || yamlPath === '') return null
  try {
    if (!existsSync(yamlPath)) return null
    const text = readFileSync(yamlPath, 'utf8')
    let gpt = ''
    let sovits = ''
    let inCustom = false
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/\r$/, '')
      if (/^\S/.test(line)) {
        inCustom = /^custom\s*:\s*(#.*)?$/.test(line)
        continue
      }
      if (!inCustom) continue
      const match = /^\s+(t2s_weights_path|vits_weights_path)\s*:\s*(.*)$/.exec(line)
      if (match === null) continue
      let value = match[2].trim()
      if (value.startsWith('#')) value = ''
      if (value.startsWith('"')) {
        try {
          value = JSON.parse(value)
        } catch {
          value = value.slice(1).replace(/"\s*$/, '')
        }
      } else if (value.startsWith("'")) {
        value = value.slice(1).replace(/'\s*$/, '').replace(/''/g, "'")
      } else {
        value = value.replace(/\s+#.*$/, '').trim()
      }
      if (match[1] === 't2s_weights_path') gpt = value
      else sovits = value
    }
    if (gpt === '' && sovits === '') return null
    return { gpt, sovits }
  } catch {
    return null
  }
}

/**
 * Values to seed the host's `activeGpt` / `activeSovits` cache with, given the
 * preset the next synthesis will use. A side that does not match stays
 * `undefined`, so the host falls back to issuing the setter call.
 */
export function primeActiveWeights(voice, startup) {
  if (voice === null || typeof voice !== 'object') return {}
  if (startup === null || typeof startup !== 'object') return {}
  const out = {}
  const gpt = normalizeWeightPath(voice.gptWeights)
  const sovits = normalizeWeightPath(voice.sovitsWeights)
  if (gpt !== '' && gpt === normalizeWeightPath(startup.gpt)) out.gpt = voice.gptWeights
  if (sovits !== '' && sovits === normalizeWeightPath(startup.sovits)) out.sovits = voice.sovitsWeights
  return out
}
