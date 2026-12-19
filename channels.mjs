// Where a notification goes. Each channel is one HTTPS POST to a service
// the user chose, with their own topic, key or webhook; nothing is sent
// anywhere else. send() never throws: it answers { ok, status?, error? }.
import { createHash, createHmac } from "node:crypto"

const TIMEOUT = 10_000
const QQ_TOKEN_URL = "https://api.bot.qq.com/app/getAppAccessToken"
const QQ_API_BASE = "https://api.bot.qq.com"
const QQ_SANDBOX_BASE = "https://sandbox.api.sgroup.qq.com"
const QQ_AUTH_CODES = new Set([11244, 11281, 11282])
const QQ_MARKDOWN_FALLBACK_CODES = new Set([40054008])
const QQ_SCENES = new Set(["c2c", "group", "channel", "dms"])

// key -> { token, expiresAt, gen }
const qqTokens = new Map()
// key -> { promise, refresh, gen }
const qqInFlight = new Map()
let qqGenCounter = 0

export function resetChannels() {
  qqTokens.clear()
  qqInFlight.clear()
  qqGenCounter = 0
}

export function isValidHttpsUrl(raw) {
  try {
    const u = new URL(raw)
    return u.protocol === "https:" && !u.username && !u.password && u.hostname.length > 0
  } catch {
    return false
  }
}

const nonEmpty = (v) => v != null && String(v).trim() !== ""

async function readJsonBody(res) {
  const raw = await res.text()
  if (raw.trim() === "") return { ok: true, data: null, raw }
  try {
    return { ok: true, data: JSON.parse(raw), raw }
  } catch {
    return { ok: false, data: null, raw }
  }
}

async function post(url, body, headers = {}, form = false, opts = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json", ...headers },
    body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
    ...(opts.noRedirect ? { redirect: "error" } : {}),
    signal: AbortSignal.timeout(TIMEOUT),
  })
  const parsed = await readJsonBody(res)
  const ct = String(res.headers?.get?.("content-type") || "").toLowerCase()
  const wantsJson = opts.expectJson === true || ct.includes("json")
  if (!parsed.ok) {
    if (res.ok && !wantsJson) return { ok: true, status: res.status }
    return res.ok
      ? { ok: false, status: res.status, error: "invalid json response" }
      : { ok: false, status: res.status, error: String(parsed.raw || res.statusText || "").slice(0, 200) }
  }
  const data = parsed.data
  // the IM robots answer 200 with an error code in the body
  const code = data?.code ?? data?.errcode ?? data?.err_code ?? data?.StatusCode
  const numCode = code != null && code !== "" ? Number(code) : NaN
  const okBody = data?.ok !== false && (code == null || numCode === 0 || numCode === 200)
  if (res.ok && okBody) return { ok: true, status: res.status }
  const msg = data?.msg ?? data?.errmsg ?? data?.description ?? data?.errorDescription ?? data?.message
  const fallbackErr = res.ok ? (code != null ? `code ${code}` : "request rejected") : (res.statusText || `HTTP ${res.status}`)
  return { ok: false, status: res.status, code, error: String(msg ?? fallbackErr).slice(0, 200) }
}

const trimSlash = (s) => String(s).replace(/\/+$/, "")

function qqResolved(c) {
  const appId = String(c.appId ?? "").trim()
  const appSecret = String(c.appSecret ?? c.clientSecret ?? "").trim()
  let scene = String(c.scene ?? c.targetType ?? "").trim().toLowerCase()
  let target = String(c.target ?? c.targetId ?? "").trim()
  if (!scene) {
    if (c.groupOpenid) scene = "group"
    else if (c.channelId) scene = "channel"
    else if (c.guildId) scene = "dms"
    else scene = "c2c"
  }
  if (!target) {
    if (scene === "group") target = String(c.groupOpenid ?? "").trim()
    else if (scene === "channel") target = String(c.channelId ?? "").trim()
    else if (scene === "dms") target = String(c.guildId ?? "").trim()
    else target = String(c.openid ?? c.userOpenid ?? "").trim()
  }
  return { appId, appSecret, scene, target }
}

