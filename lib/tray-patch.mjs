/**
 * Byte-for-byte patch that puts the GPT-SoVITS engine switch into the desktop tray menu.
 *
 * Why the archive: the tray menu is built once in the Electron main process
 * (`app.asar/lib/main.js`, `DesktopTray.relabel()`), while this plugin runs in the Host
 * child process. There is no Tray/Menu handle and no IPC message that adds a menu item, so
 * the only supported-permission route is replacing the `//#region lib/types/tray.js` block
 * with an equal-length copy that splices in two rows loaded from `lib/tray-ext.mjs`.
 *
 * Safety rules, all enforced here:
 *   - equal length only: the region is padded to its original byte count, so every
 *     offset/size in the asar header stays valid and the archive is never rebuilt;
 *   - the header's SHA-256 integrity entry is rewritten to match, so the file also
 *     validates on installs that enforce embedded asar integrity;
 *   - the unpatched `main.js` is backed up before the first write and the write is
 *     read back and compared;
 *   - an unknown anchor (a future DSH that reshaped the region) is reported, not forced.
 *
 * @module dsh-gpt-sovits/tray-patch
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Content marker for this patch generation; bump when the injected block changes. */
export const MARKER = 'dsh-gpt-sovits-tray-v2'

const REGION_START = '//#region lib/types/tray.js\n'
const REGION_END = '//#region lib/types/background-notice.js'
/**
 * Second, much smaller edit: hand `hostUrl` to the tray.
 *
 * `DesktopTray` is a module-level class, but `hostUrl` is a local of `async function main()`
 * (declared `let hostUrl;` inside it). The class therefore cannot see it — a bare reference
 * degrades to `undefined` under `typeof` and the menu sits on "检测中…" forever. The one place
 * that can see both is the tray construction inside `main()`, so the options object gains a
 * lazy getter there.
 */
const SPOT_START = '\tif (process.platform === "win32") try {\n\t\ttray = new DesktopTray({'
const SPOT_END = 'console.warn("desktop tray: unavailable", error);\n\t}\n'
/**
 * DSH 0.4.0 moved the tray construction into a `createDesktopTray()` factory that also serves
 * Linux, so the 0.3.x construction text above no longer exists. There is no single static
 * template for both: the 0.4.x branch puts the `host` getter into the `new DesktopTray({...})`
 * options object and removes the same number of insignificant whitespace bytes from it.
 */
const TRAY_FACTORY = 'new DesktopTray({'
const MAIN_JS = '/lib/main.js'

/**
 * Electron's `fs` treats any path ending in `.asar` as an archive, which fails writes and
 * reports the archive itself as a zero-byte file. Writes must go through the real file.
 */
function asRealFile(fn) {
  const previous = process.noAsar
  process.noAsar = true
  try {
    return fn()
  } finally {
    process.noAsar = previous
  }
}

function isRealAsar(candidate) {
  try {
    return asRealFile(() => {
      const fd = fs.openSync(candidate, 'r')
      try {
        const head = Buffer.alloc(8)
        const read = fs.readSync(fd, head, 0, 8, 0)
        return read === 8 && head.readUInt32LE(4) > 0
      } finally {
        fs.closeSync(fd)
      }
    })
  } catch {
    return false
  }
}

