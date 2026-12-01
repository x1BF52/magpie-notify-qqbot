// Magpie plugin server entry ("main" in package.json): runs the local helper
// service (127.0.0.1:servicePort) that powers in-browser QQ Official Bot QR
// binding and live test pushes via Magpie's page.service proxy.
import { startService, DEFAULT_SERVICE_PORT } from "./service.mjs"
import { setHostDataDir } from "./caller-keys.mjs"

const RETRY_EVERY = 3_000
const RETRY_FOR = 11 * 60_000

let running = null
let currentPort = 0

export default {
  id: "gateway-notify",
  async server(input, opts) {
    if (input?.directory) setHostDataDir(input.directory)
    const raw = Number(opts?.servicePort ?? DEFAULT_SERVICE_PORT)
    const port = Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : DEFAULT_SERVICE_PORT
    if (running && currentPort === port) {
      await running.catch(() => {})
      return {}
    }

    const previous = running
    currentPort = port
    let waiting
    const waited = new Promise((r) => { waiting = r })

    const job = (async () => {
      const old = await previous?.catch(() => null)
      await old?.close?.()
      const until = Date.now() + RETRY_FOR
      for (;;) {
        try {
          return await startService(port)
        } catch (e) {
          // During plugin update Magpie keeps the old host alive briefly while
          // in-flight calls drain; wait for the port instead of failing load.
          if (e?.code !== "EADDRINUSE" || currentPort !== port || Date.now() >= until) throw e
          if (waiting) { waiting(); waiting = null }
          await new Promise((r) => { const t = setTimeout(r, RETRY_EVERY); t.unref?.() })
        }
      }
    })()

    running = job
    job.catch(() => { if (running === job) { running = null; currentPort = 0 } })
    await Promise.race([job, waited])
    return {}
  },
}
