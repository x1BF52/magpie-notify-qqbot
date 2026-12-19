// Notify's page: the plugin's options, edited without touching a file.
// Everything is drawn from the saved options and written back whole, so a
// field this page doesn't know (a webhook's headers, a Gotify channel's
// extras) is kept as it was.
(function () {
  "use strict"
  var t = window.NotifyI18n.t
  var root = document.getElementById("root")

  var DEFAULTS = { enabled: true, channels: [], minMinutes: 3, cooldownSeconds: 30, errors: true, agents: [], callerKeys: [], allOrigins: true, includeText: true, maxTextLength: 500, accounts: true, lang: "zh" }
  // kind -> { name, fields: [key, label, kind, required, choices?, fallback?] }
  var KINDS = {
    ntfy: { name: "ntfy", fields: [["topic", "Topic", "text", 1], ["server", "Server", "text"], ["token", "Token", "secret"], ["priority", "Priority", "number"]] },
    bark: { name: "Bark", fields: [["key", "Key", "secret", 1], ["server", "Server", "text"], ["group", "Group", "text"], ["sound", "Sound", "text"]] },
    gotify: { name: "Gotify", fields: [["server", "Server", "text", 1], ["token", "Token", "secret", 1], ["priority", "Priority", "number"]] },
    serverchan: { name: "Server酱", fields: [["key", "Key", "secret", 1]] },
    feishu: { name: "Feishu", fields: [["webhook", "Webhook URL", "secret", 1], ["secret", "Secret", "secret"]] },
    dingtalk: { name: "DingTalk", fields: [["webhook", "Webhook URL", "secret", 1], ["secret", "Secret", "secret"]] },
    wecom: { name: "WeCom", fields: [["webhook", "Webhook URL", "secret", 1]] },
    telegram: { name: "Telegram", fields: [["token", "Token", "secret", 1], ["chatId", "Chat ID", "text", 1]] },
    qqbot: {
      name: "QQ Official Bot",
      fields: [
        ["appId", "AppID", "text", 1],
        ["appSecret", "AppSecret", "secret", 1],
        ["target", "Target ID (OpenID / Channel ID)", "text", 1]
      ],
      advanced: [
        ["markdown", "Markdown format", "bool", 0, null, true],
        ["scene", "Scene", "menu", 0, [["c2c", "QQ Private (C2C)"], ["group", "QQ Group"], ["channel", "Guild Channel"], ["dms", "Guild DM"]], "c2c"],
        ["sandbox", "Sandbox", "bool"],
        ["server", "API Server (optional)", "text"]
      ]
    },
    webhook: {
      name: "Custom webhook",
      fields: [
        ["url", "Webhook URL", "text", 1],
        ["token", "Bearer Token", "secret"]
      ],
      advanced: [["markdown", "Markdown format", "bool", 0, null, false]]
    }
  }
  var LANGS = [["en", "English"], ["zh", "中文"]]

  var saved = null // the options as the plugin has them
  var draft = null // what the page shows
  var note = ["", false]
  var busy = false
  var openMenu = null
  var qrState = null // { channelIndex, status, taskId, url, matrix, msg, err, timer }
  var testState = {} // channel index -> { text, err }

  function svcUrl(path) {
    if (!window.__notifyServiceHost) return ""
    var base = (window.magpie && window.magpie.service) || String(location.href || "").split(/[?#]/)[0].replace(/\/index\.html$/, "/")
    return String(base).replace(/\/+$/, "") + path
  }

  function svcFetch(url, opts) {
    var o = Object.assign({ credentials: "include" }, opts || {})
    var method = String(o.method || "GET").toUpperCase()
    if (method !== "GET" && method !== "HEAD") return fetch(url, o)
    return fetch(url, o).catch(function () {
      return fetch(url, Object.assign({}, opts || {}, { credentials: "omit" }))
    })
  }

  function getServiceToken() {
    var m = document.querySelector('meta[name="notify-token"]')
    return m ? String(m.getAttribute("content") || "") : ""
  }

  function refreshServiceToken() {
    var url = svcUrl("/")
    if (!url) return Promise.resolve(false)
    return svcFetch(url, { method: "GET", cache: "no-store" }).then(function (r) {
      if (!r.ok) return false
      return r.text().then(function (html) {
        var match = /<meta\s+name=["']notify-token["']\s+content=["']([a-f0-9]+)["']/i.exec(html)
        if (!match) return false
        var meta = document.querySelector('meta[name="notify-token"]')
        if (!meta) {
          meta = document.createElement("meta")
          meta.name = "notify-token"
          document.head.appendChild(meta)
        }
        meta.setAttribute("content", match[1])
        return true
      })
    }).catch(function () { return false })
  }

  function svcPost(path, data, fetchOpts) {
    var url = svcUrl(path)
    var payload = Object.assign({}, data || {})
    function send() {
      return svcFetch(url, Object.assign({
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8" },
        body: JSON.stringify(Object.assign({}, payload, { token: getServiceToken() }))
      }, fetchOpts || {}))
    }
    return send().then(function (r) {
      if (r.status !== 403) return r
      return r.clone().json().catch(function () { return null }).then(function (body) {
        if (!body || body.error !== "invalid session token") return r
        return refreshServiceToken().then(function (refreshed) {
          return refreshed ? send() : r
        })
      })
    })
  }

  function stopQr() {
    if (qrState && qrState.timer) clearTimeout(qrState.timer)
    if (qrState && qrState.taskId && qrState.nonce) {
      svcPost("/qqbot/qr/cancel", { taskId: qrState.taskId, nonce: qrState.nonce }, { keepalive: true }).catch(function () {})
    }
    qrState = null
  }

  window.addEventListener("beforeunload", stopQr)
  document.addEventListener("visibilitychange", function () {
    if (!qrState || !qrState.taskId) return
    if (document.hidden) {
      if (qrState.timer) { clearTimeout(qrState.timer); qrState.timer = null }
    } else if (!qrState.timer) {
      scheduleQrPoll()
    }
  })

  function startQr(channelIndex, expireCount) {
    stopQr()
    var url = svcUrl("/qqbot/qr/start")
    if (!url) {
      qrState = { channelIndex: channelIndex, status: "error", url: "", matrix: null, msg: t("Plugin service unavailable. Restart Magpie (or container) after updating the plugin, or run node qqbot-login.mjs."), err: true, timer: null }
      render()
      return
    }
    var state = { channelIndex: channelIndex, status: "loading", url: "", matrix: null, msg: t("Waiting for scan…"), err: false, timer: null, inFlight: false, nonce: "", errors: 0, expireCount: expireCount || 0 }
    qrState = state
    render()
    svcPost("/qqbot/qr/start", {}).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status)
      return r.json()
    }).then(function (d) {
      if (qrState !== state) return
      if (!d || !d.ok || !d.taskId) {
        state.status = "error"; state.msg = (d && d.error) || t("Failed to start QR login"); state.err = true; render(); return
      }
      state.status = "ready"; state.taskId = d.taskId; state.url = d.url; state.matrix = d.matrix; state.msg = t("Waiting for scan…"); state.err = false
      state.nonce = d.nonce || ""
      state.errors = 0
      state.expireCount = expireCount || 0
      render()
      scheduleQrPoll()
    }).catch(function (e) {
      if (qrState !== state) return
      state.status = "error"; state.msg = String(e && e.message || e) + " (" + url + ")"; state.err = true; render()
    })
  }

  function scheduleQrPoll() {
    if (!qrState || !qrState.taskId || document.hidden || qrState.timer || qrState.inFlight) return
    var state = qrState
    var taskId = state.taskId
    var nonce = state.nonce || ""
    var delay = state.errors > 0 ? Math.min(2000 * Math.pow(2, state.errors - 1), 30000) : 2000
    state.timer = setTimeout(function () {
      state.timer = null
      if (qrState !== state || state.taskId !== taskId) return
      state.inFlight = true
      svcPost("/qqbot/qr/poll", { taskId: taskId, nonce: nonce }).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status)
        return r.json()
      }).then(function (d) {
        state.inFlight = false
        if (qrState !== state || state.taskId !== taskId) return
        if (d && d.status === "completed" && d.appId) {
          var targetIdx = state.channelIndex
          state.taskId = ""
          stopQr()
          applyQqCreds(targetIdx, d.appId, d.appSecret, d.userOpenid || "")
          note = [t("QQ Bot bound! Click Save below to apply."), false]
          render()
          return
        }
        if (d && d.status === "expired") {
          state.taskId = ""
          if ((state.expireCount || 0) >= 3) {
            state.status = "error"; state.msg = t("QR expired. Click Refresh QR."); state.err = true; render(); return
          }
          state.msg = t("QR expired, refreshing…"); render()
          startQr(state.channelIndex, (state.expireCount || 0) + 1)
          return
        }
        if (d && d.status === "failed") {
          state.status = "error"; state.msg = d.error || t("QR login failed"); state.err = true; state.taskId = ""; render(); return
        }
        if (d && d.status === "pending" && d.transientError) {
          state.errors = (state.errors || 0) + 1
          state.msg = t("Waiting for scan…") + " (" + d.transientError + ")"
          render()
          if (state.errors >= 10) {
            state.status = "error"; state.err = true; state.taskId = ""; render(); return
          }
          scheduleQrPoll()
          return
        }
        if (state.errors > 0) {
          state.errors = 0
          state.msg = t("Waiting for scan…")
          render()
        }
        scheduleQrPoll()
      }).catch(function (e) {
        state.inFlight = false
        if (qrState !== state || state.taskId !== taskId) return
        state.errors = (state.errors || 0) + 1
        if (state.errors >= 10) {
          if (state.nonce) svcPost("/qqbot/qr/cancel", { taskId: taskId, nonce: state.nonce }, { keepalive: true }).catch(function () {})
          state.status = "error"
          state.msg = String(e && e.message || e)
          state.err = true
          state.taskId = ""
          render()
          return
        }
        scheduleQrPoll()
      })
    }, delay)
  }

  function applyQqCreds(channelIndex, appId, appSecret, userOpenid) {
    var target = draft.channels[channelIndex]
    if (!target || target.type !== "qqbot") {
      target = { type: "qqbot" }
      draft.channels.push(target)
    }
    target.appId = appId
    target.appSecret = appSecret
    delete target.clientSecret
    if (userOpenid) { target.target = userOpenid; delete target.openid; delete target.userOpenid }
    if (!target.scene) target.scene = "c2c"
    delete target.off
    change()
  }

  function buildQrSvg(matrix) {
    var ns = "http://www.w3.org/2000/svg"
    var n = matrix.length, pad = 2, total = n + pad * 2
    var svg = document.createElementNS(ns, "svg")
    svg.setAttribute("class", "qr-svg")
    svg.setAttribute("viewBox", "0 0 " + total + " " + total)
    svg.setAttribute("shape-rendering", "crispEdges")
    var bg = document.createElementNS(ns, "rect")
    bg.setAttribute("width", String(total)); bg.setAttribute("height", String(total)); bg.setAttribute("fill", "#fff")
    svg.appendChild(bg)
    var d = []
    for (var r = 0; r < n; r++) {
      for (var c = 0; c < n; c++) {
        if (matrix[r][c]) d.push("M" + (c + pad) + "," + (r + pad) + "h1v1h-1z")
      }
    }
    var path = document.createElementNS(ns, "path")
    path.setAttribute("d", d.join("")); path.setAttribute("fill", "#000")
    svg.appendChild(path)
    return svg
  }

  function qrBox() {
    var box = el("div", "qr-box")
    if (qrState.matrix) box.appendChild(buildQrSvg(qrState.matrix))
    var info = el("div", "qr-info")
    info.appendChild(el("div", "qr-title", t("Scan with mobile QQ to bind your bot")))
    if (qrState.url) {
      var a = el("a", "qr-link", qrState.url)
      a.href = qrState.url; a.target = "_blank"; a.rel = "noopener noreferrer"
      info.appendChild(a)
    }
    info.appendChild(el("div", "qr-msg" + (qrState.err ? " error" : ""), qrState.msg))
    var acts = el("div", "qr-actions")
    if (qrState.url) {
      var openBtn = el("a", "", "")
      openBtn.href = qrState.url; openBtn.target = "_blank"; openBtn.rel = "noopener noreferrer"
      var ob = el("button", "primary", t("Open bind link"))
      ob.type = "button"
      openBtn.appendChild(ob)
      acts.appendChild(openBtn)
      var cp = el("button", "", t("Copy link"))
      cp.type = "button"
      cp.addEventListener("click", function () {
        var done = function () { cp.textContent = t("Copied") }
        var fallback = function () {
          try {
            var ta = document.createElement("textarea")
            ta.value = qrState.url; ta.style.position = "fixed"; ta.style.opacity = "0"
            document.body.appendChild(ta); ta.select(); document.execCommand("copy"); document.body.removeChild(ta)
            done()
          } catch (_) {}
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(qrState.url).then(done).catch(fallback)
        } else {
          fallback()
        }
      })
      acts.appendChild(cp)
    }
    var rf = el("button", "", t("Refresh QR"))
    rf.type = "button"
    rf.addEventListener("click", function () { startQr(qrState.channelIndex) })
    var cl = el("button", "quiet", t("Cancel"))
    cl.type = "button"
    cl.addEventListener("click", function () { stopQr(); render() })
    acts.append(rf, cl)
    info.appendChild(acts)
    box.appendChild(info)
    return box
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }
  var same = function (a, b) { return JSON.stringify(a) === JSON.stringify(b) }
  var dirty = function () { return !same(draft, saved) }
  function fill(o) {
    var r = Object.assign({}, DEFAULTS, o && typeof o === "object" ? o : {})
    r.channels = (Array.isArray(r.channels) ? r.channels : r.channels ? [r.channels] : []).filter(function (c) { return c && typeof c === "object" }).map(function (c) { return Object.assign({}, c) })
    r.agents = Array.isArray(r.agents) ? r.agents.map(String) : typeof r.agents === "string" && r.agents ? r.agents.split(",").map(function (s) { return s.trim() }).filter(Boolean) : []
    r.callerKeys = Array.isArray(r.callerKeys) ? r.callerKeys.map(String) : typeof r.callerKeys === "string" && r.callerKeys ? r.callerKeys.split(",").map(function (s) { return s.trim() }).filter(Boolean) : []
    return r
  }
  function change() { note = ["", false]; renderBar() }

  function toggle(on, label, fn) {
    var b = el("button", "switch")
    b.type = "button"
    b.setAttribute("role", "switch")
    b.setAttribute("aria-checked", on ? "true" : "false")
    b.setAttribute("aria-label", label)
    b.addEventListener("click", function () {
      var next = b.getAttribute("aria-checked") !== "true"
      b.setAttribute("aria-checked", next ? "true" : "false")
      fn(next)
    })
    return b
  }

  // the app's own menu, not a native select
  function menu(label, items, current, pick) {
    var wrap = el("div", "menu")
    var btn = el("button", "", label)
    btn.type = "button"
    btn.setAttribute("aria-haspopup", "listbox")
    var pop = el("div", "pop")
    pop.hidden = true
    pop.setAttribute("role", "listbox")
    items.forEach(function (it) {
      var o = el("button", "", it[1])
      o.type = "button"
      o.setAttribute("role", "option")
      o.setAttribute("aria-selected", it[0] === current ? "true" : "false")
      o.addEventListener("click", function () { close(); pick(it[0]) })
      pop.appendChild(o)
    })
    function close() { pop.hidden = true; btn.setAttribute("aria-expanded", "false"); if (openMenu === close) openMenu = null }
    btn.addEventListener("click", function (e) {
      e.stopPropagation()
      var was = pop.hidden
      if (openMenu) openMenu()
      if (was) { pop.hidden = false; btn.setAttribute("aria-expanded", "true"); openMenu = close }
    })
    wrap.append(btn, pop)
    return wrap
  }
  document.addEventListener("click", function () { if (openMenu) openMenu() })
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && openMenu) openMenu() })

  function numberRow(label, key, max) {
    var row = el("div", "row")
    var l = el("label", "", t(label))
    var i = el("input")
    i.type = "number"; i.min = "0"; if (max != null) i.max = String(max); i.value = String(draft[key])
    i.addEventListener("input", function () {
      var n = Math.max(0, Number(i.value) || 0)
      draft[key] = max != null ? Math.min(max, n) : n
      change()
    })
    row.append(l, i)
    return row
  }
  function switchRow(label, key) {
    var row = el("div", "row")
    row.append(el("span", "name", t(label)), toggle(draft[key] !== false && !!draft[key], t(label), function (v) { draft[key] = v; change() }))
    return row
  }

  function missing(c) {
    var k = KINDS[c.type]
    if (!k) return true
    if (c.type === "qqbot") {
      var secret = c.appSecret != null ? c.appSecret : c.clientSecret
      var target = c.target != null ? c.target : (c.openid || c.userOpenid || c.groupOpenid || c.channelId || c.guildId)
      return !String(c.appId || "").trim() || !String(secret || "").trim() || !String(target || "").trim()
    }
    return k.fields.some(function (f) { return f[3] && (c[f[0]] == null || String(c[f[0]]).trim() === "") })
  }

  function renderFields(c, i, list) {
    var fields = el("div", "fields")
    list.forEach(function (f) {
      var id = "c" + i + f[0]
      var lab = el("label", "", t(f[1]))
      lab.htmlFor = id
      if (f[2] === "menu") {
        var cur = c[f[0]] || f[5] || ""
        var items = f[4].map(function (it) { return [it[0], t(it[1])] })
        var found = items.filter(function (it) { return it[0] === cur })[0]
        fields.append(lab, menu(found ? found[1] : cur, items, cur, function (v) {
          c[f[0]] = v; change(); render()
        }))
        return
      }
      if (f[2] === "bool") {
        var on = f[5] === true ? c[f[0]] !== false : !!c[f[0]]
        fields.append(lab, toggle(on, t(f[1]), function (v) {
          if (f[5] === true) {
            if (v) delete c[f[0]]; else c[f[0]] = false
          } else {
            if (v) c[f[0]] = true; else delete c[f[0]]
          }
          change()
        }))
        return
      }
      var inp = el("input")
      inp.id = id
      inp.type = f[2] === "secret" ? "password" : f[2] === "number" ? "number" : "text"
      inp.autocomplete = "off"
      inp.spellcheck = false
      var val = c[f[0]]
      if (val == null && c.type === "qqbot") {
        if (f[0] === "appSecret") val = c.clientSecret
        if (f[0] === "target") val = c.openid || c.userOpenid || c.groupOpenid || c.channelId || c.guildId
      }
      inp.value = val == null ? "" : String(val)
      inp.addEventListener("input", function () {
        var v = inp.value.trim()
        if (c.type === "qqbot") {
          if (f[0] === "appSecret") delete c.clientSecret
          if (f[0] === "target") { delete c.openid; delete c.userOpenid; delete c.groupOpenid; delete c.channelId; delete c.guildId }
        }
        if (v === "") delete c[f[0]]
        else if (f[2] === "number" || (f[0] === "chatId" && /^-?\d+$/.test(v))) c[f[0]] = Number(v)
        else c[f[0]] = v
        change()
      })
      fields.append(lab, inp)
    })
    return fields
  }

  function channel(c, i) {
    var k = KINDS[c.type]
    var isIncomplete = missing(c)
    var box = el("div", "box chan" + (c.off ? " paused" : ""))
    var head = el("div", "chan-head")
    head.appendChild(el("span", "title", k ? t(k.name) : String(c.type || "?")))
    if (!c.off && isIncomplete) head.appendChild(el("span", "warn", t("Incomplete, skipped")))
    if (c.type === "qqbot") {
      var qrb = el("button", isIncomplete ? "primary" : "quiet", t(isIncomplete ? "QR Bind" : "Re-bind QR"))
      qrb.type = "button"
      qrb.addEventListener("click", function () { startQr(i) })
      head.appendChild(qrb)
    }
    if (svcUrl("/test") && !isIncomplete) {
      var tb = el("button", "quiet", t("Test"))
      tb.type = "button"
      tb.addEventListener("click", function () {
        testState[i] = { text: t("Testing…"), err: false }; render()
        // text/plain keeps POST a CORS simple request (no OPTIONS preflight) while keeping secrets out of URLs
        svcPost("/test", { channel: c, lang: draft.lang }).then(function (r) {
          return r.json().catch(function () {
            if (!r.ok) throw new Error("HTTP " + r.status)
            return null
          })
        }).then(function (d) {
          testState[i] = d && d.ok ? { text: t("Test push sent!"), err: false } : { text: t("Test failed: ") + ((d && d.error) || "unknown"), err: true }
          render()
        }).catch(function (e) {
          testState[i] = { text: t("Test failed: ") + String(e && e.message || e), err: true }; render()
        })
      })
      head.appendChild(tb)
    }
    var rm = el("button", "quiet", t("Remove"))
    rm.type = "button"
    rm.addEventListener("click", function () {
      if (qrState) {
        if (qrState.channelIndex === i) stopQr()
        else if (qrState.channelIndex > i) qrState.channelIndex--
      }
      testState = {}; draft.channels.splice(i, 1); change(); render()
    })
    head.append(toggle(!c.off, t("Sending"), function (v) { if (v) delete c.off; else c.off = true; box.classList.toggle("paused", !v); change() }), rm)
    box.appendChild(head)
    if (qrState && qrState.channelIndex === i) box.appendChild(qrBox())
    if (testState[i]) box.appendChild(el("div", "test-msg" + (testState[i].err ? " error" : ""), testState[i].text))
    if (k) {
      box.appendChild(renderFields(c, i, k.fields))
      var det = el("details", "adv")
      det.appendChild(el("summary", "", t("Advanced options")))
      var advFields = k.advanced && k.advanced.length ? renderFields(c, i, k.advanced) : el("div", "fields")
      // optional per-channel gateway key override (kept in Advanced to avoid duplicating the global filter)
      var kid = "c" + i + "callerKeys"
      var klab = el("label", "", t("Channel-only keys (override)"))
      klab.htmlFor = kid
      var kinp = el("input")
      kinp.id = kid; kinp.type = "text"; kinp.spellcheck = false; kinp.placeholder = t("e.g. my-mac, my-pc")
      kinp.value = Array.isArray(c.callerKeys) ? c.callerKeys.join(", ") : typeof c.callerKeys === "string" ? c.callerKeys : ""
      kinp.addEventListener("input", function () {
        var list = kinp.value.split(",").map(function (s) { return s.trim() }).filter(Boolean)
        if (list.length) c.callerKeys = list
        else delete c.callerKeys
        change()
      })
      advFields.append(klab, kinp)
      det.appendChild(advFields)
      box.appendChild(det)
    }
    return box
  }

  var bar = el("div", "bar")
  function renderBar() {
    bar.textContent = ""
    var d = dirty()
    var cls = "status" + (note[1] ? " error" : note[0] ? " ok" : "")
    var s = el("span", cls, note[0] || (d ? t("Unsaved changes") : ""))
    var b = el("button", "primary", t("Save"))
    b.type = "button"
    b.disabled = !d || busy
    b.addEventListener("click", function () { save(draft, true) })
    bar.append(s, b)
  }

  function save(next, full) {
    busy = true; renderBar()
    return window.magpie.options.set(next).then(function (got) {
      saved = fill(got)
      if (full) draft = fill(got)
      note = [t("Saved"), false]
    }).catch(function () {
      note = [t("Could not save"), true]
    }).then(function () { busy = false; if (full) render(); else renderBar() })
  }

  function render() {
    root.textContent = ""
    var head = el("header")
    head.appendChild(el("h1", "", t("Notify")))
    head.appendChild(toggle(draft.enabled !== false, t("Notifications on"), function (v) {
      // the switch saves at once, and only itself
      draft.enabled = v
      save(Object.assign({}, saved, { enabled: v }), false)
    }))
    root.appendChild(head)

    var ch = el("section")
    var h = el("div", "head")
    h.appendChild(el("h2", "", t("Channels")))
    h.appendChild(menu(t("Add channel"), Object.keys(KINDS).map(function (k) { return [k, t(KINDS[k].name)] }), "", function (kind) {
      draft.channels.push({ type: kind }); change(); render()
    }))
    ch.appendChild(h)
    if (!draft.channels.length) ch.appendChild(el("div", "box empty", t("No channel yet. Nothing is sent.")))
    draft.channels.forEach(function (c, i) { ch.appendChild(channel(c, i)) })
    root.appendChild(ch)

    var w = el("section")
    w.appendChild(el("div", "head")).appendChild(el("h2", "", t("When to send")))
    var box = el("div", "box")
    box.appendChild(numberRow("Only turns longer than (minutes)", "minMinutes"))
    box.appendChild(numberRow("One push per conversation every (seconds)", "cooldownSeconds"))
    box.appendChild(switchRow("Turns that end in an error", "errors"))
    box.appendChild(switchRow("Account needs signing in again", "accounts"))
    box.appendChild(switchRow("Include the start of the reply", "includeText"))
    box.appendChild(numberRow("Max reply text length (chars)", "maxTextLength", 4000))
    box.appendChild(switchRow("Also gateway-key and remote requests", "allOrigins"))
    var ck = el("div", "row")
    var cl = el("label", "", t("Only these gateway keys (names or IDs, comma separated)"))
    var ci = el("input"); ci.type = "text"; ci.placeholder = t("e.g. my-mac, my-pc"); ci.style.maxWidth = "220px"; ci.spellcheck = false
    ci.value = draft.callerKeys.join(", ")
    ci.addEventListener("input", function () { draft.callerKeys = ci.value.split(",").map(function (s) { return s.trim() }).filter(Boolean); change() })
    ck.append(cl, ci)
    box.appendChild(ck)
    var ag = el("div", "row")
    var al = el("label", "", t("Only these agents (ids, comma separated)"))
    var ai = el("input"); ai.type = "text"; ai.placeholder = "claude, codex"; ai.style.maxWidth = "200px"; ai.spellcheck = false
    ai.value = draft.agents.join(", ")
    ai.addEventListener("input", function () { draft.agents = ai.value.split(",").map(function (s) { return s.trim() }).filter(Boolean); change() })
    ag.append(al, ai)
    box.appendChild(ag)
    var lr = el("div", "row")
    lr.appendChild(el("span", "name", t("Language of the push")))
    lr.appendChild(menu(LANGS.filter(function (l) { return l[0] === draft.lang })[0] ? LANGS.filter(function (l) { return l[0] === draft.lang })[0][1] : draft.lang, LANGS, draft.lang, function (v) { draft.lang = v; change(); render() }))
    box.appendChild(lr)
    w.appendChild(box)
    root.appendChild(w)

    root.appendChild(bar)
    renderBar()
  }

  window.NotifyI18n.onChange(function () { if (draft) render() })
  window.magpie.ready.then(function () { return window.magpie.options.get() }).then(function (o) {
    // Magpie's static plugin page runs with connect-src 'none'. When Magpie
    // provides page.service (or we are on local desktop), hand off the iframe
    // to our loopback service so in-browser QQ QR login and test pushes work.
    if (!window.__notifyServiceHost) {
      var port = Number((o && o.servicePort) || 18427)
      var host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "")
      var isLocal = host === "" || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host)
      var target = (window.magpie && window.magpie.service) || (isLocal && port > 0 ? "http://127.0.0.1:" + port + "/" : "")
      if (target) {
        location.replace(target)
        return
      }
    }
    saved = fill(o); draft = fill(o); render()
  }).catch(function () {
    root.textContent = t("Could not read the settings")
  })
})()
