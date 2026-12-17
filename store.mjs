// store.mjs — the on-disk usage cache for auth.usage: one JSON file in magpie's
// config folder (the plugin host runs there), keyed by a hash of the gateway base
// and API key (the key itself is never written). Reads and writes are synchronous
// and best-effort: when the file cannot be written, the plugin keeps the same
// state in memory for the life of the host.

import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"

import { isObj, sanitizeUsageEntry } from "./core.mjs"

export const USAGE_STATE_VERSION = 1
export const USAGE_STATE_FILE = "volcano-gateway-usage-cache.json"

// file -> { state, dirty, removed }:
//   state   the newest accounts this process knows (sanitized entries)
//   dirty   the last write failed, so state applies in memory until a write works
//   removed account ids forgotten while dirty (a stale file must not bring them back)
const memory = new Map()

/** defaultUsageStateFile is the cache file in the host's working directory (magpie's config folder). */
export function defaultUsageStateFile() {
  return path.join(process.cwd(), USAGE_STATE_FILE)
}

/** resolveUsageStateFile turns options.cacheFile (absolute or relative) into a path, else the default. */
export function resolveUsageStateFile(cacheFile) {
  const s = typeof cacheFile === "string" ? cacheFile.trim() : ""
  return s ? path.resolve(s) : defaultUsageStateFile()
}

/** usageAccountId is the state key for one gateway base + API key: a SHA-256 hash, never the key. */
export function usageAccountId(base, key) {
  return crypto.createHash("sha256").update(`${base}\n${key}`).digest("hex")
}

function emptyState() {
  return { version: USAGE_STATE_VERSION, accounts: Object.create(null) }
}

// readDiskState says what is on disk: a parsed state, or why there is none
// ("missing" = the user deleted it; "corrupt" = unreadable JSON/shape; "error" = cannot read it).
function readDiskState(file) {
  let text
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (e) {
    return { state: null, reason: e?.code === "ENOENT" ? "missing" : "error" }
  }
  try {
    const data = JSON.parse(text)
    if (!isObj(data) || !isObj(data.accounts)) return { state: null, reason: "corrupt" }
    return { state: { version: USAGE_STATE_VERSION, accounts: data.accounts }, reason: "" }
  } catch {
    return { state: null, reason: "corrupt" }
  }
}

// mergeAccounts sanitizes both sides and keeps the newer entry per account. When
// `removed` is given (a failed write left deletions in memory), those ids are
// dropped from the file even if it still carries them.
function mergeAccounts(diskAccounts, memState, removed) {
  const accounts = Object.create(null)
  for (const [id, raw] of Object.entries(diskAccounts ?? {})) {
    if (removed?.has(id)) continue
    const entry = sanitizeUsageEntry(raw)
    if (entry) accounts[id] = entry
  }
  for (const [id, raw] of Object.entries(memState?.accounts ?? {})) {
    const entry = sanitizeUsageEntry(raw)
    if (!entry) continue
    const fromDisk = accounts[id]
    const entryAt = Math.max(entry.attemptedAt || 0, entry.updatedAt || 0)
    const diskAt = fromDisk ? Math.max(fromDisk.attemptedAt || 0, fromDisk.updatedAt || 0) : -1
    if (!fromDisk || entryAt > diskAt) accounts[id] = entry
  }
  return accounts
}

// currentState prefers the file (shared by every magpie process). A clean
// in-process mirror is just what was last written, so the file wins and a
// deleted or corrupt file with no failed write is an empty cache. After a
// failed write the dirty memory is merged over the file, with tombstones
// keeping accounts forgotten while dirty from being read back.
function currentState(file) {
  const disk = readDiskState(file)
  const mem = memory.get(file)
  if (!disk.state) {
    if (mem && (mem.dirty || disk.reason === "error")) return mem.state
    if (mem) memory.delete(file)
    return emptyState()
  }
  if (!mem || !mem.dirty) {
    return { version: USAGE_STATE_VERSION, accounts: mergeAccounts(disk.state.accounts) }
  }
  return {
    version: USAGE_STATE_VERSION,
    accounts: mergeAccounts(disk.state.accounts, mem.state, mem.removed),
  }
}

