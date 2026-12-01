// Tiny loopback-only HTTP service for the Notify plugin page (proxied by
// Magpie's GUI at window.magpie.service — works inside Docker and behind
// reverse proxies with no extra port mapping).
//
// Endpoints:
//   GET  /health               -> { ok: true }
//   POST /qqbot/qr/start       -> { ok: true, taskId, url, matrix }
//   GET  /qqbot/qr/poll?taskId -> { ok: true, status: "pending"|"expired"|"completed", appId?, appSecret?, userOpenid? }
//   POST /test                 -> { ok, status?, error? }
import { createServer } from "node:http"
import { BindStatus, buildConnectUrl, createBindTask, decryptSecret, pollBindResult } from "./qqbot-qr.mjs"
import { qrMatrix } from "./qr-matrix.mjs"
import { send } from "./channels.mjs"

export const DEFAULT_SERVICE_PORT = 18427
const TASK_TTL = 15 * 60 * 1000
const MAX_TASKS = 20

// taskId -> { key, url, at }
const tasks = new Map()
let server = null
let activePort = 0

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

function reply(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  })
  res.end(body)
}

export async function handleRequest(req, res) {
  try {
    const u = new URL(req.url || "/", "http://127.0.0.1")
    const path = u.pathname.replace(/\/+$/, "") || "/"

    if (req.method === "GET" && path === "/health") {
      return reply(res, 200, { ok: true })
    }

    if (req.method === "POST" && path === "/qqbot/qr/start") {
      pruneTasks()
      const { taskId, key } = await createBindTask()
      const url = buildConnectUrl(taskId)
      tasks.set(taskId, { key, url, at: Date.now() })
      let matrix = null
      try { matrix = qrMatrix(url) } catch {}
      return reply(res, 200, { ok: true, taskId, url, matrix })
    }

    if (req.method === "GET" && path === "/qqbot/qr/poll") {
      pruneTasks()
      const taskId = u.searchParams.get("taskId") || ""
      const entry = tasks.get(taskId)
      if (!entry) return reply(res, 200, { ok: true, status: "expired" })
      const got = await pollBindResult(taskId)
      if (got.status === BindStatus.COMPLETED) {
        tasks.delete(taskId)
        const appSecret = decryptSecret(got.botEncryptSecret, entry.key)
        return reply(res, 200, {
          ok: true,
          status: "completed",
          appId: got.botAppId,
          appSecret,
          userOpenid: got.userOpenid || "",
        })
      }
      if (got.status === BindStatus.EXPIRED) {
        tasks.delete(taskId)
        return reply(res, 200, { ok: true, status: "expired" })
      }
      return reply(res, 200, { ok: true, status: "pending" })
    }

    if (req.method === "POST" && path === "/test") {
      const body = await readJson(req)
      const ch = body?.channel
      if (!ch || typeof ch !== "object") return reply(res, 400, { ok: false, error: "missing channel" })
      const zh = body?.lang === "zh"
      const m = zh
        ? { title: "✅ Magpie Notify 测试推送", body: "渠道连通正常，后续任务完成或失败时会推送到这里。", ok: true, event: { kind: "test" } }
        : { title: "✅ Magpie Notify test push", body: "Channel is working. Future turn completions and failures will arrive here.", ok: true, event: { kind: "test" } }
      const result = await send(ch, m)
      return reply(res, 200, result)
    }

    return reply(res, 404, { ok: false, error: "not found" })
  } catch (e) {
    return reply(res, 500, { ok: false, error: String(e?.message ?? e).slice(0, 200) })
  }
}

export function startService(port = DEFAULT_SERVICE_PORT) {
  const p = Number(port) || DEFAULT_SERVICE_PORT
  if (server && activePort === p) return server
  stopService()
  activePort = p
  const s = createServer((req, res) => { handleRequest(req, res) })
  s.on("error", () => {
    // Another instance may already hold the port; fail silently so hooks are never affected
    if (server === s) { server = null; activePort = 0 }
  })
  try {
    s.listen(p, "127.0.0.1")
    s.unref?.()
    server = s
  } catch {
    server = null
    activePort = 0
  }
  return server
}

export function stopService() {
  if (!server) return
  try { server.close() } catch {}
  server = null
  activePort = 0
}

export function resetServiceTasks() {
  tasks.clear()
}
