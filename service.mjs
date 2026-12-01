// Loopback-only HTTP service for the Notify plugin page (proxied by Magpie's
// GUI via magpie.page.service — works inside Docker and behind reverse proxies
// with no extra port exposure).
//
// Serves the Notify UI from ./page/ (without the static page's connect-src 'none'
// CSP restriction) alongside the local helper API:
//   GET  /health               -> { ok: true }
//   POST /qqbot/qr/start       -> { ok: true, taskId, url, matrix }
//   GET  /qqbot/qr/poll?taskId -> { ok: true, status: "pending"|"expired"|"completed", appId?, appSecret?, userOpenid? }
//   POST /test                 -> { ok, status?, error? }
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { BindStatus, buildConnectUrl, createBindTask, decryptSecret, pollBindResult } from "./qqbot-qr.mjs"
import { qrMatrix } from "./qr-matrix.mjs"
import { send } from "./channels.mjs"

export const DEFAULT_SERVICE_PORT = 18427
const TASK_TTL = 15 * 60 * 1000
const MAX_TASKS = 20
const PAGE_DIR = fileURLToPath(new URL("./page/", import.meta.url))

const STATIC_FILES = {
  "/": ["service.html", "text/html; charset=utf-8"],
  "/index.html": ["service.html", "text/html; charset=utf-8"],
  "/service-bridge.js": ["service-bridge.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/i18n.js": ["i18n.js", "text/javascript; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
}

// taskId -> { key, url, at }
const tasks = new Map()

function pruneTasks() {
  const cutoff = Date.now() - TASK_TTL
  for (const [k, v] of tasks) if (v.at < cutoff) tasks.delete(k)
  while (tasks.size > MAX_TASKS) tasks.delete(tasks.keys().next().value)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let len = 0
    req.on("data", (c) => {
      len += c.length
      if (len > 65_536) { req.destroy(); reject(new Error("body too large")); return }
      chunks.push(c)
    })
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim()
      if (!text) return resolve({})
      try { resolve(JSON.parse(text)) } catch { reject(new Error("invalid json")) }
    })
    req.on("error", reject)
  })
}

function corsHeaders(req) {
  // Inside Magpie's sandboxed iframe ("sandbox allow-scripts"), document origin
  // is "null", so browsers send Origin: null and require ACAO on fetch replies.
  const origin = req.headers?.origin
  return {
    "access-control-allow-origin": origin || "*",
    ...(origin ? { "access-control-allow-credentials": "true" } : {}),
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type",
    "vary": "Origin",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  }
}

function replyJson(req, res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    ...corsHeaders(req),
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  })
  res.end(body)
}

export async function handleRequest(req, res) {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req))
      res.end()
      return
    }

    const u = new URL(req.url || "/", "http://127.0.0.1")
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : "/"

    if (req.method === "GET" && Object.hasOwn(STATIC_FILES, path)) {
      const [file, type] = STATIC_FILES[path]
      const buf = await readFile(join(PAGE_DIR, file))
      res.writeHead(200, {
        ...corsHeaders(req),
        "content-type": type,
        "content-length": buf.length,
      })
      res.end(buf)
      return
    }

    if (req.method === "GET" && path === "/health") {
      return replyJson(req, res, 200, { ok: true })
    }

    if ((req.method === "POST" || req.method === "GET") && path === "/qqbot/qr/start") {
      pruneTasks()
      const { taskId, key } = await createBindTask()
      const url = buildConnectUrl(taskId)
      tasks.set(taskId, { key, url, at: Date.now() })
      let matrix = null
      try { matrix = qrMatrix(url) } catch {}
      return replyJson(req, res, 200, { ok: true, taskId, url, matrix })
    }

    if (req.method === "GET" && path === "/qqbot/qr/poll") {
      pruneTasks()
      const taskId = u.searchParams.get("taskId") || ""
      const entry = tasks.get(taskId)
      if (!entry) return replyJson(req, res, 200, { ok: true, status: "expired" })
      let got
      try {
        got = await pollBindResult(taskId)
      } catch (e) {
        // Keep polling through transient upstream hiccups instead of aborting the UI
        return replyJson(req, res, 200, { ok: true, status: "pending", transientError: String(e?.message ?? e).slice(0, 120) })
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

    if ((req.method === "POST" || req.method === "GET") && path === "/test") {
      let body
      if (req.method === "GET") {
        const raw = u.searchParams.get("data") || ""
        try { body = raw ? JSON.parse(raw) : {} } catch { return replyJson(req, res, 400, { ok: false, error: "invalid json" }) }
      } else {
        body = await readJson(req)
      }
      const ch = body?.channel
      if (!ch || typeof ch !== "object") return replyJson(req, res, 400, { ok: false, error: "missing channel" })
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
      const result = await send(ch, m)
      return replyJson(req, res, 200, result)
    }

    return replyJson(req, res, 404, { ok: false, error: "not found" })
  } catch (e) {
    return replyJson(req, res, 500, { ok: false, error: String(e?.message ?? e).slice(0, 200) })
  }
}

export function startService(port = DEFAULT_SERVICE_PORT) {
  const p = Number(port) || DEFAULT_SERVICE_PORT
  return new Promise((resolve, reject) => {
    const s = createServer((req, res) => { handleRequest(req, res) })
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
}