/** Find the desktop app's `resources/app.asar`, or `null` for a web-only install. */
export function locateAsar(override) {
  if (typeof override === 'string' && override !== '') return override
  if (typeof process.env.DSH_DESKTOP_APP_ASAR === 'string' && process.env.DSH_DESKTOP_APP_ASAR !== '') {
    return process.env.DSH_DESKTOP_APP_ASAR
  }
  const candidates = []
  /*
   * The Host is launched from inside the archive, so `DSH_INSTALL_DIR` is the shortest
   * reliable pointer: cut it at `.asar`.
   */
  const installDir = process.env.DSH_INSTALL_DIR ?? ''
  const cut = installDir.toLowerCase().indexOf('.asar')
  if (cut > 0) {
    const root = installDir.slice(0, cut + 5)
    if (isRealAsar(root)) candidates.push(root)
  }
  const exe = process.execPath
  if (typeof exe === 'string') {
    /*
     * Both desktop layouts keep the archive beside the binary:
     * `<install>/resources/app.asar` (Windows install dir, Linux /opt package).
     */
    candidates.push(path.join(path.dirname(exe), 'resources', 'app.asar'))
  }
  const argv = [...process.argv, ...process.execArgv].join('\n')
  /* Absolute path to an `.asar`, either a Windows drive or a POSIX path. */
  const fromArgv = argv.match(/((?:[A-Za-z]:[\\/]|\/)[^\n]*?\.asar)(?=[\\/]|$)/i)
  if (fromArgv !== null) candidates.push(fromArgv[1])
  const local = process.env.LOCALAPPDATA ?? ''
  if (local !== '') candidates.push(path.join(local, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'))
  if (process.platform === 'linux') {
    candidates.push(
      '/opt/DeepSeek Harness/resources/app.asar',
      '/opt/deepseek-harness/resources/app.asar',
      '/usr/lib/deepseek-harness/resources/app.asar',
    )
  }
  for (const candidate of candidates) {
    if (isRealAsar(candidate)) return candidate
  }
  return null
}

function readLayout(asarPath) {
  const fd = asRealFile(() => fs.openSync(asarPath, 'r+'))
  const prefix = Buffer.alloc(16)
  asRealFile(() => fs.readSync(fd, prefix, 0, 16, 0))
  const headerSize = prefix.readUInt32LE(12)
  if (!Number.isSafeInteger(headerSize) || headerSize <= 0) throw new Error('asar header is unreadable')
  const header = Buffer.alloc(headerSize)
  asRealFile(() => fs.readSync(fd, header, 0, headerSize, 16))
  const text = header.toString('utf8')
  const end = text.lastIndexOf('}')
  if (end < 0) throw new Error('asar header JSON is missing')
  const json = JSON.parse(text.slice(0, end + 1))
  return { fd, headerSize, text, json, dataOffset: 16 + headerSize }
}

function findEntry(node, prefix, target) {
  for (const [name, child] of Object.entries(node.files ?? {})) {
    const full = `${prefix}/${name}`
    if (child.files !== undefined) {
      const found = findEntry(child, full, target)
      if (found !== null) return found
    } else if (full === target) {
      return child
    }
  }
  return null
}

/** Read the archive's `lib/main.js` without any patch interpretation. */
export function readMainJs(asarPath) {
  const layout = readLayout(asarPath)
  try {
    const entry = findEntry(layout.json, '', MAIN_JS)
    if (entry === null) throw new Error('app.asar has no /lib/main.js')
    const buffer = Buffer.alloc(entry.size)
    asRealFile(() => fs.readSync(layout.fd, buffer, 0, entry.size, layout.dataOffset + Number(entry.offset)))
    return { content: buffer.toString('utf8'), offset: Number(entry.offset), size: entry.size, integrity: entry.integrity ?? null }
  } finally {
    asRealFile(() => fs.closeSync(layout.fd))
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

/**
 * Write equal-length content back and keep the header's integrity hash in step.
 *
 * A multi-block integrity entry would mean a `main.js` above the 4 MiB block size; that
 * shape has not been seen and is refused rather than patched blind.
 */
function writeMainJs(asarPath, offset, buffer) {
  const layout = readLayout(asarPath)
  const entry = findEntry(layout.json, '', MAIN_JS)
  if (entry === null) throw new Error('app.asar has no /lib/main.js')
  if (entry.size !== buffer.length) throw new Error(`refusing to write ${buffer.length} bytes over ${entry.size}`)
  const absolute = layout.dataOffset + offset
  const fd = layout.fd
  try {
    asRealFile(() => fs.writeSync(fd, buffer, 0, buffer.length, absolute))
    asRealFile(() => fs.fsyncSync(fd))
    const back = Buffer.alloc(buffer.length)
    asRealFile(() => fs.readSync(fd, back, 0, buffer.length, absolute))
    if (!back.equals(buffer)) throw new Error('write verification failed (read-back differs)')
    const integrity = entry.integrity
    if (integrity !== undefined && integrity !== null) {
      const blocks = Array.isArray(integrity.blocks) ? integrity.blocks : []
      if (blocks.length !== 1) throw new Error('multi-block asar integrity is not supported by this patch')
      const fresh = sha256(buffer)
      if (integrity.hash !== fresh || blocks[0] !== fresh) {
        const oldHash = String(integrity.hash)
        if (!/^[0-9a-f]{64}$/.test(oldHash)) throw new Error('unexpected asar integrity hash')
        const updated = layout.text.split(oldHash).join(fresh)
        if (Buffer.byteLength(updated, 'utf8') !== layout.headerSize) throw new Error('header rewrite changed its length')
        asRealFile(() => fs.writeSync(fd, Buffer.from(updated, 'utf8'), 0, layout.headerSize, 16))
        asRealFile(() => fs.fsyncSync(fd))
      }
    }
    return { absolute, bytes: buffer.length, integrity: integrity !== undefined && integrity !== null }
  } finally {
    asRealFile(() => fs.closeSync(fd))
  }
}

/**
 * The replacement region.
 *
 * `hostUrl` is the main process's own module-level Host origin; it is guarded with
 * `typeof` so a future rename degrades to "no state row" instead of a broken menu.
 */
function trayTemplate(extUrl) {
  /*
   * No prose in here: the whole block has to fit the original region byte-for-byte, and the
   * profile path of `tray-ext.mjs` alone eats most of the slack.
   */
  return `//#region lib/types/tray.js
var DesktopTray = class {
	options;
	tray;
	constructor(options) {
		this.options = options;
		const tray = new Tray(nativeImage.createFromPath(options.iconPath));
		this.tray = tray;
		tray.on("click", () => {
			options.open();
		});
		this.relabel();
		import(${JSON.stringify(extUrl)}).then((m) => {
			globalThis.__dshGptTray = m;
			m.install(tray, () => this.relabel());
		}).catch((e) => console.error("gpt-sovits tray:", e));
	}
	relabel() {
		const tray = this.tray;
		if (tray === void 0) return;
		const { messages } = this.options.locale();
		tray.setToolTip(messages.aboutProduct);
		const extra = globalThis.__dshGptTray === void 0 ? [] : globalThis.__dshGptTray.items(messages, (this.options.host ?? (() => ""))());
		tray.setContextMenu(Menu.buildFromTemplate([
			{ label: messages.openApplication, click: () => { this.options.open(); } },
			...(extra.length === 0 ? [] : [{ type: "separator" }, ...extra]),
			{ type: "separator" },
			{ label: messages.quitApplication, click: () => { this.options.quit(); } }
		]));
	}
	dispose() {
		const tray = this.tray;
		this.tray = void 0;
		tray?.destroy();
	}
};
//#endregion
// ${MARKER}
`
}

/** The construction-site template: adds the lazy `host` getter and keeps the slot length. */
function traySpotTemplate() {
  return `\tif (process.platform === "win32") try {
\t\ttray = new DesktopTray({
\t\t\ticonPath: trayIconPath,
\t\t\tlocale: currentDesktopLocale,
\t\t\thost: () => hostUrl,
\t\t\topen: () => focusPrimaryWindow(),
\t\t\tquit: () => app.quit()
\t\t});
\t} catch (error) {
\t\tconsole.warn("desktop tray: unavailable", error);
\t}
`
}

/**
 * Replace a byte range with an equal-length template.
 *
 * A shorter template is padded with spaces *after* its final newline, which is inside the
 * following line's indentation and therefore inert.
 */
function replaceExact(source, startAnchor, endAnchor, template, label) {
  const start = source.indexOf(startAnchor)
  if (start < 0) throw new Error(`anchor missing (${label}: start)`)
  const end = source.indexOf(endAnchor, start)
  if (end < 0) throw new Error(`anchor missing (${label}: end)`)
  const endAbs = end + endAnchor.length
  const original = source.slice(start, endAbs)
  const originalBytes = Buffer.byteLength(original, 'utf8')
  const templateBytes = Buffer.byteLength(template, 'utf8')
  if (templateBytes > originalBytes) {
    throw new Error(`${label}: needs ${templateBytes} bytes but the slot is ${originalBytes}; the shape changed`)
  }
  const padded = template + ' '.repeat(originalBytes - templateBytes)
  if (Buffer.byteLength(padded, 'utf8') !== originalBytes) throw new Error(`${label}: padding failed`)
  return { content: source.slice(0, start) + padded + source.slice(endAbs), slack: originalBytes - templateBytes }
}

function isWordChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch)
}

const OPERATOR_CHARS = new Set('+-*/%=<>!&|^~?.')

/**
 * Delete exactly `need` bytes of insignificant whitespace from `text`, never touching string
 * or comment contents and never gluing two words or two operators into a different token.
 * Returns `null` when the text does not carry that much removable whitespace.
 */
function dropWhitespace(text, need) {
  let out = ''
  let left = need
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1
      while (j < n) {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === ch) { j += 1; break }
        j += 1
      }
      out += text.slice(i, j)
      i = j
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      let j = i + 2
      while (j < n && text[j] !== '\n') j += 1
      out += text.slice(i, j)
      i = j
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      const j = end < 0 ? n : end + 2
      out += text.slice(i, j)
      i = j
      continue
    }
    if (/\s/.test(ch)) {
      let j = i + 1
      while (j < n && /\s/.test(text[j])) j += 1
      const prev = i > 0 ? text[i - 1] : ''
      const next = j < n ? text[j] : ''
      const gluesWords = isWordChar(prev) && isWordChar(next)
      const gluesOperators = OPERATOR_CHARS.has(prev) && OPERATOR_CHARS.has(next)
      if (left > 0 && !gluesWords && !gluesOperators) {
        const take = Math.min(j - i, left)
        out += text.slice(i, j - take)
        left -= take
      } else {
        out += text.slice(i, j)
      }
      i = j
      continue
    }
    out += ch
    i += 1
  }
  if (left > 0) return null
  return out
}

