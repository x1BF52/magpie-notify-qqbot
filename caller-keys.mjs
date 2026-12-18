// Resolve which Magpie gateway key ("callerKey") sent a request, and match
// it against an allow-list of key names or IDs.
//
// Magpie's gateway hooks receive ctx.origin ("local" | "gateway-key" |
// "remote") and ctx.session, but current Magpie builds do not include
// callerKeyId/callerKeyName on GatewayContext directly. Magpie does write
// both fields to <dataDir>/usage.jsonl and <dataDir>/routing/YYYY-MM-DD.jsonl
// as each request finishes. Reading only the tail of those files off the
// request path lets notify filter by key without blocking any request.
import { existsSync, openSync, readSync, closeSync, fstatSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const TAIL_BYTES = 131_072 // 128 KiB tail covers hundreds of recent requests
const SESSION_TTL = 2 * 3600 * 1000
const MAX_SESSIONS = 1000
const DEFAULT_DELAYS = [0, 150, 400, 900]

// session -> { id, name, at }
const sessionCache = new Map()
let customResolver = null
let hostDataDir = ""
let cachedDataDir = ""

export function setHostDataDir(dir) {
  if (typeof dir === "string" && dir.trim()) {
    hostDataDir = dir.trim()
    cachedDataDir = ""
  }
}

export function normalizeKeys(raw) {
  if (Array.isArray(raw)) return raw.map((s) => String(s ?? "").trim()).filter(Boolean)
  if (typeof raw === "string") return raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)
  return []
}

export function keyFromContext(ctx) {
  if (!ctx || typeof ctx !== "object") return null
  const ck = ctx.callerKey
  const id = String(ctx.callerKeyId ?? (ck && typeof ck === "object" ? ck.id : typeof ck === "string" ? ck : "") ?? "").trim()
  const name = String(ctx.callerKeyName ?? (ck && typeof ck === "object" ? ck.name : "") ?? "").trim()
  if (!id && !name) return null
  return { id, name, error: "" }
}

export function replyIdOf(reply) {
  if (!reply || typeof reply !== "object") return ""
  const id = reply.id ?? reply.responseId ?? reply.response?.id
  return typeof id === "string" ? id.trim() : ""
}

export function errorTextOf(reply) {
  if (!reply || typeof reply !== "object") return ""
  const err = reply.error
  if (typeof err === "string") return err.trim()
  if (err && typeof err === "object") {
    const msg = err.message ?? err.msg ?? err.detail
    if (typeof msg === "string" && msg.trim()) return msg.trim()
  }
  if (typeof reply.message === "string" && reply.message.trim()) return reply.message.trim()
  return ""
}

export function resolveDataDir(explicit) {
  if (explicit && typeof explicit === "string" && explicit.trim()) return explicit.trim()
  if (cachedDataDir) {
    try {
      if (existsSync(join(cachedDataDir, "usage.jsonl")) || existsSync(join(cachedDataDir, "routing"))) return cachedDataDir
    } catch {}
    cachedDataDir = ""
  }
  const candidates = []
  if (hostDataDir) candidates.push(hostDataDir)
  if (process.env.MAGPIE_DATA_DIR) candidates.push(process.env.MAGPIE_DATA_DIR)
  if (process.env.XDG_CONFIG_HOME) candidates.push(join(process.env.XDG_CONFIG_HOME, "magpie"))
  const home = process.env.HOME || homedir()
  if (process.platform === "darwin") candidates.push(join(home, "Library", "Application Support", "magpie"))
  else if (process.platform === "win32" && process.env.APPDATA) candidates.push(join(process.env.APPDATA, "magpie"))
  if (home) candidates.push(join(home, ".config", "magpie"))
  candidates.push("/config/magpie")
  for (const dir of candidates) {
    try {
      if (existsSync(join(dir, "usage.jsonl")) || existsSync(join(dir, "routing"))) {
        cachedDataDir = dir
        return dir
      }
    } catch {}
  }
  return candidates[0] || ""
}

function readTailLines(filePath) {
  let fd
  try {
    fd = openSync(filePath, "r")
    const size = fstatSync(fd).size
    if (!size) return []
    const len = Math.min(size, TAIL_BYTES)
    const start = size - len
    const buf = Buffer.allocUnsafe(len)
    const n = readSync(fd, buf, 0, len, start)
    const text = buf.subarray(0, n).toString("utf8")
    const lines = text.split("\n")
    // drop possibly truncated first line when reading mid-file
    if (start > 0 && lines.length > 1) lines.shift()
    return lines
  } catch {
    return []
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch {} }
  }
}

function dateStrings(ms) {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, "0")
  const utc = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
  const loc = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  return utc === loc ? [utc] : [utc, loc]
}

function extractKey(rec, includeError) {
  if (!rec || typeof rec !== "object") return null
  const id = String(rec.callerKeyId ?? rec.callerKey ?? "").trim()
  const name = String(rec.callerKeyName ?? "").trim()
  const error = includeError ? String(rec.err ?? rec.error ?? "").trim() : ""
  if (!id && !name) return null
  return { id, name, error }
}

