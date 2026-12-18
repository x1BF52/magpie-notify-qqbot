// Loopback-only HTTP service for the Notify plugin page (proxied by Magpie's
// GUI via magpie.page.service — works inside Docker and behind reverse proxies
// with no extra port exposure).
//
// Serves the Notify UI from ./page/ (without the static page's connect-src 'none'
// CSP restriction) alongside the local helper API:
//   GET  /health               -> { ok: true }
//   POST /qqbot/qr/start       -> { ok: true, taskId, nonce, url, matrix }
//   POST /qqbot/qr/poll        -> { ok: true, status: "pending"|"expired"|"completed", appId?, appSecret?, userOpenid? }
//   POST /qqbot/qr/cancel      -> { ok: true }
//   POST /test                 -> { ok, status?, error? }
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { lookup } from "node:dns/promises"
import { isIP } from "node:net"
import { BindStatus, buildConnectUrl, createBindTask, decryptSecret, pollBindResult } from "./qqbot-qr.mjs"
import { qrMatrix } from "./qr-matrix.mjs"
import { send, kinds } from "./channels.mjs"

export const DEFAULT_SERVICE_PORT = 18427
const TASK_TTL = 15 * 60 * 1000
const MAX_TASKS = 20
const SESSION_TTL = 24 * 60 * 60 * 1000
const MAX_SESSIONS = 100
const MAX_POLL_FAILS = 10
const PAGE_DIR = fileURLToPath(new URL("./page/", import.meta.url))

const STATIC_FILES = {
  "/": ["service.html", "text/html; charset=utf-8"],
  "/index.html": ["service.html", "text/html; charset=utf-8"],
  "/service-bridge.js": ["service-bridge.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/i18n.js": ["i18n.js", "text/javascript; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
}

const POST_ONLY_PATHS = new Set(["/qqbot/qr/start", "/qqbot/qr/poll", "/qqbot/qr/cancel", "/test"])

// taskId -> { key, url, at, nonce, failCount }
const tasks = new Map()
// token -> expiresAt
const sessions = new Map()

const DEFAULT_RESOLVE_HOST = (host) => lookup(host, { all: true })
let resolveHost = DEFAULT_RESOLVE_HOST

function pruneTasks() {
  const cutoff = Date.now() - TASK_TTL
  for (const [k, v] of tasks) if (v.at < cutoff) tasks.delete(k)
  while (tasks.size > MAX_TASKS) tasks.delete(tasks.keys().next().value)
}

function pruneSessions() {
  const now = Date.now()
  for (const [token, exp] of sessions) if (exp <= now) sessions.delete(token)
  while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value)
}

function issueSession() {
  pruneSessions()
  while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value)
  const token = randomBytes(24).toString("hex")
  sessions.set(token, Date.now() + SESSION_TTL)
  return token
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

function hasValidSession(token) {
  if (typeof token !== "string" || !token) return false
  pruneSessions()
  const now = Date.now()
  for (const [stored, exp] of sessions) {
    if (exp <= now) { sessions.delete(stored); continue }
    if (safeEqual(stored, token)) return true
  }
  return false
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let len = 0
    let tooLarge = false
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }
    req.on("data", (c) => {
      if (tooLarge || settled) return
      len += c.length
      if (len > 65_536) {
        tooLarge = true
        chunks.length = 0
        const err = new Error("body too large")
        err.status = 413
        req.pause?.()
        fail(err)
        return
      }
      chunks.push(c)
    })
    req.on("end", () => {
      if (tooLarge || settled) return
      const text = Buffer.concat(chunks).toString("utf8").trim()
      if (!text) { settled = true; return resolve({}) }
      try { const parsed = JSON.parse(text); settled = true; resolve(parsed) } catch {
        const err = new Error("invalid json")
        err.status = 400
        fail(err)
      }
    })
    req.on("error", fail)
  })
}

function baseSecurityHeaders() {
  return {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  }
}

function isLoopbackHostname(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1"
}

