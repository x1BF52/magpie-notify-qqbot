#!/usr/bin/env node
// One-click QQ Official Bot QR-code binding CLI for gateway-notify.
// Usage:
//   node qqbot-login.mjs [--keys my-mac,my-pc] [--min-minutes 3] [--include-text] [--no-test] [--no-save] [--show-secret]
import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { qrConnect } from "./qqbot-qr.mjs"
import { qrMatrix } from "./qr-matrix.mjs"
import { send } from "./channels.mjs"

function parseArgs(argv) {
  const args = { keys: null, minMinutes: null, includeText: null, lang: "zh", save: true, test: true, plugin: "", showSecret: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--keys" && argv[i + 1]) args.keys = argv[++i].split(",").map((s) => s.trim()).filter(Boolean)
    else if (a === "--min-minutes" && argv[i + 1]) args.minMinutes = Math.max(0, Number(argv[++i]) || 0)
    else if (a === "--include-text") args.includeText = true
    else if (a === "--lang" && argv[i + 1]) args.lang = argv[++i]
    else if (a === "--plugin" && argv[i + 1]) args.plugin = argv[++i]
    else if (a === "--no-save") args.save = false
    else if (a === "--no-test") args.test = false
    else if (a === "--show-secret") args.showSecret = true
    else if (a === "-h" || a === "--help") {
      console.log([
        "Usage: node qqbot-login.mjs [options]",
        "  --keys <k1,k2>      Only notify for these Magpie gateway key names or IDs",
        "  --min-minutes <n>   Minimum turn duration in minutes before pushing",
        "  --include-text      Include the start of the model's reply / error text",
        "  --lang <zh|en>      Notification language (default: zh)",
        "  --plugin <name>     Magpie plugin name/id (auto-detected by default)",
        "  --no-test           Skip sending a test push after binding",
        "  --no-save           Print options JSON instead of saving to magpie",
        "  --show-secret       Print full credentials in --no-save mode (default: redacted)",
      ].join("\n"))
      process.exit(0)
    }
  }
  return args
}

function redactSecrets(obj) {
  const copy = JSON.parse(JSON.stringify(obj))
  const keys = ["appSecret", "clientSecret", "token", "key", "secret", "webhook", "url", "headers", "topic"]
  if (Array.isArray(copy?.channels)) {
    for (const c of copy.channels) {
      if (!c || typeof c !== "object") continue
      for (const k of keys) if (Object.hasOwn(c, k)) c[k] = "***REDACTED***"
    }
  }
  return copy
}

function writeSecretTempFile(data) {
  const dir = mkdtempSync(join(tmpdir(), "magpie-notify-"))
  chmodSync(dir, 0o700)
  const file = join(dir, "options.json")
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 })
  chmodSync(file, 0o600)
  return file
}

function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

function renderHalfBlockQr(matrix) {
  const n = matrix.length
  const pad = 2
  const dark = (r, c) => (r >= 0 && r < n && c >= 0 && c < n ? matrix[r][c] : false)
  const lines = []
  for (let r = -pad; r < n + pad; r += 2) {
    let line = ""
    for (let c = -pad; c < n + pad; c++) {
      const top = dark(r, c)
      const bot = dark(r + 1, c)
      line += top && bot ? "█" : top ? "▀" : bot ? "▄" : " "
    }
    lines.push(line)
  }
  return lines.join("\n")
}