function scanRecords(lines, query) {
  const { replyId, session, agent, model, path, at } = query
  let bySession = null
  let byFallback = null
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line || line[0] !== "{") continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }

    const recReplyId = rec.response_id ?? rec.responseId ?? ""
    const recStart = Date.parse(rec.t ?? rec.time ?? "")
    const recEnd = Number.isFinite(recStart) ? recStart + Math.max(0, Number(rec.ms) || 0) : NaN
    const recent = Number.isFinite(recStart) && (Math.abs(at - recEnd) <= 30_000 || Math.abs(at - recStart) <= 30_000)
    const key = extractKey(rec, (replyId && recReplyId === replyId) || recent)
    if (!key) continue

    if (replyId && recReplyId && recReplyId === replyId) return key

    if (!bySession && session && (rec.session === session || rec.native_session === session)) {
      bySession = key
    }

    if (!byFallback && !replyId && !session && recent) {
      const agentOk = !agent || !rec.agent || rec.agent === agent
      const pathOk = !path || !rec.ep || rec.ep === path
      const modelOk = !model || !rec.model || rec.model === model || rec.req === model || rec.served === model
      if (agentOk && pathOk && modelOk) byFallback = key
    }
  }
  return bySession ?? byFallback
}

export function lookupFromDisk(query) {
  const dir = resolveDataDir(query.dataDir)
  if (!dir) return null
  const usageLines = readTailLines(join(dir, "usage.jsonl"))
  const fromUsage = scanRecords(usageLines, query)
  if (fromUsage) return fromUsage
  for (const day of dateStrings(query.at || Date.now())) {
    const routeLines = readTailLines(join(dir, "routing", `${day}.jsonl`))
    const fromRoute = scanRecords(routeLines, query)
    if (fromRoute) return fromRoute
  }
  return null
}

function cacheSession(session, info, nowMs) {
  if (!session || !info || (!info.id && !info.name)) return
  sessionCache.delete(session)
  sessionCache.set(session, { id: info.id, name: info.name, at: nowMs })
  if (sessionCache.size > MAX_SESSIONS) {
    for (const [k, v] of sessionCache) if (nowMs - v.at > SESSION_TTL) sessionCache.delete(k)
    while (sessionCache.size > MAX_SESSIONS) sessionCache.delete(sessionCache.keys().next().value)
  }
}

export function cachedSessionKey(session, nowMs = Date.now()) {
  if (!session) return null
  const hit = sessionCache.get(session)
  if (!hit) return null
  if (nowMs - hit.at > SESSION_TTL) { sessionCache.delete(session); return null }
  return { id: hit.id, name: hit.name, error: "" }
}

const waitMs = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.() })

export async function resolveCallerKey(query, opts = {}) {
  const nowMs = opts.now ? opts.now() : Date.now()
  if (query.direct && (query.direct.id || query.direct.name)) {
    cacheSession(query.session, query.direct, nowMs)
    return query.direct
  }

  if (customResolver) {
    const got = await customResolver(query)
    if (got && (got.id || got.name)) {
      cacheSession(query.session, got, nowMs)
      return got
    }
    return cachedSessionKey(query.session, nowMs)
  }

  // Only hit disk when we actually expect a gateway key (or have a session/reply to check)
  if (query.origin && query.origin !== "gateway-key") return null

  // Fast path: if this session's caller key is already cached and we don't need
  // a fresh failure error string from disk, skip disk I/O completely.
  if (!query.wantError) {
    const fast = cachedSessionKey(query.session, nowMs)
    if (fast) return fast
  }

  const delays = opts.delays ?? DEFAULT_DELAYS
  const sleep = opts.sleep ?? waitMs
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) await sleep(delays[i])
    const found = lookupFromDisk({ ...query, at: query.at ?? nowMs })
    if (found) {
      cacheSession(query.session, found, nowMs)
      return found
    }
  }
  return cachedSessionKey(query.session, nowMs)
}

function matchPattern(rule, candidate) {
  if (!candidate) return false
  const r = rule.toLowerCase()
  const c = candidate.toLowerCase()
  if (r === "*") return true
  if (r.endsWith("*")) return c.startsWith(r.slice(0, -1))
  return c === r
}

export function matchesKeyList(allowList, keyInfo, origin) {
  if (!allowList || !allowList.length) return true
  const isLocal = (origin == null || origin === "local") && !keyInfo?.id && !keyInfo?.name
  const isRemote = origin === "remote" && !keyInfo?.id && !keyInfo?.name
  for (const raw of allowList) {
    const rule = String(raw ?? "").trim()
    if (!rule) continue
    const lower = rule.toLowerCase()
    if (lower === "*") return true
    if (lower === "local" && isLocal) return true
    if (lower === "remote" && isRemote) return true
    if (keyInfo && (matchPattern(rule, keyInfo.name) || matchPattern(rule, keyInfo.id))) return true
  }
  return false
}

export function resetCallerKeys(resolver = null) {
  sessionCache.clear()
  hostDataDir = ""
  cachedDataDir = ""
  customResolver = resolver
}