function isAllowedOrigin(req) {
  const origin = req.headers?.origin
  if (!origin) return { allowed: true, origin: "" }
  if (origin === "null") return { allowed: true, origin: "null" }
  let u
  try { u = new URL(origin) } catch { return { allowed: false, origin } }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { allowed: false, origin }
  const hostname = u.hostname.toLowerCase()
  if (isLoopbackHostname(hostname)) return { allowed: true, origin }
  const host = String(req.headers?.host || "").trim().toLowerCase()
  const hostNameOnly = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]
  const hostIsLoopback = isLoopbackHostname(hostNameOnly)
  const forwardedParts = String(req.headers?.["x-forwarded-host"] || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
  const forwarded = hostIsLoopback && forwardedParts.length ? forwardedParts[forwardedParts.length - 1] : ""
  const extraHosts = String(process.env.NOTIFY_ALLOWED_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
  const originHost = u.host.toLowerCase()
  if ((host && originHost === host) || (forwarded && originHost === forwarded) || extraHosts.includes(originHost)) return { allowed: true, origin }
  return { allowed: false, origin }
}

function apiHeaders(req, originInfo) {
  const headers = baseSecurityHeaders()
  if (originInfo.allowed && originInfo.origin) {
    headers["access-control-allow-origin"] = originInfo.origin
    headers["access-control-allow-credentials"] = "true"
    headers["access-control-allow-methods"] = "GET, POST, OPTIONS"
    headers["access-control-allow-headers"] = "Content-Type"
    headers.vary = "Origin"
  }
  return headers
}

function replyJson(req, res, status, data, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return
  const body = JSON.stringify(data)
  const originInfo = isAllowedOrigin(req)
  res.writeHead(status, {
    ...apiHeaders(req, originInfo),
    ...(status === 413 ? { connection: "close" } : {}),
    ...extraHeaders,
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  })
  res.end(body)
}

function isPrivateIpv4(octets) {
  const [a, b, c] = octets
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 169 && b === 254) ||
    a === 0 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a >= 224 && a <= 239) ||
    (a >= 240 && a <= 255)
  )
}

function parseIpv6Groups(ip) {
  let s = String(ip || "").trim().toLowerCase()
  const pct = s.indexOf("%")
  if (pct >= 0) s = s.slice(0, pct)
  let v4Tail = null
  const lastColon = s.lastIndexOf(":")
  if (lastColon >= 0 && s.slice(lastColon + 1).includes(".")) {
    const v4 = s.slice(lastColon + 1)
    if (isIP(v4) !== 4) return null
    const p = v4.split(".").map(Number)
    v4Tail = [(p[0] << 8) | p[1], (p[2] << 8) | p[3]]
    s = lastColon > 0 && s[lastColon - 1] === ":" ? s.slice(0, lastColon + 1) : s.slice(0, lastColon)
  }
  const parts = s.split("::")
  if (parts.length > 2) return null
  const head = parts[0] ? parts[0].split(":") : []
  const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : []
  const numsHead = head.map((x) => parseInt(x, 16))
  const numsTail = tail.map((x) => parseInt(x, 16))
  if ([...numsHead, ...numsTail].some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null
  let groups
  if (parts.length === 2) {
    const missing = 8 - numsHead.length - numsTail.length - (v4Tail ? 2 : 0)
    if (missing < 0) return null
    groups = [...numsHead, ...Array(missing).fill(0), ...numsTail, ...(v4Tail || [])]
  } else {
    groups = [...numsHead, ...(v4Tail || [])]
  }
  return groups.length === 8 ? groups : null
}

function isPrivateIp(ip) {
  const s = String(ip || "").trim().replace(/^\[|\]$/g, "")
  const fam = isIP(s)
  if (fam === 4) return isPrivateIpv4(s.split(".").map(Number))
  if (fam !== 6) return false
  const groups = parseIpv6Groups(s)
  if (!groups) return false
  const [g0, , , , , g5, g6, g7] = groups
  if (groups.every((x) => x === 0)) return true
  if (groups.slice(0, 7).every((x) => x === 0) && g7 === 1) return true
  if ((g0 & 0xfe00) === 0xfc00) return true
  if ((g0 & 0xffc0) === 0xfe80) return true
  if ((g0 & 0xff00) === 0xff00) return true
  if (groups.slice(0, 5).every((x) => x === 0) && g5 === 0xffff) {
    return isPrivateIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff])
  }
  if (groups.slice(0, 6).every((x) => x === 0)) {
    return isPrivateIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff])
  }
  if (g0 === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && g5 === 0) {
    return isPrivateIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff])
  }
  if (g0 === 0x2002) {
    return isPrivateIpv4([(groups[1] >> 8) & 0xff, groups[1] & 0xff, (groups[2] >> 8) & 0xff, groups[2] & 0xff])
  }
  return false
}

function isBlockedHostname(host) {
  const h = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "")
  if (!h) return true
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true
  if (h === "metadata.google.internal") return true
  return false
}

function withTimeout(promise, ms) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms) }),
  ]).finally(() => clearTimeout(timer))
}