// A short cross-process lock (a sibling .lock file made with O_EXCL) keeps two
// magpie processes from overwriting each other's snapshot. It is best-effort: if
// the lock cannot be taken within a short wait the update still runs.
const LOCK_STALE_MS = 5_000
const LOCK_WAIT_MS = 500
const LOCK_STEP_MS = 5

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {}
}

function acquireLock(file) {
  const lock = `${file}.lock`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
  } catch {}
  const started = Date.now()
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx")
      fs.closeSync(fd)
      return () => {
        try {
          fs.rmSync(lock, { force: true })
        } catch {}
      }
    } catch (e) {
      // Windows can report EPERM/EACCES/EBUSY instead of EEXIST while the lock
      // file is being removed; all of these mean "taken, try again shortly".
      const held = e?.code === "EEXIST" || e?.code === "EPERM" || e?.code === "EACCES" || e?.code === "EBUSY"
      if (!held) return null
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { force: true })
          continue
        }
      } catch {}
      if (Date.now() - started >= LOCK_WAIT_MS) return null
      sleepSync(LOCK_STEP_MS)
    }
  }
}

function writeFileState(file, state) {
  const json = JSON.stringify(state, null, 2)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, json, "utf8")
    try {
      fs.renameSync(tmp, file)
      return true
    } catch {
      try {
        fs.rmSync(tmp, { force: true })
      } catch {}
      // Windows can refuse to rename over a file another process has open: write in place.
      fs.writeFileSync(file, json, "utf8")
      return true
    }
  } catch {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
    return false
  }
}

/** readUsageAccount returns one account's sanitized cache entry, or null. */
export function readUsageAccount(file, id) {
  const state = currentState(file)
  if (!(id in state.accounts)) return null
  return sanitizeUsageEntry(state.accounts[id])
}

function applyUpdate(file, id, updater, state) {
  const prev = id in state.accounts ? sanitizeUsageEntry(state.accounts[id]) : null
  const nextRaw = typeof updater === "function" ? updater(prev) : null
  const next = nextRaw == null ? null : sanitizeUsageEntry(nextRaw)
  const accounts = Object.create(null)
  for (const [k, v] of Object.entries(state.accounts)) {
    if (k === id) continue
    const e = sanitizeUsageEntry(v)
    if (e) accounts[k] = e
  }
  if (next) accounts[id] = next
  const out = { version: USAGE_STATE_VERSION, accounts }
  const previous = memory.get(file)
  const removed = new Set(previous?.dirty ? previous.removed : [])
  for (const k of Object.keys(state.accounts)) if (!(k in accounts)) removed.add(k)
  for (const k of Object.keys(accounts)) removed.delete(k)
  const written = writeFileState(file, out)
  memory.set(file, { state: out, dirty: !written, removed: written ? new Set() : removed })
  return next
}

/**
 * updateUsageAccount reads the current state under a short cross-process lock,
 * applies updater(previous) to one account (returning null removes it), saves the
 * state in memory and writes the file. It returns the sanitized new entry (or null).
 */
export function updateUsageAccount(file, id, updater) {
  const release = acquireLock(file)
  try {
    return applyUpdate(file, id, updater, currentState(file))
  } finally {
    release?.()
  }
}

/** forgetUsageAccount removes an account's entry (a fresh sign-in), without creating a file when there is none. */
export function forgetUsageAccount(file, id) {
  const release = acquireLock(file)
  try {
    const state = currentState(file)
    if (!(id in state.accounts)) return
    applyUpdate(file, id, () => null, state)
  } finally {
    release?.()
  }
}

/** Test-only: drop the in-process mirror so the next read comes from the file (a simulated restart). */
export function _resetUsageMemory(file) {
  if (file === undefined) memory.clear()
  else memory.delete(file)
}