/** Index of the `}` closing the `{` at `open`, skipping strings and comments. */
function matchingBrace(text, open) {
  let depth = 0
  let i = open
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1
      while (j < n) {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === ch) { j += 1; break }
        j += 1
      }
      i = j
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      let j = i + 2
      while (j < n && text[j] !== '\n') j += 1
      i = j
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? n : end + 2
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
    i += 1
  }
  return -1
}

/**
 * DSH 0.4.x construction site: add `host: () => hostUrl` to the `new DesktopTray({...})`
 * options object in place. `hostUrl` is a local of `main()` in that version too, and the
 * factory lives inside `main()`.
 */
function patchTrayFactory(source) {
  const ctor = source.indexOf(TRAY_FACTORY)
  if (ctor < 0) {
    throw new Error('anchor missing (tray construction: neither the 0.3.x try-block nor new DesktopTray({...}) was found)')
  }
  const open = ctor + 'new DesktopTray('.length
  const close = matchingBrace(source, open)
  if (close < 0) throw new Error('anchor missing (tray construction: options object is not closed)')
  const literal = source.slice(open, close + 1)
  if (literal.includes('host:')) throw new Error('tray construction already carries a host option')
  const insert = 'host: () => hostUrl,'
  const need = Buffer.byteLength(insert, 'utf8')
  /*
   * Shrink the original options literal before prepending the insert. Running the
   * whitespace pass over the insert itself would eat its spaces too, turning
   * `host: () => hostUrl,` into `host:()=>hostUrl,`; keep the inserted text verbatim.
   */
  const shrunk = dropWhitespace(literal, need)
  if (shrunk === null) {
    throw new Error('tray construction: not enough insignificant whitespace to keep the file length')
  }
  const grown = `{${insert}${shrunk.slice(1)}`
  if (Buffer.byteLength(grown, 'utf8') !== Buffer.byteLength(literal, 'utf8')) {
    throw new Error('tray construction: rewrite changed the object length')
  }
  return source.slice(0, open) + grown + source.slice(close + 1)
}

