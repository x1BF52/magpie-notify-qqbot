// Zero-dependency QQ Official Bot QR-code binding protocol (compatible with
// @tencent-connect/qqbot-connector): creates a bind task on q.qq.com, polls
// until the user scans with mobile QQ, and decrypts the returned AppSecret
// via AES-256-GCM to obtain { appId, appSecret, userOpenid }.
import { createDecipheriv, randomBytes } from "node:crypto"

export const BindStatus = { NONE: 0, PENDING: 1, COMPLETED: 2, EXPIRED: 3 }
const DEFAULT_HOST = "q.qq.com"
const DEFAULT_TIMEOUT = 10_000
const DEFAULT_POLL_MS = 2_000

export function generateBindKey() {
  return randomBytes(32).toString("base64")
}

export function decryptSecret(encryptedBase64, keyBase64) {
  const key = Buffer.from(keyBase64, "base64")
  const raw = Buffer.from(encryptedBase64, "base64")
  if (raw.length <= 28) throw new Error("encrypted secret too short")
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(raw.length - 16)
  const ciphertext = raw.subarray(12, raw.length - 16)
  const decipher = createDecipheriv("aes-256-gcm", key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
}

export function buildConnectUrl(taskId, source = "", host = DEFAULT_HOST) {
  return `https://${host}/qqbot/openclaw/connect.html?task_id=${encodeURIComponent(taskId)}&source=${encodeURIComponent(source)}&_wv=2`
}

function combineSignals(signal, timeoutMs) {
  if (!signal) return AbortSignal.timeout(timeoutMs)
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new DOMException("The operation timed out", "TimeoutError")), timeoutMs)
  timer.unref?.()
  const onAbort = () => { clearTimeout(timer); ac.abort(signal.reason) }
  if (signal.aborted) onAbort()
  else signal.addEventListener("abort", onAbort, { once: true })
  return ac.signal
}

async function postJson(url, body, timeoutMs = DEFAULT_TIMEOUT, signal) {
  const sig = combineSignals(signal, timeoutMs)
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    signal: sig,
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`)
  return res.json()
}

export async function createBindTask(opts = {}) {
  const host = opts.host || DEFAULT_HOST
  const key = opts.key || generateBindKey()
  const data = await postJson(`https://${host}/lite/create_bind_task`, { key }, opts.timeoutMs, opts.signal)
  if (data?.retcode !== 0 || !data?.data?.task_id) {
    throw new Error(data?.msg || "create_bind_task failed")
  }
  return { taskId: String(data.data.task_id), key }
}

export async function pollBindResult(taskId, opts = {}) {
  const host = opts.host || DEFAULT_HOST
  const data = await postJson(`https://${host}/lite/poll_bind_result`, { task_id: taskId }, opts.timeoutMs, opts.signal)
  if (data?.retcode !== 0) {
    throw new Error(data?.msg || "poll_bind_result failed")
  }
  return {
    status: data?.data?.status ?? BindStatus.NONE,
    botAppId: String(data?.data?.bot_appid ?? ""),
    botEncryptSecret: String(data?.data?.bot_encrypt_secret ?? ""),
    userOpenid: data?.data?.user_openid ? String(data.data.user_openid) : "",
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException("Aborted", "AbortError")); return }
    const onAbort = () => { clearTimeout(t); reject(new DOMException("Aborted", "AbortError")) }
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve() }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export async function qrConnect(opts = {}) {
  const host = opts.host || DEFAULT_HOST
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS
  const maxConsecutiveErrors = opts.maxConsecutiveErrors ?? 10
  const maxExpiredRefreshes = opts.maxExpiredRefreshes ?? 5
  const maxPollMs = opts.maxPollMs ?? 30_000
  const signal = opts.signal
  let expiredCount = 0
  let consecutiveErrors = 0
  for (;;) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    const { taskId, key } = await createBindTask({ host, timeoutMs: opts.timeoutMs, signal })
    const url = buildConnectUrl(taskId, opts.source || "", host)
    await opts.onQr?.(url, taskId)
    for (;;) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
      let res
      try {
        res = await pollBindResult(taskId, { host, timeoutMs: opts.timeoutMs, signal })
        consecutiveErrors = 0
      } catch (e) {
        if (signal?.aborted || e?.name === "AbortError") throw e
        consecutiveErrors++
        await opts.onError?.(e, consecutiveErrors)
        if (consecutiveErrors >= maxConsecutiveErrors) throw e
        await sleep(Math.min(pollMs * 2 ** (consecutiveErrors - 1), maxPollMs), signal)
        continue
      }
      if (res.status === BindStatus.COMPLETED) {
        const appSecret = decryptSecret(res.botEncryptSecret, key)
        return { appId: res.botAppId, appSecret, userOpenid: res.userOpenid }
      }
      if (res.status === BindStatus.EXPIRED) {
        expiredCount++
        if (expiredCount > maxExpiredRefreshes) throw new Error("QR bind expired too many times")
        await opts.onExpired?.()
        break
      }
      await sleep(pollMs, signal)
    }
  }
}