async function validateOutboundUrl(raw, { requireHttps = false, allowedHosts = null } = {}) {
  let u
  try { u = new URL(String(raw)) } catch { return { ok: false, error: "invalid URL" } }
  if (u.username || u.password) return { ok: false, error: "URL credentials not allowed" }
  if (requireHttps ? u.protocol !== "https:" : (u.protocol !== "https:" && u.protocol !== "http:")) {
    return { ok: false, error: "invalid URL protocol" }
  }
  const host = u.hostname.toLowerCase()
  const bareHost = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "")
  if (allowedHosts && !allowedHosts.has(bareHost)) return { ok: false, error: "host not allowed" }
  if (isBlockedHostname(host)) return { ok: false, error: "host not allowed" }
  if (isIP(bareHost) !== 0) {
    if (isPrivateIp(bareHost)) return { ok: false, error: "private IP not allowed" }
    return { ok: true }
  }
  let records
  try {
    records = await withTimeout(Promise.resolve().then(() => resolveHost(bareHost)), 3000)
  } catch {
    return { ok: false, error: "host resolution failed" }
  }
  if (!Array.isArray(records) || records.length === 0) return { ok: false, error: "host resolution failed" }
  for (const r of records) {
    const addr = typeof r === "string" ? r : r?.address
    if (!addr || isPrivateIp(addr)) return { ok: false, error: "private IP not allowed" }
  }
  return { ok: true }
}

async function validateTestChannel(ch) {
  if (ch.type === "qqbot") {
    if (ch.tokenUrl != null && String(ch.tokenUrl).trim() !== "") {
      const r = await validateOutboundUrl(ch.tokenUrl, { requireHttps: true, allowedHosts: new Set(["api.bot.qq.com", "bots.qq.com"]) })
      if (!r.ok) return r
    }
    if (ch.server != null && String(ch.server).trim() !== "") {
      const r = await validateOutboundUrl(ch.server, { requireHttps: true })
      if (!r.ok) return r
    }
  }
  const candidates = []
  if (ch.type === "webhook") candidates.push(ch.url)
  else if (ch.type === "feishu" || ch.type === "dingtalk" || ch.type === "wecom") candidates.push(ch.webhook)
  else if (ch.type === "ntfy" || ch.type === "bark" || ch.type === "gotify" || ch.type === "telegram") candidates.push(ch.server)
  for (const val of candidates) {
    if (val != null && String(val).trim() !== "") {
      const r = await validateOutboundUrl(val)
      if (!r.ok) return r
    }
  }
  return { ok: true }
}

