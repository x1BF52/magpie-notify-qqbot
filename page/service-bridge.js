// Lightweight Magpie postMessage bridge used when Notify runs from its
// own magpie.page.service origin (after redirecting out of the static page's
// connect-src 'none' sandbox). Talks directly to Magpie's parent window.
(function () {
  "use strict"
  window.__notifyServiceHost = true
  if (window.magpie) return

  var waiting = new Map()
  var next = 0
  var themed = []

  function call(method, params) {
    if (parent === window) {
      return Promise.reject(new Error("not running inside Magpie iframe"))
    }
    var id = ++next
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        if (!waiting.has(id)) return
        waiting.delete(id)
        reject(new Error("magpie bridge timeout: " + method))
      }, 15000)
      waiting.set(id, {
        resolve: function (v) { clearTimeout(timer); resolve(v) },
        reject: function (e) { clearTimeout(timer); reject(e) },
      })
      parent.postMessage({ magpie: 1, id: id, method: method, params: params }, "*")
    })
  }

  function paint(theme) {
    if (!theme || typeof theme !== "object") return
    var root = document.documentElement
    root.dataset.theme = theme.dark ? "dark" : "light"
    root.style.colorScheme = theme.dark ? "dark" : "light only"
    root.lang = theme.lang || "en"
    var tokens = theme.tokens || {}
    Object.keys(tokens).forEach(function (k) {
      root.style.setProperty("--magpie-" + k, tokens[k])
    })
  }

  window.addEventListener("message", function (e) {
    if (e.source !== parent) return
    var m = e.data
    if (!m || m.magpie !== 1) return
    if (m.event === "theme") {
      api.theme = m.data
      paint(m.data)
      themed.forEach(function (fn) { try { fn(m.data) } catch (_) {} })
      return
    }
    var w = waiting.get(m.id)
    if (!w) return
    waiting.delete(m.id)
    if (m.error) w.reject(new Error(m.error))
    else w.resolve(m.result)
  })

  var serviceBase = String(location.href || "").split(/[?#]/)[0].replace(/\/index\.html$/, "/").replace(/\/?$/, "/")

  var api = {
    theme: null,
    context: {},
    service: serviceBase,
    onTheme: function (fn) { themed.push(fn) },
    options: {
      get: function () { return call("options.get") },
      set: function (options) { return call("options.set", { options: options }) },
    },
  }

  api.ready = call("hello").then(function (res) {
    var theme = Object.assign({}, res)
    delete theme.context; delete theme.service; delete theme.visible
    api.theme = theme
    api.context = (res && res.context) || {}
    paint(theme)
    return theme
  })

  window.magpie = api
})()