// QQ Bot C2C/Group plain text rejects unwhitelisted URLs (code 40054005).
// Inserting a zero-width space inside http(s)://... keeps the text readable
// while preventing QQ's URL filter from rejecting notifications with includeText.
function sanitizeQqUrls(text) {
  return String(text).replace(/(?:https?:\/\/|www\.)[^\s<>()]+/gi, (u) => u.replace("://", ":\u200b//").replace(/\./g, ".\u200b"))
}

async function qqAccessToken(c, failedToken = null) {
  const { appId, appSecret } = qqResolved(c)
  if (nonEmpty(c.tokenUrl) && !isValidHttpsUrl(c.tokenUrl)) return { ok: false, error: "invalid HTTPS URL" }
  const tokenUrl = trimSlash(c.tokenUrl || QQ_TOKEN_URL)
  const secretHash = createHash("sha256").update(appSecret).digest("hex").slice(0, 16)
  const cacheKey = `${tokenUrl}|${appId}|${secretHash}`
  const now = Date.now()
  const cached = qqTokens.get(cacheKey)
  const pending = qqInFlight.get(cacheKey)
  if (failedToken) {
    if (cached && cached.token !== failedToken && now < cached.refreshAt) return { ok: true, token: cached.token }
    if (cached && cached.token === failedToken) qqTokens.delete(cacheKey)
    if (pending && pending.refresh) return pending.promise
  } else {
    if (cached && now < cached.refreshAt) return { ok: true, token: cached.token }
    if (pending) return pending.promise
  }
  const gen = ++qqGenCounter
  const entry = { promise: null, refresh: !!failedToken, gen }
  const job = (async () => {
    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appId, clientSecret: appSecret }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT),
    })
    const parsed = await readJsonBody(res)
    if (!parsed.ok) return { ok: false, status: res.status, error: "invalid json response" }
    const data = parsed.data
    const token = typeof data?.access_token === "string" ? data.access_token.trim() : ""
    if (!res.ok || !token) {
      return {
        ok: false,
        status: res.status,
        error: String(data?.message ?? data?.msg ?? res.statusText ?? "failed to get QQ access_token").slice(0, 200),
      }
    }
    const ttl = Math.max(10, Number(data?.expires_in) || 7200)
    const exp = Date.now() + ttl * 1000
    const refreshAt = exp - Math.min(60_000, Math.floor((ttl * 1000) / 2))
    const prev = qqTokens.get(cacheKey)
    if (!prev || prev.gen <= gen) {
      qqTokens.delete(cacheKey)
      qqTokens.set(cacheKey, { token, expiresAt: exp, refreshAt, gen })
    }
    if (qqTokens.size > 50) {
      const tNow = Date.now()
      for (const [k, v] of qqTokens) if (v.expiresAt <= tNow) qqTokens.delete(k)
      while (qqTokens.size > 50) qqTokens.delete(qqTokens.keys().next().value)
    }
    return { ok: true, token }
  })().finally(() => {
    if (qqInFlight.get(cacheKey) === entry) qqInFlight.delete(cacheKey)
  })
  entry.promise = job
  qqInFlight.set(cacheKey, entry)
  return job
}