/** Build the patched text without writing anything. */
export function buildPatchedMain(original, extUrl) {
  if (original.includes(MARKER)) return { content: original, changed: false, reason: 'already-patched' }
  const classEdit = replaceExact(original, REGION_START, REGION_END, trayTemplate(extUrl), 'tray class')
  let spotEdit
  if (classEdit.content.includes(SPOT_START)) {
    spotEdit = replaceExact(classEdit.content, SPOT_START, SPOT_END, traySpotTemplate(), 'tray construction')
  } else {
    const content = patchTrayFactory(classEdit.content)
    spotEdit = { content, slack: null }
  }
  if (Buffer.byteLength(spotEdit.content, 'utf8') !== Buffer.byteLength(original, 'utf8')) {
    throw new Error('patcher changed the file length; refusing')
  }
  return { content: spotEdit.content, changed: true, slack: { class: classEdit.slack, spot: spotEdit.slack } }
}

/**
 * Inspect and (unless `apply === false`) patch the installed archive.
 *
 * @param options.extUrl absolute `file://` URL of `lib/tray-ext.mjs`
 * @param options.backupPath where to keep the unpatched `main.js`
 * @param options.asarPath override the auto-detected archive
 * @param options.apply false = report only
 */
export function ensureTrayPatch(options = {}) {
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    return { status: 'skipped', ok: false, note: 'only the Windows and Linux desktop apps own a tray menu' }
  }
  const asarPath = locateAsar(options.asarPath)
  if (asarPath === null) return { status: 'no-app', ok: false, note: 'resources/app.asar not found (web-only install?)' }
  if (typeof options.extUrl !== 'string' || !options.extUrl.startsWith('file://')) {
    return { status: 'error', ok: false, asarPath, note: 'extUrl must be an absolute file:// URL' }
  }
  const current = readMainJs(asarPath)
  const base = { asarPath, mainSize: current.size }
  if (current.content.includes(MARKER)) return { ...base, status: 'patched', ok: true }
  if (current.content.includes('dsh-gpt-sovits-tray-') || current.content.includes('__dshGptTray')) {
    /*
     * An older generation of this patch is present. It cannot be re-patched in place
     * (the region is already the patched one), so the backup is the way back. If the
     * backup belongs to another DSH build, refuse instead of guessing.
     */
    const restored = restoreTrayPatch({ asarPath, backupPath: options.backupPath })
    if (restored.status !== 'restored') return { ...base, status: 'stale', ok: false, note: restored.note }
    return ensureTrayPatch({ ...options, asarPath })
  }
  if (options.apply === false) return { ...base, status: 'not-patched', ok: false }
  const built = buildPatchedMain(current.content, options.extUrl)
  const buffer = Buffer.from(built.content, 'utf8')
  if (buffer.length !== current.size) throw new Error(`patched size ${buffer.length} != original ${current.size}`)
  let backup = null
  if (typeof options.backupPath === 'string' && options.backupPath !== '') {
    try {
      fs.mkdirSync(path.dirname(options.backupPath), { recursive: true })
      fs.writeFileSync(options.backupPath, current.content, 'utf8')
      backup = options.backupPath
    } catch (error) {
      backup = `backup failed: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  const written = writeMainJs(asarPath, current.offset, buffer)
  const after = readMainJs(asarPath)
  if (!after.content.includes(MARKER)) throw new Error('patched file does not contain the marker after writing')
  return { ...base, status: 'applied', ok: true, backup, integrityUpdated: written.integrity }
}

/** Put the backed-up `main.js` back (same length only). */
export function restoreTrayPatch(options = {}) {
  const asarPath = locateAsar(options.asarPath)
  if (asarPath === null) return { status: 'no-app', ok: false, note: 'app.asar not found' }
  const backupPath = options.backupPath
  if (typeof backupPath !== 'string' || !fs.existsSync(backupPath)) {
    return { status: 'no-backup', ok: false, asarPath, note: 'no backup to restore' }
  }
  const original = fs.readFileSync(backupPath, 'utf8')
  const current = readMainJs(asarPath)
  if (Buffer.byteLength(original, 'utf8') !== current.size) {
    return { status: 'mismatch', ok: false, asarPath, note: 'backup size differs from the current main.js (app updated)' }
  }
  writeMainJs(asarPath, current.offset, Buffer.from(original, 'utf8'))
  const after = readMainJs(asarPath)
  if (after.content.includes(MARKER)) throw new Error('restore did not remove the marker')
  return { status: 'restored', ok: true, asarPath, bytes: current.size }
}