export async function handleRequest(req, res) {
  try {
    if (req.method === "OPTIONS") {
      const originInfo = isAllowedOrigin(req)
      if (!originInfo.allowed) return replyJson(req, res, 403, { ok: false, error: "forbidden origin" })
      res.writeHead(204, apiHeaders(req, originInfo))
      res.end()
      return
    }

    const u = new URL(req.url || "/", "http://127.0.0.1")
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : "/"

    if (req.method === "GET" && Object.hasOwn(STATIC_FILES, path)) {
      const staticOrigin = isAllowedOrigin(req)
      if (!staticOrigin.allowed) return replyJson(req, res, 403, { ok: false, error: "forbidden origin" })
      const [file, type] = STATIC_FILES[path]
      if (path === "/" || path === "/index.html") {
        const html = await readFile(join(PAGE_DIR, file), "utf8")
        const token = issueSession()
        const meta = `  <meta name="notify-token" content="${token}">\n`
        const body = html.includes("</head>") ? html.replace("</head>", meta + "</head>") : meta + html
        res.writeHead(200, {
          ...baseSecurityHeaders(),
          "content-type": type,
          "content-length": Buffer.byteLength(body),
        })
        res.end(body)
        return
      }
      const buf = await readFile(join(PAGE_DIR, file))
      res.writeHead(200, {
        ...baseSecurityHeaders(),
        "content-type": type,
        "content-length": buf.length,
      })
      res.end(buf)
      return
    }

    const originInfo = isAllowedOrigin(req)
    if (!originInfo.allowed) return replyJson(req, res, 403, { ok: false, error: "forbidden origin" })

    if (POST_ONLY_PATHS.has(path) && req.method !== "POST") {
      return replyJson(req, res, 405, { ok: false, error: "method not allowed" }, { allow: "POST" })
    }

    if (req.method === "GET" && path === "/health") {
      return replyJson(req, res, 200, { ok: true })
    }

    if (req.method === "POST" && path === "/qqbot/qr/start") {
      const body = await readJson(req)
      if (!hasValidSession(body?.token)) return replyJson(req, res, 403, { ok: false, error: "invalid session token" })
      pruneTasks()
      const { taskId, key } = await createBindTask()
      const url = buildConnectUrl(taskId)
      const nonce = randomBytes(24).toString("hex")
      tasks.set(taskId, { key, url, at: Date.now(), nonce, failCount: 0 })
      let matrix = null
      try { matrix = qrMatrix(url) } catch {}
      return replyJson(req, res, 200, { ok: true, taskId, nonce, url, matrix })
    }

    if (req.method === "POST" && path === "/qqbot/qr/poll") {
      const body = await readJson(req)
      if (!hasValidSession(body?.token)) return replyJson(req, res, 403, { ok: false, error: "invalid session token" })
      pruneTasks()
      const taskId = String(body?.taskId || "")
      const nonce = String(body?.nonce || "")
      const entry = tasks.get(taskId)
      if (!entry) return replyJson(req, res, 200, { ok: true, status: "expired" })
      if (!safeEqual(nonce, entry.nonce)) return replyJson(req, res, 403, { ok: false, error: "invalid task nonce" })
      let got
      try {
        got = await pollBindResult(taskId)
        entry.failCount = 0
      } catch (e) {
        entry.failCount++
        const message = String(e?.message ?? e).slice(0, 120)
        if (entry.failCount >= MAX_POLL_FAILS) {
          tasks.delete(taskId)
          return replyJson(req, res, 200, { ok: true, status: "failed", error: message })
        }
        // Keep polling through transient upstream hiccups instead of aborting the UI
        return replyJson(req, res, 200, { ok: true, status: "pending", transientError: message, failCount: entry.failCount })
      }
      if (got.status === BindStatus.COMPLETED) {
        tasks.delete(taskId)
        const appSecret = decryptSecret(got.botEncryptSecret, entry.key)
        return replyJson(req, res, 200, {
          ok: true,
          status: "completed",
          appId: got.botAppId,
          appSecret,
          userOpenid: got.userOpenid || "",
        })
      }
      if (got.status === BindStatus.EXPIRED) {
        tasks.delete(taskId)
        return replyJson(req, res, 200, { ok: true, status: "expired" })
      }
      return replyJson(req, res, 200, { ok: true, status: "pending" })
    }

    if (req.method === "POST" && path === "/qqbot/qr/cancel") {
      const body = await readJson(req)
      if (!hasValidSession(body?.token)) return replyJson(req, res, 403, { ok: false, error: "invalid session token" })
      const taskId = String(body?.taskId || "")
      const nonce = String(body?.nonce || "")
      const entry = tasks.get(taskId)
      if (entry) {
        if (!safeEqual(nonce, entry.nonce)) return replyJson(req, res, 403, { ok: false, error: "invalid task nonce" })
        tasks.delete(taskId)
      }
      return replyJson(req, res, 200, { ok: true })
    }

    if (req.method === "POST" && path === "/test") {
      const body = await readJson(req)
      if (!hasValidSession(body?.token)) return replyJson(req, res, 403, { ok: false, error: "invalid session token" })
      const ch = body?.channel
      if (!ch || typeof ch !== "object" || !Object.hasOwn(kinds, ch.type)) {
        return replyJson(req, res, 400, { ok: false, error: "unsupported channel type" })
      }
      const check = await validateTestChannel(ch)
      if (!check.ok) return replyJson(req, res, 400, { ok: false, error: check.error })
      const zh = body?.lang === "zh"
      const qqMd = ch.type === "qqbot" && ch.markdown !== false
      const m = zh
        ? {
            title: "✅ Magpie Notify 测试推送",
            body: qqMd
              ? "渠道连通正常，已开启 **Markdown** 渲染（支持 `代码块`、加粗、引用等）。\n\n> 后续任务完成或失败时会推送到这里。"
              : "渠道连通正常，后续任务完成或失败时会推送到这里。",
            ok: true,
            event: { kind: "test" },
          }
        : {
            title: "✅ Magpie Notify test push",
            body: qqMd
              ? "Channel is working with **Markdown** rendering (`code`, bold, quotes).\n\n> Future turn completions and failures will arrive here."
              : "Channel is working. Future turn completions and failures will arrive here.",
            ok: true,
            event: { kind: "test" },
          }
      const result = await send(ch, m, { noRedirect: true })
      return replyJson(req, res, 200, result)
    }

    return replyJson(req, res, 404, { ok: false, error: "not found" })
  } catch (e) {
    const status = Number.isInteger(e?.status) ? e.status : 500
    return replyJson(req, res, status, { ok: false, error: String(e?.message ?? e).slice(0, 200) })
  }
}

export function startService(port = DEFAULT_SERVICE_PORT) {
  const p = Number(port) || DEFAULT_SERVICE_PORT
  return new Promise((resolve, reject) => {
    const s = createServer((req, res) => {
      Promise.resolve(handleRequest(req, res)).catch(() => {
        try { if (!res.writableEnded && !res.destroyed) res.end() } catch {}
      })
    })
    const onErr = (err) => reject(err)
    s.once("error", onErr)
    s.listen(p, "127.0.0.1", () => {
      s.off("error", onErr)
      s.unref?.()
      resolve({
        port: s.address()?.port ?? p,
        close: () => new Promise((done) => { try { s.close(() => done()) } catch { done() } }),
      })
    })
  })
}

export function resetServiceTasks() {
  tasks.clear()
  sessions.clear()
  resolveHost = DEFAULT_RESOLVE_HOST
}

export function setResolveHostForTest(fn) {
  resolveHost = typeof fn === "function" ? fn : DEFAULT_RESOLVE_HOST
}