function tryRenderQr(url) {
  try { return renderHalfBlockQr(qrMatrix(url)) } catch {}
  try {
    return execFileSync("qrencode", ["-t", "ANSIUTF8", "-m", "2", url], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  } catch {}
  return ""
}

function detectPluginName(explicit) {
  if (explicit) return explicit
  try {
    const raw = execFileSync("magpie", ["plugin", "list", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    const list = JSON.parse(raw)
    const items = Array.isArray(list) ? list : Array.isArray(list?.plugins) ? list.plugins : []
    const hit = items.find((p) => {
      const s = `${p?.name ?? ""} ${p?.package ?? ""} ${p?.spec ?? ""} ${p?.id ?? ""}`.toLowerCase()
      return s.includes("gateway-notify") || s.includes("notify")
    })
    if (hit) return hit.name || hit.package || hit.id || "@magpie-community/gateway-notify"
  } catch {}
  return "@magpie-community/gateway-notify"
}

function readExistingOptions(plugin) {
  try {
    const raw = execFileSync("magpie", ["plugin", "options", plugin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    if (raw && raw.startsWith("{")) return JSON.parse(raw)
  } catch {}
  return {}
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const ac = new AbortController()
  process.on("SIGINT", () => { console.log("\n已取消绑定。"); ac.abort(); process.exit(130) })

  console.log("正在向 QQ 开放平台申请扫码绑定任务…")
  const cred = await qrConnect({
    signal: ac.signal,
    onQr(url) {
      const art = tryRenderQr(url)
      if (art) console.log("\n" + art)
      console.log("请用手机 QQ 扫描二维码，或直接在手机 QQ / 浏览器打开下方链接完成绑定：\n")
      console.log(`  ${url}\n`)
      console.log("等待扫码确认中（按 Ctrl+C 取消）…")
    },
    onExpired() {
      console.log("二维码已过期，正在自动刷新…")
    },
  })

  console.log(`\n✅ 扫码绑定成功！`)
  console.log(`  AppID:       ${cred.appId}`)
  console.log(`  User OpenID: ${cred.userOpenid || "(未返回，需手动填写 target)"}`)

  const channel = {
    type: "qqbot",
    appId: cred.appId,
    appSecret: cred.appSecret,
    scene: "c2c",
    target: cred.userOpenid,
  }

  if (args.test && cred.userOpenid) {
    console.log("\n正在发送测试消息到你的 QQ…")
    const res = await send(channel, {
      title: "✅ Magpie Notify 已连接 QQ 官方机器人",
      body: args.keys?.length ? `已限定提醒密钥: ${args.keys.join(", ")}` : "连接测试成功，后续长任务完成或失败时会推送到这里。",
      ok: true,
      event: { kind: "test" },
    })
    if (res.ok) console.log("✅ 测试消息发送成功！请检查手机 QQ。")
    else console.log(`⚠️ 测试消息发送失败 (status=${res.status ?? "?"}): ${res.error || "未知错误"}\n   如提示 IP 不在白名单，请在 q.qq.com 机器人后台「开发设置 → IP 白名单」中添加本机公网 IP。`)
  }

  const plugin = detectPluginName(args.plugin)
  const current = args.save ? readExistingOptions(plugin) : {}
  const prevChannels = Array.isArray(current.channels) ? current.channels.filter((c) => c && typeof c === "object") : []
  // Replace matching qqbot channel (same appId+target) or drop placeholder empty ntfy topic
  const cleaned = prevChannels.filter((c) => {
    if (c.type === "ntfy" && !String(c.topic ?? "").trim()) return false
    if (c.type === "qqbot" && String(c.appId ?? "") === channel.appId && String(c.target ?? c.openid ?? "") === channel.target) return false
    return true
  })
  const next = {
    ...current,
    enabled: current.enabled !== false,
    lang: current.lang || args.lang,
    channels: [...cleaned, channel],
  }
  if (args.keys) next.callerKeys = args.keys
  if (args.minMinutes != null) next.minMinutes = args.minMinutes
  if (args.includeText != null) next.includeText = args.includeText

  if (!args.save) {
    console.log("\n配置 JSON（--no-save 模式未自动写入）：")
    if (args.showSecret) {
      console.log("⚠️ 以下包含完整明文凭据，请勿分享或留存终端日志：")
      console.log(JSON.stringify(next, null, 2))
    } else {
      console.log(JSON.stringify(redactSecrets(next), null, 2))
      console.log("\n（敏感字段已脱敏；如需打印完整明文凭据请加 --show-secret，注意防止终端日志泄露）")
    }
    return
  }

  try {
    // magpie plugin options currently only accepts JSON via CLI arguments, not stdin
    execFileSync("magpie", ["plugin", "options", plugin, JSON.stringify(next)], { stdio: "inherit" })
    console.log(`\n✅ 已自动写入 Magpie 插件 (${plugin}) 配置！`)
  } catch (e) {
    const reason = e?.code || (e?.status != null ? `exit ${e.status}` : "unknown error")
    console.log(`\n⚠️ 自动写入 Magpie 配置失败（请确认已先执行 magpie plugin add 安装插件，${reason}）`)
    const file = writeSecretTempFile(next)
    const dir = dirname(file)
    console.log("你也可以手动执行（凭据已写入仅当前用户可读的临时文件，避免出现在终端日志中）：\n")
    console.log(`magpie plugin options ${shellQuote(plugin)} "$(cat ${shellQuote(file)})"`)
    console.log(`\n⚠️ 导入完成后请立即删除临时文件：rm -rf ${shellQuote(dir)}`)
  }
}

main().catch((e) => {
  if (e?.name === "AbortError") process.exit(130)
  console.error("绑定失败:", e?.message ?? e)
  process.exit(1)
})