// Format notification as QQ native Markdown (msg_type: 2).
// Converts single newlines in plain metadata lines to hard breaks so QQ
// doesn't collapse them onto one line, while leaving the AI reply's own
// Markdown (headings, bold, code blocks, lists, quotes) untouched.
function formatQqMarkdown(m) {
  const title = String(m.title ?? "").trim()
  const body = String(m.body ?? "")
  if (!body) return title ? `### ${title}` : ""
  const sep = body.indexOf("\n\n")
  const head = sep >= 0 ? body.slice(0, sep) : body
  const rest = sep >= 0 ? body.slice(sep + 2) : ""
  const headIsPlain = !/^\s*(?:```|~~~|#|>|[-*+]\s|\d+\.\s|\|)/m.test(head)
  const mdHead = headIsPlain ? head.replace(/\n/g, "  \n") : head
  const parts = []
  if (title) parts.push(`### ${title}`)
  if (mdHead) parts.push(mdHead)
  if (rest) parts.push(rest)
  return parts.join("\n\n")
}

function canFallbackFromMarkdown(res) {
  if (res.authError || !res.status || res.status === 429 || res.status >= 500) return false
  if (Number.isFinite(res.code) && QQ_MARKDOWN_FALLBACK_CODES.has(res.code)) return true
  if ((res.status === 400 || res.status === 403) && /markdown|msg_type|not allowed|no permission|无权限|不支持/i.test(res.error || "")) return true
  return false
}

async function sendQqBot(c, m) {
  if (nonEmpty(c.server) && !isValidHttpsUrl(c.server)) return { ok: false, error: "invalid HTTPS URL" }
  const { scene, target } = qqResolved(c)
  const base = trimSlash(c.server || (c.sandbox ? QQ_SANDBOX_BASE : QQ_API_BASE))
  let path
  if (scene === "group") path = `/v2/groups/${encodeURIComponent(target)}/messages`
  else if (scene === "channel") path = `/channels/${encodeURIComponent(target)}/messages`
  else if (scene === "dms") path = `/dms/${encodeURIComponent(target)}/messages`
  else path = `/v2/users/${encodeURIComponent(target)}/messages`

  const isV2 = scene === "c2c" || scene === "group"
  const rawText = m.body ? `${m.title}\n${m.body}` : String(m.title ?? "")
  const plainText = isV2 && c.sanitizeUrls !== false ? sanitizeQqUrls(rawText) : rawText
  const wakeup = scene === "c2c" && c.isWakeup ? { is_wakeup: true } : {}
  const useMarkdown = isV2 && c.markdown !== false

  const postWithAuth = async (payload) => {
    let failedToken = null
    for (let attempt = 0; attempt < 2; attempt++) {
      const auth = await qqAccessToken(c, failedToken)
      if (!auth.ok) return { ok: false, status: auth.status, error: auth.error, authError: true }
      const res = await post(`${base}${path}`, payload, { Authorization: `QQBot ${auth.token}` }, false, { expectJson: true, noRedirect: true })
      if (res.ok) return { ok: true, status: res.status }
      const numCode = res.code != null && res.code !== "" ? Number(res.code) : NaN
      const authFailed = res.status === 401 || QQ_AUTH_CODES.has(numCode)
      if (!authFailed || attempt > 0) {
        return { ok: false, status: res.status, error: res.error, code: Number.isFinite(numCode) ? numCode : undefined, authError: authFailed }
      }
      failedToken = auth.token
    }
    return { ok: false, error: "QQ Bot send failed", authError: false }
  }

  if (useMarkdown) {
    const mdRes = await postWithAuth({ msg_type: 2, markdown: { content: formatQqMarkdown(m) }, ...wakeup })
    if (mdRes.ok || !canFallbackFromMarkdown(mdRes)) {
      return { ok: mdRes.ok, ...(mdRes.status != null ? { status: mdRes.status } : {}), ...(mdRes.error ? { error: mdRes.error } : {}) }
    }
    // Fallback to plain text if this bot lacks native Markdown permission or QQ rejects the Markdown payload
    const plainRes = await postWithAuth({ msg_type: 0, content: plainText, ...wakeup })
    if (!plainRes.ok) return { ok: false, status: plainRes.status, error: `markdown: ${mdRes.error || mdRes.status}; plain: ${plainRes.error || plainRes.status}`.slice(0, 200) }
    return { ok: true, status: plainRes.status }
  }

  const payload = isV2 ? { msg_type: 0, content: plainText, ...wakeup } : { content: rawText }
  const res = await postWithAuth(payload)
  return { ok: res.ok, ...(res.status != null ? { status: res.status } : {}), ...(res.error ? { error: res.error } : {}) }
}

export const kinds = {
  // ntfy (ntfy.sh or your own server): JSON publish to the server root
  ntfy: (c, m, o) => post(trimSlash(c.server ?? "https://ntfy.sh"), {
    topic: c.topic, title: m.title, message: m.body, priority: c.priority ?? 3, tags: c.tags ?? [m.tag ?? (m.ok ? "white_check_mark" : "x")],
  }, c.token ? { authorization: `Bearer ${c.token}` } : {}, false, o),

  // Bark (iOS): api.day.app or your own bark-server
  bark: (c, m, o) => post(`${trimSlash(c.server ?? "https://api.day.app")}/push`, {
    device_key: c.key, title: m.title, body: m.body, group: c.group ?? "magpie", ...(c.sound ? { sound: c.sound } : {}),
  }, {}, false, o),

  // Gotify: self-hosted push notifications
  gotify: (c, m, o) => post(`${trimSlash(c.server)}/message`, {
    title: m.title, message: m.body, ...(c.priority != null ? { priority: c.priority } : {}), ...(c.extras ? { extras: c.extras } : {}),
  }, { "X-Gotify-Key": c.token }, false, o),

  // Server酱 Turbo (SCT…) and Server酱³ (sctp<uid>t…)
  serverchan: (c, m, o) => {
    const key = String(c.key ?? "")
    const v3 = key.match(/^sctp(\d+)t/i)
    const url = v3 ? `https://${v3[1]}.push.ft07.com/send/${key}.send` : `https://sctapi.ftqq.com/${key}.send`
    return post(url, { title: m.title, desp: m.body }, {}, true, o)
  },

  // 飞书 / Lark custom robot, with its optional signing secret
  feishu: (c, m, o) => {
    const body = { msg_type: "text", content: { text: `${m.title}\n${m.body}` } }
    if (c.secret) {
      const timestamp = String(Math.floor(Date.now() / 1000))
      body.timestamp = timestamp
      body.sign = createHmac("sha256", `${timestamp}\n${c.secret}`).update("").digest("base64")
    }
    return post(c.webhook, body, {}, false, o)
  },

  // 钉钉 custom robot, with its optional 加签 secret
  dingtalk: (c, m, o) => {
    let url = c.webhook
    if (c.secret) {
      const timestamp = String(Date.now())
      const sign = createHmac("sha256", c.secret).update(`${timestamp}\n${c.secret}`).digest("base64")
      url += `${url.includes("?") ? "&" : "?"}timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`
    }
    return post(url, { msgtype: "text", text: { content: `${m.title}\n${m.body}` } }, {}, false, o)
  },

  // 企业微信 group robot
  wecom: (c, m, o) => post(c.webhook, { msgtype: "text", text: { content: `${m.title}\n${m.body}` } }, {}, false, o),

  // Telegram bot
  telegram: (c, m, o) => post(`${trimSlash(c.server ?? "https://api.telegram.org")}/bot${c.token}/sendMessage`, {
    chat_id: c.chatId, text: `${m.title}\n${m.body}`, disable_web_page_preview: true,
  }, {}, false, o),

  // QQ Official Bot (QQ 开放平台机器人 API v2: 单聊 / 群聊 / 频道子频道 / 频道私信)
  qqbot: (c, m) => sendQqBot(c, m),

  // anything else: the event as JSON (optionally include pre-formatted markdown & Bearer token)
  webhook: (c, m, o) => {
    const payload = { title: m.title, body: m.body, event: m.event }
    if (c.markdown) {
      const md = formatQqMarkdown(m)
      if (md) payload.markdown = md
    }
    const headers = c.headers && typeof c.headers === "object" && !Array.isArray(c.headers) ? { ...c.headers } : {}
    const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === "authorization")
    if (nonEmpty(c.token) && !hasAuth) {
      headers.Authorization = `Bearer ${String(c.token).trim()}`
    }
    return post(c.url, payload, headers, false, o)
  },
}

// what each kind needs before it can send
const needs = {
  ntfy: ["topic"], bark: ["key"], gotify: ["server", "token"], serverchan: ["key"], feishu: ["webhook"], dingtalk: ["webhook"],
  wecom: ["webhook"], telegram: ["token", "chatId"], webhook: ["url"],
}

export function usable(c) {
  if (!c || typeof c !== "object" || c.off) return false
  if (c.type === "qqbot") {
    if (nonEmpty(c.tokenUrl) && !isValidHttpsUrl(c.tokenUrl)) return false
    if (nonEmpty(c.server) && !isValidHttpsUrl(c.server)) return false
    const { appId, appSecret, scene, target } = qqResolved(c)
    return !!appId && !!appSecret && !!target && QQ_SCENES.has(scene)
  }
  const n = needs[c.type]
  return !!n && n.every((k) => c[k] != null && String(c[k]).trim() !== "")
}

export async function send(c, m, opts = {}) {
  try {
    if (!usable(c)) return { ok: false, error: "channel not configured" }
    return await kinds[c.type](c, m, opts)
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 200) }
  }
}
