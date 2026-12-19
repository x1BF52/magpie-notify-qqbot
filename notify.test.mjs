// Runs the hooks the way magpie's gateway calls them — onRequest as a
// request comes in, onResponse with the finished reply — against channels
// faked with fetch: no network, no account.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { createCipheriv, createHmac, randomBytes } from "node:crypto"
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onRequest, onResponse, onSignIn, signInMessage, reset, settled, options, duration, message } from "./notify.hooks.mjs"
import { opensTurn, ending, hasTools, firstWords, compacting, continued, notificationOnly, background, subagent, progressSummary } from "./turn.mjs"
import { send, usable, kinds, resetChannels } from "./channels.mjs"
import { lookupFromDisk, matchesKeyList } from "./caller-keys.mjs"
import { BindStatus, decryptSecret, qrConnect } from "./qqbot-qr.mjs"
import { qrMatrix } from "./qr-matrix.mjs"
import { handleRequest, resetServiceTasks, setResolveHostForTest } from "./service.mjs"

const realFetch = globalThis.fetch
let calls = []
let answer = () => Response.json({ ok: true })
let clock = 1_000_000
let timers = [] // failure pushes held back: { at, fn }
const fakeTimers = {
  later: (fn, ms) => { const t = { at: clock + ms, fn }; timers.push(t); return t },
  cancel: (t) => { timers = timers.filter((x) => x !== t) },
}
// move the clock on, firing the held pushes that come due
async function wait(ms) {
  clock += ms
  for (const t of timers.filter((x) => x.at <= clock)) { timers = timers.filter((x) => x !== t); t.fn() }
  await settled()
}

beforeEach(() => {
  calls = []
  answer = () => Response.json({ ok: true })
  clock = 1_000_000
  timers = []
  reset(() => clock, fakeTimers)
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body })
    return answer(String(url), init)
  }
})
afterEach(() => { globalThis.fetch = realFetch })

const ntfy = { type: "ntfy", topic: "t-123" }
const ctx = (protocol, extra = {}) => ({
  protocol, agent: "claude", session: "sess-1", cwd: "/home/ted/code/magpie-plugins", origin: "local",
  model: "claude-opus", state: {}, ...extra,
  options: { channels: [ntfy], ...(extra.options ?? {}) },
})
const minutes = (n) => { clock += n * 60_000 }

// one request/reply pair, each with a context of its own as the gateway gives
async function exchange(protocol, body, reply, extra = {}) {
  const c = ctx(protocol, extra)
  onRequest(body, c)
  onResponse(reply, c)
  await settled()
  return c
}

// ---- Anthropic Messages (Claude Code) ----
const tools = [{ name: "Bash", input_schema: { type: "object" } }]
const aUser = { model: "m", tools, messages: [{ role: "user", content: "fix the test" }] }
const aToolUse = { type: "message", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] }
const aResult = { model: "m", tools, messages: [...aUser.messages, { role: "assistant", content: aToolUse.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }] }
const aFinal = { type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "All tests pass now." }] }

test("a long Claude Code turn is pushed once, when the model stops asking for tools", async () => {
  await exchange("anthropic", aUser, aToolUse)
  minutes(4)
  await exchange("anthropic", aResult, aToolUse)
  expect(calls).toHaveLength(0)
  minutes(2)
  await exchange("anthropic", aResult, aFinal)
  expect(calls).toHaveLength(1)
  expect(calls[0].url).toBe("https://ntfy.sh")
  const sent = JSON.parse(calls[0].body)
  expect(sent.topic).toBe("t-123")
  expect(sent.title).toBe("✅ Claude Code done · magpie-plugins")
  expect(sent.message).toContain("took 6 min")
  expect(sent.message).toContain("Model: claude-opus")
  expect(sent.message).not.toContain("All tests pass") // text is opt-in
})

test("a short turn sends nothing", async () => {
  await exchange("anthropic", aUser, aToolUse)
  minutes(1)
  await exchange("anthropic", aResult, aFinal)
  expect(calls).toHaveLength(0)
})

test("a new user message restarts the turn's clock", async () => {
  await exchange("anthropic", aUser, aToolUse)
  minutes(10)
  await exchange("anthropic", aUser, aToolUse) // the user interrupted and asked again
  minutes(1)
  await exchange("anthropic", aResult, aFinal)
  expect(calls).toHaveLength(0)
})

test("side calls without tools neither open nor close a turn", async () => {
  await exchange("anthropic", aUser, aToolUse)
  minutes(5)
  const title = { model: "haiku", messages: [{ role: "user", content: "title this" }] }
  const c = await exchange("anthropic", title, aFinal)
  expect(c.state.notify).toBeUndefined()
  await exchange("anthropic", aResult, aFinal)
  expect(calls).toHaveLength(1)
})

test("a failed request ends the turn with a failure push after the hold, unless errors is off", async () => {
  await exchange("anthropic", aUser, aToolUse)
  minutes(5)
  await exchange("anthropic", aResult, null, { success: false })
  expect(calls).toHaveLength(0) // held back
  await wait(59_000)
  expect(calls).toHaveLength(0)
  await wait(1_000)
  expect(calls).toHaveLength(1)
  const sent = JSON.parse(calls[0].body)
  expect(sent.title).toStartWith("❌ Claude Code failed")
  expect(sent.message).toContain("took 5 min") // timed to the failure, not the hold
  calls = []
  await exchange("anthropic", aUser, aToolUse, { options: { errors: false } })
  minutes(5)
  await exchange("anthropic", aResult, null, { success: false, options: { errors: false } })
  expect(calls).toHaveLength(0)
})

test("a failure the agent retries sends no ❌, and the turn's clock keeps running", async () => {
  await exchange("anthropic", aUser, aToolUse)
  minutes(4)
  await exchange("anthropic", aResult, null, { success: false }) // 529
  await wait(10_000)
  await exchange("anthropic", aResult, aFinal) // the agent's retry
  await wait(120_000)
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0].body).title).toStartWith("✅")
})

test("Esc (a failure) then a new message continues the same turn", async () => {
  await exchange("anthropic", aUser, aToolUse)
  minutes(5)
  await exchange("anthropic", aResult, null, { success: false })
  await wait(20_000)
  await exchange("anthropic", aUser, aToolUse)
  await wait(120_000)
  expect(calls).toHaveLength(0)
})

// ---- Claude Code subagents share their parent's session ----
const subUser = { model: "m", tools, messages: [{ role: "user", content: "Search the repo for TODOs and list them" }] }
const subToolUse = { ...aToolUse, content: [{ type: "tool_use", id: "s1", name: "Grep", input: {} }] }
const subResult = { model: "m", tools, messages: [...subUser.messages, { role: "assistant", content: subToolUse.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "s1", content: "x" }] }] }
const subFinal = { ...aFinal, content: [{ type: "text", text: "Found 3 TODOs." }] }
const taskUse = { ...aToolUse, content: [{ type: "tool_use", id: "t1", name: "Task", input: {} }] }

test("a subagent's end sends no push and leaves the main turn's clock alone", async () => {
  await exchange("anthropic", aUser, taskUse) // the main agent starts a subagent
  minutes(2)
  await exchange("anthropic", subUser, subToolUse) // the subagent, same session
  minutes(4)
  await exchange("anthropic", subResult, subFinal) // it ends after 4 min: no push
  expect(calls).toHaveLength(0)
  minutes(1)
  await exchange("anthropic", aResult, aFinal) // the main turn ends, 7 min in
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0].body).message).toContain("took 7 min")
})

test("parallel subagents are all nested; a later conversation in the session is not", async () => {
  await exchange("anthropic", aUser, taskUse)
  await exchange("anthropic", subUser, subToolUse)
  await exchange("anthropic", { ...subUser, messages: [{ role: "user", content: "Read the docs folder" }] }, subFinal)
  minutes(5)
  await exchange("anthropic", subResult, subFinal)
  expect(calls).toHaveLength(0)
  await exchange("anthropic", aResult, aFinal)
  expect(calls).toHaveLength(1)
  // the main turn is over; a new conversation (/clear) in the same session pushes as usual
  calls = []
  minutes(1)
  await exchange("anthropic", subUser, subToolUse)
  minutes(4)
  await exchange("anthropic", subResult, subFinal)
  expect(calls).toHaveLength(1)
})

test("a subagent whose first request beats the parent reply's onResponse is still nested", async () => {
  // Claude Code runs Task tool_use blocks while the reply still streams, and
  // magpie calls onResponse only after the last byte: the subagent's request
  // reaches onRequest first
  const main = ctx("anthropic")
  onRequest(aUser, main)
  minutes(1)
  await exchange("anthropic", subUser, subToolUse) // while the parent is mid-request
  onResponse(taskUse, main) // the parent's two-Task reply finishes
  await exchange("anthropic", { ...subUser, messages: [{ role: "user", content: "Read the docs folder" }] }, subToolUse)
  minutes(4)
  await exchange("anthropic", subResult, subFinal)
  expect(calls).toHaveLength(0)
  await exchange("anthropic", aResult, aFinal)
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0].body).message).toContain("took 5 min")
})

test("a conversation left waiting stops making new ones nested", async () => {
  // no session: agent and folder are the base, and nesting is never inferred
  const noSession = { session: undefined, agent: "crush" }
  await exchange("chat", { tools: [{}], messages: [{ role: "user", content: "a" }] }, { choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{}] } }] }, noSession)
  minutes(5) // quit during the tool run; a new conversation in the same folder
  const b = { tools: [{}], messages: [{ role: "user", content: "b" }] }
  await exchange("chat", b, { choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{}] } }] }, noSession)
  minutes(5)
  await exchange("chat", { ...b, messages: [...b.messages, { role: "tool", content: "x" }] }, { choices: [{ finish_reason: "stop", message: { content: "ok" } }] }, noSession)
  expect(calls).toHaveLength(1)
  // a real session: a parent unseen for 15 minutes no longer counts
  calls = []
  await exchange("anthropic", aUser, taskUse, { session: "s9" })
  minutes(16)
  await exchange("anthropic", subUser, subToolUse, { session: "s9" })
  minutes(4)
  await exchange("anthropic", subResult, subFinal, { session: "s9" })
  expect(calls).toHaveLength(1)
})

// ---- compaction and background agents, from captured Claude Code bodies ----
// fixtures/claude-2.1.316 holds request bodies recorded from the real
// `claude` 2.1.316 (`claude -p` with a sandbox HOME / CLAUDE_CONFIG_DIR and
// ANTHROPIC_BASE_URL at a recording endpoint), with each long
// <system-reminder>, the system prompt and the tool schemas cut short; the
// order and shape of the content blocks are as sent. `reply` is what the
// endpoint answered.
const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/claude-2.1.316/${name}.json`, import.meta.url), "utf8"))
const send1 = async (name, extra = {}) => { const f = fx(name); return exchange("anthropic", f.body, f.reply, { session: f.session, ...extra }) }

test("captured auto-compaction during a tool loop neither ends nor restarts the turn", async () => {
  expect(compacting(fx("autocompact-1-start").body, "anthropic")).toBe(false)
  expect(compacting(fx("autocompact-2-compact").body, "anthropic")).toBe(true) // the prompt follows "CRITICAL: …", after the tool_result
  expect(continued(fx("autocompact-3-continued").body, "anthropic")).toBe(true) // after the <system-reminder> blocks
  await send1("autocompact-1-start")
  minutes(16)
  await send1("autocompact-2-compact") // plain text and end_turn
  expect(calls).toHaveLength(0)
  await send1("autocompact-3-continued") // new first words
  minutes(4)
  await send1("autocompact-4-tool")
  await send1("autocompact-5-done")
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0].body).message).toContain("took 20 min")
})

test("captured /compact after a turn, then a new message: one push per turn, each timed from its own message", async () => {
  await send1("compact-1-start")
  minutes(5)
  await send1("compact-2-done")
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0].body).message).toContain("took 5 min")
  minutes(1)
  expect(compacting(fx("compact-3-compact").body, "anthropic")).toBe(true)
  await send1("compact-3-compact")
  expect(calls).toHaveLength(1)
  const f = fx("compact-4-continued") // the summary as a string, then "/compact" caveats and the user's text
  expect(continued(f.body, "anthropic")).toBe(true)
  const c = ctx("anthropic", { session: f.session })
  onRequest(f.body, c)
  minutes(4)
  onResponse(f.reply, c)
  await settled()
  expect(calls).toHaveLength(2)
  expect(JSON.parse(calls[1].body).message).toContain("took 4 min")
})

test("every compaction wording in the binary is found anywhere in the last user message", () => {
  const f = fx("autocompact-2-compact").body
  const part = f.messages.at(-1).content.findIndex((p) => p.type === "text" && p.text.startsWith("CRITICAL"))
  for (const w of [
    "Your task is to create a detailed summary of the conversation so far, paying close attention",
    "Your task is to create a detailed summary of the RECENT portion of the conversation — the messages that follow",
    "Your task is to create a detailed summary of this conversation.",
    "Summarize the transcript inside <summary></summary> tags. Include relevant information",
  ]) {
    const content = f.messages.at(-1).content.map((p, i) => i === part ? { ...p, text: `CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n${w}` } : p)
    expect(compacting({ ...f, messages: [...f.messages.slice(0, -1), { role: "user", content }] }, "anthropic")).toBe(true)
  }
  expect(compacting(fx("compact-2-done").body, "anthropic")).toBe(false)
})

test("a subagent that compacts and continues stays nested, and never takes over the main turn", async () => {
  const main = fx("agent-1-main"), sub = fx("agent-2-subagent")
  const session = main.session
  const subTool = { ...aToolUse }
  await send1("agent-1-main") // main asks for the Agent tool and waits
  await exchange("anthropic", sub.body, subTool, { session })
  minutes(10)
  const compact = fx("autocompact-2-compact").body.messages.at(-1).content.find((p) => p.type === "text" && p.text.startsWith("CRITICAL"))
  const subCompact = { ...sub.body, messages: [...sub.body.messages, { role: "assistant", content: subTool.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }, compact] }] }
  await exchange("anthropic", subCompact, fx("autocompact-2-compact").reply, { session })
  const cont = fx("autocompact-3-continued").body
  await exchange("anthropic", cont, aToolUse, { session })
  minutes(1)
  await exchange("anthropic", { ...cont, messages: [...cont.messages, { role: "assistant", content: aToolUse.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }] }, aFinal, { session })
  expect(calls).toHaveLength(0) // the subagent's end
  // with no compaction seen, a continued conversation in a busy session is a new, nested one
  await exchange("anthropic", { ...cont, messages: [{ role: "user", content: [...cont.messages[0].content, { type: "text", text: "other" }] }] }, aFinal, { session })
  expect(calls).toHaveLength(0)
  minutes(2)
  const launched = { ...main.body, messages: [...main.body.messages, { role: "assistant", content: main.reply.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agent", content: "done" }] }] }
  await exchange("anthropic", launched, aFinal, { session })
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0].body).message).toContain("took 13 min")
})

test("captured background Agent: the turn ends when the agent has reported back, not when the main conversation pauses", async () => {
  expect(notificationOnly(fx("agent-4-notified").body, "anthropic")).toBe(true)
  expect(opensTurn(fx("agent-4-notified").body, "anthropic")).toBe(false)
  expect(background(fx("agent-3-launched").body, "anthropic")).toEqual({ launched: ["toolu_agent"], stopped: [], interim: [], agents: { toolu_agent: "ae13a2280b760859f" } })
  expect(background(fx("agent-4-notified").body, "anthropic")).toEqual({ launched: [], stopped: ["toolu_agent"], interim: [], agents: {} })
  await send1("agent-1-main")
  minutes(1)
  await send1("agent-3-launched") // "Agent launched, waiting." and end_turn
  expect(calls).toHaveLength(0)
  const sub = fx("agent-2-subagent"), c = ctx("anthropic", { session: sub.session })
  onRequest(sub.body, c) // the agent's first request comes after its parent paused
  minutes(6)
  onResponse(sub.reply, c)
  await settled()
  expect(calls).toHaveLength(0) // the agent's end
  await send1("agent-4-notified")
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0].body).message).toContain("took 7 min")
})

test("captured notification that carries another reminder (the agent ran Bash) still ends the turn once, timed from the user's message", async () => {
  const n = fx("agent-bash-5-notified").body
  expect(n.messages.at(-1).content).toHaveLength(2) // <tools-used-before-summary>, then the notification
  expect(notificationOnly(n, "anthropic")).toBe(true)
  expect(opensTurn(n, "anthropic")).toBe(false)
  // a reminder alone, or a reminder beside words the user typed, is not a notification
  const typed = { ...n, messages: [...n.messages.slice(0, -1), { role: "user", content: [n.messages.at(-1).content[0], { type: "text", text: "and also fix the docs" }] }] }
  expect(notificationOnly(typed, "anthropic")).toBe(false)
  await send1("agent-bash-1-main")
  minutes(1)
  await send1("agent-bash-3-launched") // the main conversation stops for now
  const sub = fx("agent-bash-2-subagent"), c = ctx("anthropic", { session: sub.session })
  onRequest(sub.body, c)
  minutes(5)
  onResponse(sub.reply, c)
  minutes(5)
  await send1("agent-bash-4-subagent-done")
  expect(calls).toHaveLength(0)
  await send1("agent-bash-5-notified")
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0].body).message).toContain("took 11 min")
})

test("a retried request carries the same launch twice; the agent is still counted once", async () => {
  await send1("agent-1-main")
  minutes(1)
  const l = fx("agent-3-launched")
  await exchange("anthropic", l.body, null, { session: l.session, success: false }) // 529: Claude Code sends the same body again
  await send1("agent-3-launched")
  minutes(10)
  await wait(0)
  expect(calls).toHaveLength(0)
  await send1("agent-4-notified")
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0].body).message).toContain("took 11 min")
})

// a recorded run, request by request in the order Claude Code sent them, with
// `gap` minutes before each; returns how many pushes there were after each
const recorded = (prefix) => readdirSync(new URL("./fixtures/claude-2.1.316/", import.meta.url)).filter((f) => f.startsWith(prefix + "-")).sort().map((f) => f.slice(0, -5))
async function replay(names, gap) {
  const after = []
  for (const name of names) { minutes(gap); await send1(name); after.push(calls.length) }
  return after
}

test("captured: an agent's notification that arrives while the main conversation is still working rides in a tool_result, and still counts", async () => {
  const names = recorded("agent-busy") // main: Agent (background), then three Bash calls; the notification comes with the first Bash result
  expect(background(fx("agent-busy-05").body, "anthropic")).toEqual({ launched: [], stopped: ["toolu_ag1"], interim: [], agents: {} })
  expect(await replay(names, 2)).toEqual([0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 12 min")
})

test("captured: two background agents in one reply; the turn ends when both have reported, even if the first notifies twice", async () => {
  const names = recorded("agent-two") // 06 is the first agent's notification, 08 the second's
  expect(background(fx("agent-two-04").body, "anthropic").launched).toEqual(["toolu_a", "toolu_b"])
  const twice = [...names.slice(0, 6), "agent-two-06", ...names.slice(6)]
  expect(await replay(twice, 2)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 16 min")
})

test("captured: a Workflow runs in the background like an Agent and holds the turn", async () => {
  expect(background(fx("workflow-03").body, "anthropic").launched).toEqual(["toolu_wf"])
  expect(await replay(recorded("workflow"), 3)).toEqual([0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 12 min")
})

test("captured: a foreground Agent is an ordinary subagent; a background Bash command doesn't hold the turn", async () => {
  expect(await replay(recorded("agent-foreground"), 3)).toEqual([0, 0, 0, 1])
  reset(() => clock, fakeTimers); calls = []
  // the main conversation stops while the command runs: that is the end of
  // the turn (a dev server never stops); the notification after it is no
  // new turn of the user's, and too short to push on its own
  expect(background(fx("bash-background-02").body, "anthropic").launched).toEqual([])
  expect(await replay(recorded("bash-background"), 3)).toEqual([0, 1, 1])
})

test("captured (interactive): you type while a background agent runs; the push still waits for the agent, timed from your new message", async () => {
  expect(opensTurn(fx("agent-queued-06").body, "anthropic")).toBe(true) // "hello there", typed while the agent works
  expect(await replay(recorded("agent-queued"), 2)).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 4 min")
})

test("an Agent result that only quotes the launch text (a file read, say) launches nothing", () => {
  const l = fx("agent-3-launched").body
  const read = { ...l, messages: [...l.messages.slice(0, -2), { role: "assistant", content: [{ type: "tool_use", id: "toolu_read", name: "Read", input: {} }] }, { role: "user", content: [{ ...l.messages.at(-1).content[0], tool_use_id: "toolu_read" }] }] }
  expect(background(read, "anthropic").launched).toEqual([])
})

test("captured: an agent that stops with background work of its own notifies twice; the first note is interim and the turn waits for the second, which names only the agent", async () => {
  // 02/04/06 are the agent: it starts a background Bash command and stops; 05
  // says it may be interim; the command ends, the agent goes on by itself (06)
  // and notifies again (07) with its <task-id> and no <tool-use-id>
  expect(background(fx("agent-interim-03").body, "anthropic")).toEqual({ launched: ["toolu_ag_int"], stopped: [], interim: [], agents: { toolu_ag_int: "a15d8133fab6acdfa" } })
  expect(fx("agent-interim-05").body.messages.at(-1).content.at(-1).text).toContain("<status>completed</status>")
  expect(background(fx("agent-interim-05").body, "anthropic")).toMatchObject({ stopped: [], interim: ["toolu_ag_int"] })
  expect(fx("agent-interim-07").body.messages.at(-1).content.at(-1).text).not.toContain("<tool-use-id>")
  expect(background(fx("agent-interim-07").body, "anthropic").stopped).toEqual(["a15d8133fab6acdfa"])
  expect(await replay(recorded("agent-interim"), 2)).toEqual([0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 12 min")
})

test("captured: SendMessage to an agent that has finished resumes it and holds the turn until it notifies again, under the SendMessage call's id", async () => {
  // 04 is the agent's first notification, 05 the SendMessage call, 06 the
  // agent going on with the message, 07 the "resumedAgentId" result after which
  // the main conversation stops and says it's waiting, 08 the notification
  expect(background(fx("sendmessage-07").body, "anthropic")).toEqual({ launched: ["toolu_send"], stopped: [], interim: [], agents: { toolu_send: "a30dced5371a10fb5" } })
  expect(background(fx("sendmessage-08").body, "anthropic").stopped).toEqual(["toolu_send"])
  expect(await replay(recorded("sendmessage"), 2)).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 14 min")
})

test("captured: a message sent while the agent works (queued) launches nothing; one that arrives too late makes its notification interim, and the turn waits for the next", async () => {
  // 05: "Message queued for delivery", no resumedAgentId; 07: the agent's
  // notification says it is being resumed with the message; 08 is the next
  expect(background(fx("late-message-05").body, "anthropic")).toEqual({ launched: [], stopped: [], interim: [], agents: {} })
  expect(background(fx("late-message-07").body, "anthropic")).toMatchObject({ stopped: [], interim: ["toolu_ag_race"] })
  expect(background(fx("late-message-08").body, "anthropic").stopped).toEqual(["a3e9a0241c2ccf282"])
  expect(await replay(recorded("late-message"), 2)).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 14 min")
})

test("a final notification whose <result> quotes the interim sentence still ends the agent", () => {
  const f = JSON.parse(JSON.stringify(fx("agent-interim-07")))
  const b = f.body.messages.at(-1).content.at(-1)
  b.text = b.text.replace("<result>Background command finished: bgdone.</result>",
    '<result>grep found: "This agent stopped with background work of its own still running" in cli.js</result>')
  expect(background(f.body, "anthropic").stopped).toEqual(["a15d8133fab6acdfa"])
})

test("a final notification whose <result> quotes the late-message sentence still ends the agent, and the turn pushes", async () => {
  const f = JSON.parse(JSON.stringify(fx("late-message-08")))
  const b = f.body.messages.at(-1).content.find((p) => p.text?.includes("<task-notification>"))
  b.text = b.text.replace("<result>Hello (follow-up done).</result>", "<result>The agent is being resumed with them and will notify again</result>")
  expect(background(f.body, "anthropic")).toMatchObject({ stopped: ["a3e9a0241c2ccf282"], interim: [] })
  const names = recorded("late-message")
  expect(await replay(names.slice(0, -1), 2)).toEqual([0, 0, 0, 0, 0, 0, 0])
  minutes(2)
  await exchange("anthropic", f.body, f.reply, { session: f.session })
  expect(calls).toHaveLength(1)
})

test("an interim agent that never resumes doesn't silence later turns", async () => {
  for (const n of ["agent-interim-01","agent-interim-02","agent-interim-03","agent-interim-04","agent-interim-05"]) { minutes(2); await send1(n) }
  const f = fx("agent-interim-05")
  const next = { ...f.body, messages: [...f.body.messages, { role: "assistant", content: [{ type: "text", text: "ok" }] }, { role: "user", content: "now fix the other bug" }] }
  await exchange("anthropic", next, aToolUse, { session: f.session })
  minutes(10)
  const next2 = { ...next, messages: [...next.messages, { role: "assistant", content: aToolUse.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }] }
  await exchange("anthropic", next2, aFinal, { session: f.session })
  expect(calls).toHaveLength(1)
})

test("an interim agent is still held until your next message, and its late final notification after that is harmless", async () => {
  // the turn that launched it doesn't push while it is out (as before)
  expect(await replay(recorded("agent-interim").slice(0, 5), 2)).toEqual([0, 0, 0, 0, 0])
  minutes(60)
  expect(calls).toHaveLength(0)
  // your next message drops it, and that turn pushes
  const f = fx("agent-interim-05")
  const next = { ...f.body, messages: [...f.body.messages, { role: "assistant", content: [{ type: "text", text: "ok" }] }, { role: "user", content: "now fix the other bug" }] }
  await exchange("anthropic", next, aToolUse, { session: f.session })
  minutes(5)
  const next2 = { ...next, messages: [...next.messages, { role: "assistant", content: aToolUse.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }] }
  await exchange("anthropic", next2, aFinal, { session: f.session })
  expect(calls).toHaveLength(1)
  // the agent's final notification arrives later: one short notification-only
  // turn, no second push
  minutes(1)
  const late = fx("agent-interim-07")
  const fin = { ...next2, messages: [...next2.messages, { role: "assistant", content: aFinal.content }, late.body.messages.at(-1)] }
  await exchange("anthropic", fin, late.reply, { session: f.session })
  expect(calls).toHaveLength(1)
})

test("an older run's notification riding in with the SendMessage resume doesn't end the resumed run (built by hand)", async () => {
  // sendmessage-04's notification (the first run: toolu_ag_send, same
  // <task-id>) arrives in the same message as 07's resumedAgentId result
  const names = recorded("sendmessage")
  const old = fx("sendmessage-04").body.messages.at(-1).content.find((p) => p.text?.includes("<task-notification>"))
  const f = JSON.parse(JSON.stringify(fx("sendmessage-07")))
  f.body.messages.at(-1).content.push(old)
  expect(background(f.body, "anthropic")).toMatchObject({ launched: ["toolu_send"], stopped: ["toolu_ag_send"] })
  expect(await replay(names.filter((n) => n !== "sendmessage-04" && n !== "sendmessage-07" && n !== "sendmessage-08"), 2)).toEqual([0, 0, 0, 0, 0])
  minutes(2); await exchange("anthropic", f.body, f.reply, { session: f.session })
  expect(calls).toHaveLength(0) // "Message sent, waiting for its reply.": still held
  minutes(2); await send1("sendmessage-08")
  expect(calls).toHaveLength(1)
})

test("SendMessage that resumes an agent whose last note was interim replaces its old call: the resumed run's notification ends the turn (built by hand)", async () => {
  const names = recorded("sendmessage")
  const f4 = JSON.parse(JSON.stringify(fx("sendmessage-04")))
  const b = f4.body.messages.at(-1).content.find((p) => p.text?.includes("<task-notification>"))
  b.text = b.text.replace(/<note>[\s\S]*?<\/note>/, "<note>This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.</note>")
  expect(background(f4.body, "anthropic")).toMatchObject({ stopped: [], interim: ["toolu_ag_send"] })
  const after = []
  for (const n of names) {
    minutes(2)
    const f = n === "sendmessage-04" ? f4 : fx(n)
    await exchange("anthropic", f.body, f.reply, { session: f.session })
    after.push(calls.length)
  }
  expect(after).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
})

test("a SendMessage that failed, or that waited and brought the agent's report back in its result, launches nothing", () => {
  const f = fx("sendmessage-07").body, r = f.messages.at(-1).content[0]
  const withResult = (content, extra = {}) => ({ ...f, messages: [...f.messages.slice(0, -1), { role: "user", content: [{ ...r, content, ...extra }] }] })
  expect(background(withResult([{ type: "text", text: '{"success":false,"message":"Agent not found"}' }]), "anthropic").launched).toEqual([])
  expect(background(withResult([{ type: "text", text: '{"success":true,"message":"done: the report"}' }]), "anthropic").launched).toEqual([])
  expect(background(withResult(r.content, { is_error: true }), "anthropic").launched).toEqual([])
  // the same text from another tool (a file read) is no resume either
  const read = { ...f, messages: [...f.messages.slice(0, -2), { role: "assistant", content: [{ type: "tool_use", id: "toolu_send", name: "Read", input: {} }] }, f.messages.at(-1)] }
  expect(background(read, "anthropic").launched).toEqual([])
})

// the same, for runs recorded from the real codex 0.166.0 (codex exec, and
// the TUI for subagent-nowait) against a local recording endpoint
const cxDir = new URL("./fixtures/codex-0.166.0/", import.meta.url)
const cx = (name) => JSON.parse(readFileSync(new URL(`${name}.json`, cxDir), "utf8"))
async function cxReplay(prefix, gap) {
  const after = []
  for (const f of readdirSync(cxDir).filter((f) => f.startsWith(prefix + "-")).sort()) {
    const r = cx(f.slice(0, -5))
    minutes(gap)
    await exchange("responses", r.body, r.reply, { agent: "codex", session: r.session })
    after.push(calls.length)
  }
  return after
}

test("captured Codex auto-compaction, local (custom provider) and remote (OpenAI): one push, timed from the user's message", async () => {
  expect(compacting(cx("compact-local-03").body, "responses")).toBe(true)
  expect(opensTurn(cx("compact-local-04").body, "responses")).toBe(false) // the summary, as a user message
  expect(await cxReplay("compact-local", 3)).toEqual([0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 18 min")
  reset(() => clock, fakeTimers); calls = []
  expect(compacting(cx("compact-remote-03").body, "responses")).toBe(true) // ends with compaction_trigger, tools and all
  expect(await cxReplay("compact-remote", 3)).toEqual([0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 18 min")
})

test("captured Codex subagents: told apart by thread id, nested by client_metadata, and their notification is not the user's words", async () => {
  // every Codex conversation's first user message is the same <environment_context>
  expect(firstWords(cx("subagent-wait-03").body, "responses")).not.toBe(firstWords(cx("subagent-wait-01").body, "responses"))
  expect(firstWords(cx("subagent-wait-03").body, "responses")).toBe(`codex thread ${cx("subagent-wait-03").body.client_metadata.thread_id}`)
  expect(subagent(cx("subagent-wait-03").body, "responses")).toBe(true)
  expect(subagent(cx("subagent-wait-01").body, "responses")).toBe(false)
  const review = { ...cx("subagent-wait-03").body, client_metadata: { ...cx("subagent-wait-03").body.client_metadata, "x-openai-subagent": "review" } }
  expect(subagent(review, "responses")).toBe(false) // /review is yours to wait for
  expect(opensTurn(cx("subagent-wait-05").body, "responses")).toBe(false) // <subagent_notification>
  expect(await cxReplay("subagent-wait", 3)).toEqual([0, 0, 0, 0, 1]) // spawn, wait_agent, the subagent's two requests, the end
  expect(JSON.parse(calls[0].body).message).toContain("took 12 min")
  reset(() => clock, fakeTimers); calls = []
  // the parent stopped before its subagent's first request: still nested
  expect(await cxReplay("subagent-nowait", 5)).toEqual([0, 1, 1, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 5 min")
})

test("without client_metadata, a Codex conversation is still told apart by its first user message that isn't Codex's own block", () => {
  const strip = (b) => { const { client_metadata, ...rest } = b; return rest }
  expect(firstWords(strip(cx("subagent-wait-01").body), "responses")).toBe("CX_SPAWN please")
  expect(firstWords(strip(cx("subagent-wait-03").body), "responses")).toBe("SUBTASK_CX: run sleep 3 then echo hi")
})

test("Codex remote compaction neither ends nor restarts the turn", async () => {
  const rTools = [{ type: "function", name: "shell" }]
  const user = { type: "message", role: "user", content: [{ type: "input_text", text: "refactor the parser" }] }
  const call = { status: "completed", output: [{ type: "function_call", name: "shell" }] }
  const done = { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] }
  const x = { agent: "codex" }
  await exchange("responses", { tools: rTools, input: [user] }, call, x)
  minutes(10)
  await exchange("responses", { tools: rTools, input: [user, { type: "function_call_output", output: "x" }, { type: "compaction_trigger" }] }, { status: "completed", output: [{ type: "compaction", encrypted_content: "…" }] }, x)
  expect(calls).toHaveLength(0)
  const after = [{ type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>…</environment_context>" }] }, { type: "compaction", encrypted_content: "…" }]
  await exchange("responses", { tools: rTools, input: after }, call, x)
  minutes(5)
  await exchange("responses", { tools: rTools, input: [...after, { type: "function_call_output", output: "y" }] }, done, x)
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0].body).message).toContain("took 15 min")
})

test("Codex local compaction sends no tools, and its summary carries the turn on", async () => {
  expect(hasTools({ input: [{ role: "user", content: "You are performing a CONTEXT CHECKPOINT COMPACTION." }] }, "responses")).toBe(false)
  expect(continued({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary…" }] }] }, "responses")).toBe(true)
  expect(compacting({ input: [{ type: "message", role: "user", content: "fix it" }] }, "responses")).toBe(false)
  expect(continued(aUser, "anthropic")).toBe(false)
})

test("a conversation is told apart by its first words' text, not cache markers", () => {
  const a = { messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }] }
  const b = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }, { role: "assistant", content: "x" }, { role: "user", content: [{ type: "tool_result", content: "r" }] }] }
  expect(firstWords(a, "anthropic")).toBe(firstWords(b, "anthropic"))
  expect(firstWords({ input: [{ type: "function_call_output" }] }, "responses")).toBe("")
  expect(firstWords({ input: [{ type: "message", role: "developer", content: "d" }, { role: "user", content: [{ type: "input_text", text: "go" }] }] }, "responses")).toBe("go")
  expect(firstWords({ contents: [{ role: "user", parts: [{ text: "g" }] }] }, "gemini")).toBe("g")
})

test("a Responses request with no user message stays in the conversation it continues", async () => {
  const rTools = [{ type: "function", name: "shell" }]
  const open = { tools: rTools, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }] }
  const cont = { tools: rTools, previous_response_id: "r1", input: [{ type: "function_call_output", call_id: "c", output: "x" }] }
  const call = { status: "completed", output: [{ type: "function_call", name: "shell" }] }
  const done = { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] }
  await exchange("responses", open, call, { agent: "codex" })
  minutes(4)
  await exchange("responses", cont, done, { agent: "codex" })
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0].body).title).toBe("✅ Codex done · magpie-plugins")
})

// ---- re-recorded against newer clients: claude 2.1.325 and codex 0.169.0 ----
// The same rigs (fake endpoints that log every request and answer by script),
// `claude -p` or its TUI in a pty, `codex exec` or its TUI; trimmed the same way.
const fxIn = (dir, name) => JSON.parse(readFileSync(new URL(`./fixtures/${dir}/${name}.json`, import.meta.url), "utf8"))
const recordedIn = (dir, prefix) => readdirSync(new URL(`./fixtures/${dir}/`, import.meta.url)).filter((f) => f.startsWith(prefix + "-")).sort().map((f) => f.slice(0, -5))
async function replayIn(dir, protocol, prefix, gap) {
  const after = []
  for (const name of recordedIn(dir, prefix)) {
    const f = fxIn(dir, name)
    minutes(gap)
    await exchange(protocol, f.body, f.reply, { session: f.session, ...(protocol === "responses" ? { agent: "codex" } : {}) })
    after.push(calls.length)
  }
  return after
}
const CC = "claude-2.1.325", CX = "codex-0.169.0"
const cc = (name) => fxIn(CC, name), cx9 = (name) => fxIn(CX, name)
// one request whose reply comes `took` minutes later
async function slow(dir, protocol, name, took) {
  const f = fxIn(dir, name), c = ctx(protocol, { session: f.session })
  onRequest(f.body, c)
  minutes(took)
  onResponse(f.reply, c)
  await settled()
}
const lastText = (body) => { const c = body.messages.at(-1).content; return typeof c === "string" ? c : c.map((p) => p.text ?? "").join("\n") }

test("captured 2.1.325: a background agent's progress-summary requests (2.1.318+) stay inside the agent and never end the turn", async () => {
  // 04 and 06 are the summary requests: the agent's own transcript forked,
  // tools and all, with the "Describe your most recent action" prompt as the
  // newest user text, answered with plain text and end_turn
  for (const n of ["agent-progress-04", "agent-progress-06"]) {
    expect(lastText(cc(n).body)).toContain("Describe your most recent action in 3-5 words")
    expect(ending(cc(n).reply, "anthropic").done).toBe(true)
  }
  expect(opensTurn(cc("agent-progress-04").body, "anthropic")).toBe(true) // the prompt alone
  expect(opensTurn(cc("agent-progress-06").body, "anthropic")).toBe(false) // the prompt beside the last tool_result
  // the first one folds the prompt into the agent's first user message, so it
  // reads as a conversation of its own; the later one is the agent's conversation
  expect(firstWords(cc("agent-progress-04").body, "anthropic")).not.toBe(firstWords(cc("agent-progress-02").body, "anthropic"))
  expect(firstWords(cc("agent-progress-06").body, "anthropic")).toBe(firstWords(cc("agent-progress-02").body, "anthropic"))
  expect(background(cc("agent-progress-03").body, "anthropic").launched).toEqual(["toolu_ag_bg"])
  expect(await replayIn(CC, "anthropic", "agent-progress", 2)).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 14 min")
})

// the captured requests, in an order a longer agent run sends them, with
// `gap` minutes before each; returns how many pushes there were after each
async function steps(list) {
  const after = []
  for (const [gap, f] of list) {
    minutes(gap)
    const x = typeof f === "string" ? cc(f) : f
    await exchange("anthropic", x.body, x.reply, { session: x.session })
    after.push(calls.length)
  }
  return after
}

test("a progress-summary request is a side call: it neither opens nor closes a turn, and leaves the agent's turn alone", async () => {
  expect(progressSummary(cc("agent-progress-04").body, "anthropic")).toBe(true) // folded into the first message
  expect(progressSummary(cc("agent-progress-06").body, "anthropic")).toBe(true) // beside the last tool_result
  for (const n of ["agent-progress-01", "agent-progress-02", "agent-progress-05", "agent-progress-08", "compact-twice-02", "autocompact-03"])
    expect(progressSummary(cc(n).body, "anthropic")).toBe(false)
  // the words quoted by the user are no summary request
  expect(progressSummary({ messages: [{ role: "user", content: "why does it say Describe your most recent action in 3-5 words?" }] }, "anthropic")).toBe(false)
  expect(progressSummary(cc("agent-progress-04").body, "responses")).toBe(false)
  const P = (i) => `agent-progress-0${i}`
  // a foreground Agent: the main conversation waits on the call, quiet, while
  // the agent works through three tool rounds with summaries between them
  // (05 and 06 sent again for the third round, as a longer run would). Before
  // the summaries were set aside, the one at 06 ended the agent's turn, the
  // agent's next request came after the parent had been quiet 15 min and was
  // taken for a conversation of its own, and the next summary pushed
  // "done · took 20 min" from the middle of the agent's work.
  const main = cc(P(1))
  const back = { session: main.session, body: { ...main.body, messages: [...main.body.messages, { role: "assistant", content: main.reply.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_ag_bg", content: "Slept twice, done." }] }] }, reply: { type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "The agent finished." }] } }
  expect(await steps([[0, P(1)], [0, P(2)], [0.5, P(4)], [0.5, P(5)], [0.5, P(6)], [16, P(5)], [20, P(6)], [20, P(7)], [0, back]])).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 58 min")
  // a background Agent that outlasts the two hours its parent is held quiet
  reset(() => clock, fakeTimers); calls = []
  expect(await steps([[0, P(1)], [0, P(2)], [0, P(3)], [0.5, P(4)], [0.5, P(5)], [0.5, P(6)], [125, P(5)], [20, P(6)], [20, P(7)], [0, P(8)]])).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 2 h 47 min")
})

test("captured 2.1.325: an agent that stops with background work of its own is interim until it notifies again", async () => {
  expect(background(cc("agent-interim-05").body, "anthropic").interim).toEqual(["toolu_ag_int"])
  expect(await replayIn(CC, "anthropic", "agent-interim", 2)).toEqual([0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 12 min")
})

test("captured 2.1.325: SendMessage to a finished agent resumes it and holds the turn; one to a running agent makes its notification interim", async () => {
  expect(background(cc("sendmessage-07").body, "anthropic")).toEqual({ launched: ["toolu_send"], stopped: [], interim: [], agents: { toolu_send: "a55ae11abbf84b673" } })
  expect(await replayIn(CC, "anthropic", "sendmessage", 2)).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 14 min")
  reset(() => clock, fakeTimers); calls = []
  expect(background(cc("late-message-05").body, "anthropic").launched).toEqual([]) // "Message queued for delivery…"
  expect(background(cc("late-message-06").body, "anthropic").interim).toEqual(["toolu_ag_race"])
  expect(background(cc("late-message-08").body, "anthropic").stopped).toEqual(["a0a227ba3bcb7965c"])
  expect(await replayIn(CC, "anthropic", "late-message", 2)).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 14 min")
})

test("captured 2.1.325 (TUI): /compact twice in a row sends one summary request; the next message is a turn of its own", async () => {
  await slow(CC, "anthropic", "compact-twice-01", 5)
  expect(calls).toHaveLength(1)
  expect(compacting(cc("compact-twice-02").body, "anthropic")).toBe(true)
  await slow(CC, "anthropic", "compact-twice-02", 1)
  expect(calls).toHaveLength(1)
  // the second /compact ran locally ("Not enough messages to compact.") and
  // rides as caveats in the next message, after the summary
  const f = cc("compact-twice-03")
  expect(continued(f.body, "anthropic")).toBe(true)
  expect(JSON.stringify(f.body.messages[0].content)).toContain("Not enough messages to compact.")
  minutes(1)
  await slow(CC, "anthropic", "compact-twice-03", 4)
  expect(calls).toHaveLength(2)
  expect(JSON.parse(calls[1].body).message).toContain("took 4 min")
})

test("captured 2.1.325 (TUI): /compact, a message, /compact again: each message pushes, the summaries never do", async () => {
  await slow(CC, "anthropic", "compact-again-01", 5)
  await slow(CC, "anthropic", "compact-again-02", 1)
  await slow(CC, "anthropic", "compact-again-03", 4)
  expect(calls).toHaveLength(2)
  const again = cc("compact-again-04").body // compacting the conversation that went on from the first summary
  expect(compacting(again, "anthropic") && continued(again, "anthropic")).toBe(true)
  await slow(CC, "anthropic", "compact-again-04", 1)
  expect(calls).toHaveLength(2)
  await slow(CC, "anthropic", "compact-again-05", 6)
  expect(calls).toHaveLength(3)
  expect(JSON.parse(calls[2].body).message).toContain("took 6 min")
})

test("captured 2.1.325: auto-compaction mid tool loop neither ends nor restarts the turn", async () => {
  expect(compacting(cc("autocompact-02").body, "anthropic")).toBe(true)
  expect(continued(cc("autocompact-03").body, "anthropic")).toBe(true)
  expect(await replayIn(CC, "anthropic", "autocompact", 2)).toEqual([0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 8 min")
})

const turnMeta = (f) => JSON.parse(f.body.client_metadata["x-codex-turn-metadata"])

test("captured Codex 0.169.0: a plain turn, and a subagent told apart by thread id and nested by client_metadata and headers", async () => {
  expect(await replayIn(CX, "responses", "turn", 3)).toEqual([0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 3 min")
  reset(() => clock, fakeTimers); calls = []
  const sub = cx9("subagent-wait-03")
  expect(sub.headers["x-openai-subagent"]).toBe("collab_spawn")
  expect(sub.headers["x-codex-parent-thread-id"]).toBe(cx9("subagent-wait-01").body.client_metadata.thread_id)
  expect(sub.body.client_metadata["x-openai-subagent"]).toBe("collab_spawn")
  expect(turnMeta(sub).thread_source).toBe("subagent")
  expect(subagent(sub.body, "responses")).toBe(true)
  expect(firstWords(sub.body, "responses")).toBe(`codex thread ${sub.body.client_metadata.thread_id}`)
  expect(opensTurn(cx9("subagent-wait-05").body, "responses")).toBe(false) // <subagent_notification>, still a user message
  expect(await replayIn(CX, "responses", "subagent-wait", 3)).toEqual([0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 12 min")
})

test("captured Codex 0.169.0 (TUI): the parent ends its turn before its subagent; the title request is a side call; the notification rides in with your next message", async () => {
  expect(hasTools(cx9("subagent-nowait-02").body, "responses")).toBe(false) // "Generate a concise, single-line task title…"
  expect(turnMeta(cx9("subagent-nowait-02")).thread_source).toBe("thread_title")
  expect(await replayIn(CX, "responses", "subagent-nowait", 3)).toEqual([0, 0, 1, 1, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 6 min")
  reset(() => clock, fakeTimers); calls = []
  const next = cx9("subagent-followup-06").body
  expect(next.input.at(-2).content[0].text.startsWith("<subagent_notification>")).toBe(true)
  expect(opensTurn(next, "responses")).toBe(true)
  expect(await replayIn(CX, "responses", "subagent-followup", 3)).toEqual([0, 0, 1, 1, 1, 1, 1, 2])
  expect(JSON.parse(calls[1].body).message).toContain("took 6 min")
})

test("captured Codex 0.169.0: auto-compaction, local (custom provider) and remote (openai provider): one push, timed from the user's message", async () => {
  expect(compacting(cx9("compact-local-03").body, "responses")).toBe(true)
  expect(turnMeta(cx9("compact-local-03")).request_kind).toBe("compaction")
  expect(continued(cx9("compact-local-04").body, "responses")).toBe(true)
  expect(await replayIn(CX, "responses", "compact-local", 3)).toEqual([0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 18 min")
  reset(() => clock, fakeTimers); calls = []
  expect(cx9("compact-remote-03").body.input.at(-1).type).toBe("compaction_trigger")
  expect(await replayIn(CX, "responses", "compact-remote", 3)).toEqual([0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 18 min")
})

test("captured Codex 0.169.0 (TUI): a queued message keeps its thread id and is a turn of its own; one steered into a running turn restarts its clock", async () => {
  const thread = cx9("queued-01").body.client_metadata.thread_id
  expect(cx9("queued-04").body.client_metadata.thread_id).toBe(thread)
  expect(firstWords(cx9("queued-04").body, "responses")).toBe(firstWords(cx9("queued-01").body, "responses"))
  expect(await replayIn(CX, "responses", "queued", 3)).toEqual([0, 0, 1, 1, 1, 2])
  expect(calls.map((c) => JSON.parse(c.body).message.split("\n")[0])).toEqual(["took 6 min", "took 6 min"])
  reset(() => clock, fakeTimers); calls = []
  expect(cx9("steer-03").body.input.at(-1).content[0].text).toBe("CX_QUEUED steer") // after the tool's output, mid-turn
  expect(await replayIn(CX, "responses", "steer", 3)).toEqual([0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 6 min")
})

test("includeText adds the reply, cut to maxTextLength; lang zh", async () => {
  const o = { includeText: true, maxTextLength: 10, lang: "zh" }
  await exchange("anthropic", aUser, aToolUse, { options: o })
  minutes(3)
  await exchange("anthropic", aResult, aFinal, { options: o })
  const sent = JSON.parse(calls[0].body)
  expect(sent.title).toBe("✅ Claude Code 完成 · magpie-plugins")
  expect(sent.message).toContain("用时 3 分钟")
  expect(sent.message).toContain("All tests …")
})

test("cooldown: two turns closing within it send one push", async () => {
  await exchange("anthropic", aUser, aFinal, { options: { minMinutes: 0, cooldownSeconds: 60 } })
  await exchange("anthropic", aUser, aFinal, { options: { minMinutes: 0, cooldownSeconds: 60 } })
  expect(calls).toHaveLength(1)
})

test("only local requests count unless allOrigins; agents off the list are left alone", async () => {
  await exchange("anthropic", aUser, aFinal, { origin: "gateway-key", options: { minMinutes: 0 } })
  await exchange("anthropic", aUser, aFinal, { session: "s1b", origin: "remote", options: { minMinutes: 0 } })
  await exchange("anthropic", aUser, aFinal, { session: "s2", options: { minMinutes: 0, agents: ["codex"] } })
  expect(calls).toHaveLength(0)
  await exchange("anthropic", aUser, aFinal, { session: "s3", origin: "gateway-key", options: { minMinutes: 0, allOrigins: true } })
  await exchange("anthropic", aUser, aFinal, { session: "s4", origin: "remote", options: { minMinutes: 0, allOrigins: true } })
  expect(calls).toHaveLength(2)
})

test("no channel, no work", async () => {
  const c = ctx("anthropic", { options: { channels: [] } })
  onRequest(aUser, c)
  expect(c.state.notify).toBeUndefined()
})

test("a channel that answers an error code is not ok", async () => {
  answer = () => Response.json({ errcode: 310000, errmsg: "sign not match" })
  expect((await send({ type: "dingtalk", webhook: "https://oapi.dingtalk.com/robot/send?access_token=x" }, m)).ok).toBe(false)
})

test("a thrown fetch never reaches the request", async () => {
  answer = () => { throw new Error("offline") }
  expect(await exchange("anthropic", aUser, aFinal, { options: { minMinutes: 0 } })).toBeDefined()
  expect(calls).toHaveLength(1)
  expect((await send(ntfy, m)).ok).toBe(false)
})

test("the suggested options send nowhere until a topic is filled in", async () => {
  const pkg = await Bun.file(new URL("./package.json", import.meta.url)).json()
  expect(options(pkg.magpie.options).channels).toEqual([])
})

test("durations and agent names read well", () => {
  const w = { s: "s", min: "min", h: "h" }
  expect(duration(45_000, w)).toBe("45 s")
  expect(duration(12 * 60_000, w)).toBe("12 min")
  expect(duration(125 * 60_000, w)).toBe("2 h 5 min")
  expect(duration(120 * 60_000, w)).toBe("2 h")
  expect(message({ agent: "other", cwd: "" }, 60_000, true, "", options({})).title).toBe("✅ Other done")
})

// ---- the other APIs ----
test("Responses (Codex): function calls keep the turn open, a message closes it", () => {
  const body = { tools: [{ type: "function", name: "shell" }], input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }] }
  expect(opensTurn(body, "responses")).toBe(true)
  expect(opensTurn({ ...body, input: [...body.input, { type: "function_call_output", call_id: "c", output: "x" }] }, "responses")).toBe(false)
  expect(opensTurn({ input: "hi" }, "responses")).toBe(true)
  expect(ending({ status: "completed", output: [{ type: "function_call", name: "shell" }] }, "responses").done).toBe(false)
  expect(ending({ status: "completed", output: [{ type: "local_shell_call" }] }, "responses").done).toBe(false)
  expect(ending({ status: "incomplete", output: [] }, "responses").done).toBe(false)
  expect(ending({ status: "completed", output: [{ type: "reasoning" }, { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }] }, "responses")).toEqual({ done: true, text: "done" })
})

test("Chat completions", () => {
  expect(opensTurn({ messages: [{ role: "user", content: "x" }] }, "chat")).toBe(true)
  expect(opensTurn({ messages: [{ role: "tool", content: "x" }] }, "chat")).toBe(false)
  expect(ending({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{}] } }] }, "chat").done).toBe(false)
  expect(ending({ choices: [{ finish_reason: "length", message: { content: "x" } }] }, "chat").done).toBe(false)
  expect(ending({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }, "chat")).toEqual({ done: true, text: "ok" })
  expect(ending({ error: { message: "x" } }, "chat").done).toBe(false)
})

test("Gemini", () => {
  expect(hasTools({ tools: [{ functionDeclarations: [{ name: "a" }] }] }, "gemini")).toBe(true)
  expect(hasTools({ tools: [{}] }, "gemini")).toBe(false)
  expect(opensTurn({ contents: [{ role: "user", parts: [{ text: "x" }] }] }, "gemini")).toBe(true)
  expect(opensTurn({ contents: [{ role: "user", parts: [{ functionResponse: { name: "a" } }] }] }, "gemini")).toBe(false)
  expect(ending({ candidates: [{ finishReason: "STOP", content: { parts: [{ functionCall: { name: "a" } }] } }] }, "gemini").done).toBe(false)
  expect(ending({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "hm", thought: true }, { text: "ok" }] } }] }, "gemini")).toEqual({ done: true, text: "ok" })
})

test("Anthropic: max_tokens and server tools keep the turn open", () => {
  expect(ending({ stop_reason: "max_tokens", content: [{ type: "text", text: "x" }] }, "anthropic").done).toBe(false)
  expect(ending({ stop_reason: "end_turn", content: [{ type: "server_tool_use" }] }, "anthropic").done).toBe(false)
  expect(opensTurn({ messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] }, "anthropic")).toBe(true)
})

// ---- channels ----
const m = { title: "T", body: "B", ok: true, event: { kind: "done" } }

test("each channel posts where and what its service documents", async () => {
  await send({ type: "ntfy", topic: "x", server: "https://ntfy.example.com/", token: "tk" }, m)
  expect(calls.at(-1).url).toBe("https://ntfy.example.com")
  expect(calls.at(-1).init.headers.authorization).toBe("Bearer tk")

  await send({ type: "bark", key: "K" }, m)
  expect(calls.at(-1).url).toBe("https://api.day.app/push")
  expect(JSON.parse(calls.at(-1).body)).toMatchObject({ device_key: "K", title: "T", body: "B", group: "magpie" })

  await send({ type: "gotify", server: "https://gotify.example.com/", token: "tk123" }, m)
  expect(calls.at(-1).url).toBe("https://gotify.example.com/message")
  expect(calls.at(-1).init.headers["X-Gotify-Key"]).toBe("tk123")
  expect(JSON.parse(calls.at(-1).body)).toEqual({ title: "T", message: "B" })

  await send({
    type: "gotify", server: "https://gotify.example.com/", token: "tk123",
    priority: 8, extras: { "client::display": { contentType: "text/markdown" } },
  }, m)
  expect(JSON.parse(calls.at(-1).body)).toEqual({
    title: "T", message: "B", priority: 8, extras: { "client::display": { contentType: "text/markdown" } },
  })

  // 0 is a real priority (an application made quiet), not "unset"
  await send({ type: "gotify", server: "https://gotify.example.com/", token: "tk123", priority: 0 }, m)
  expect(JSON.parse(calls.at(-1).body)).toEqual({ title: "T", message: "B", priority: 0 })

  await send({ type: "serverchan", key: "SCT123abc" }, m)
  expect(calls.at(-1).url).toBe("https://sctapi.ftqq.com/SCT123abc.send")
  expect(calls.at(-1).body).toBe("title=T&desp=B")
  await send({ type: "serverchan", key: "sctp42tXYZ" }, m)
  expect(calls.at(-1).url).toBe("https://42.push.ft07.com/send/sctp42tXYZ.send")

  await send({ type: "wecom", webhook: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k" }, m)
  expect(JSON.parse(calls.at(-1).body)).toEqual({ msgtype: "text", text: { content: "T\nB" } })

  await send({ type: "telegram", token: "123:abc", chatId: 42 }, m)
  expect(calls.at(-1).url).toBe("https://api.telegram.org/bot123:abc/sendMessage")
  expect(JSON.parse(calls.at(-1).body)).toMatchObject({ chat_id: 42, text: "T\nB" })

  await send({ type: "webhook", url: "https://hooks.example.com/x", headers: { "x-k": "v" } }, m)
  expect(calls.at(-1).init.headers["x-k"]).toBe("v")
  expect(JSON.parse(calls.at(-1).body)).toEqual({ title: "T", body: "B", event: { kind: "done" } })

  await send({ type: "webhook", url: "https://hooks.example.com/x", markdown: true, token: "my-secret-tok" }, m)
  expect(calls.at(-1).init.headers.Authorization).toBe("Bearer my-secret-tok")
  expect(JSON.parse(calls.at(-1).body)).toEqual({
    title: "T",
    body: "B",
    event: { kind: "done" },
    markdown: "### T\n\nB",
  })

  await send({ type: "webhook", url: "https://hooks.example.com/x", token: "ignored", headers: { authorization: "Custom abc" } }, m)
  expect(calls.at(-1).init.headers.authorization).toBe("Custom abc")
  expect(calls.at(-1).init.headers.Authorization).toBeUndefined()
})

test("Feishu and DingTalk sign with the robot's secret", async () => {
  await send({ type: "feishu", webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/x", secret: "s3" }, m)
  const f = JSON.parse(calls.at(-1).body)
  expect(f.msg_type).toBe("text")
  expect(f.sign).toBe(createHmac("sha256", `${f.timestamp}\ns3`).update("").digest("base64"))

  await send({ type: "dingtalk", webhook: "https://oapi.dingtalk.com/robot/send?access_token=x", secret: "SEC" }, m)
  const u = new URL(calls.at(-1).url)
  const ts = u.searchParams.get("timestamp")
  expect(u.searchParams.get("sign")).toBe(createHmac("sha256", "SEC").update(`${ts}\nSEC`).digest("base64"))
})

test("a channel missing what it needs is dropped from the options", () => {
  expect(usable({ type: "ntfy" })).toBe(false)
  expect(usable({ type: "telegram", token: "x" })).toBe(false)
  expect(usable({ type: "gotify", server: "https://example.com" })).toBe(false)
  expect(usable({ type: "gotify", token: "x" })).toBe(false)
  expect(usable({ type: "gotify", server: "https://example.com", token: "x" })).toBe(true)
  expect(usable({ type: "nope", url: "x" })).toBe(false)
  expect(usable({ type: "bark", key: "k", off: true })).toBe(false)
  expect(options({ channels: [{ type: "ntfy" }, ntfy] }).channels).toEqual([ntfy])
  expect(options({ channels: ntfy, agents: "claude, codex" }).agents).toEqual(["claude", "codex"])
})

test("Bark's success answer (code 200) is a success", async () => {
  answer = () => Response.json({ code: 200, message: "success" })
  expect((await send({ type: "bark", key: "K" }, m)).ok).toBe(true)
})

test("Gotify's errorDescription is read on failure", async () => {
  answer = () => Response.json({ error: "Unauthorized", errorCode: 401, errorDescription: "bad token" }, { status: 401 })
  const r = await send({ type: "gotify", server: "https://gotify.example.com", token: "bad" }, m)
  expect(r.ok).toBe(false)
  expect(r.error).toBe("bad token")
})

// ---- accounts signed out (magpie's onSignIn) ----
// shannnnnks on X: in gateway mode one Codex account of several is signed
// out now and then; a push says so, to sign it in again.
const signedOut = { provider: "codex", providerName: "Codex", account: "me@example.com", state: "signed-out" }
const signInCtx = (opts = {}) => ({ options: { channels: [ntfy], ...opts }, signal: new AbortController().signal })

test("an account signed out is pushed, on by default", async () => {
  onSignIn(signedOut, signInCtx())
  await settled()
  expect(calls.length).toBe(1)
  const sent = JSON.parse(calls[0].body)
  expect(sent.title).toBe("⚠️ Codex account me@example.com signed out")
  expect(sent.message).toBe("Sign in again in magpie.")
  expect(sent.tags).toEqual(["warning"])
})

test("a sign-in push follows lang", async () => {
  onSignIn(signedOut, signInCtx({ lang: "zh" }))
  onSignIn({ provider: "claude", providerName: "Claude", account: "a@b.c", state: "ending", endsAt: new Date(clock + 2.5 * 86_400_000).toISOString() }, signInCtx({ lang: "zh" }))
  await settled()
  expect(calls.map((c) => JSON.parse(c.body).title)).toEqual([
    "⚠️ Codex 账号 me@example.com 已登出",
    "⚠️ Claude 账号 a@b.c 的登录将在 3 天后失效",
  ])
  expect(JSON.parse(calls[0].body).message).toBe("请在 magpie 中重新登录。")
})

test("a Claude sign-in ending is pushed with its days left", () => {
  const m = signInMessage({ provider: "claude", providerName: "Claude", account: "a@b.c", state: "ending", endsAt: new Date(clock + 86_400_000).toISOString() }, options({}))
  expect(m.title).toBe("⚠️ Claude account a@b.c: sign-in ends in 1 day")
  expect(m.event).toEqual({ kind: "ending", provider: "claude", account: "a@b.c", endsAt: new Date(clock + 86_400_000).toISOString() })
})

test("accounts: false sends no sign-in push", async () => {
  onSignIn(signedOut, signInCtx({ accounts: false }))
  await settled()
  expect(calls.length).toBe(0)
})

test("one account's sign-in push waits out its cooldown", async () => {
  onSignIn(signedOut, signInCtx())
  onSignIn(signedOut, signInCtx())
  onSignIn({ ...signedOut, account: "other@example.com" }, signInCtx())
  await settled()
  expect(calls.length).toBe(2)
  await wait(61 * 60_000)
  onSignIn(signedOut, signInCtx())
  await settled()
  expect(calls.length).toBe(3)
})

test("an event that isn't a sign-in sends nothing", async () => {
  onSignIn({ ...signedOut, state: "renewed" }, signInCtx())
  onSignIn(null, signInCtx())
  onSignIn(signedOut, { options: { channels: [] } })
  await settled()
  expect(calls.length).toBe(0)
})

test("a webhook gets the sign-in event", async () => {
  onSignIn(signedOut, signInCtx({ channels: [{ type: "webhook", url: "https://hook.example.com/x" }] }))
  await settled()
  expect(JSON.parse(calls[0].body)).toEqual({
    title: "⚠️ Codex account me@example.com signed out", body: "Sign in again in magpie.",
    event: { kind: "signed-out", provider: "codex", account: "me@example.com" },
  })
})

// meili145 on X: the page's switch turns every push off without touching channels
test("enabled: false sends no turn push and no sign-in push, enabled by default", async () => {
  await exchange("anthropic", aUser, aFinal, { options: { minMinutes: 0, enabled: false } })
  onSignIn(signedOut, signInCtx({ enabled: false }))
  await settled()
  expect(calls.length).toBe(0)
  await exchange("anthropic", aUser, aFinal, { options: { minMinutes: 0 } })
  expect(calls.length).toBe(1)
})

// the page ships with the package and keeps what it doesn't edit
test("the page is declared and shipped", () => {
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
  expect(pkg.magpie.page.file).toBe("page/index.html")
  for (const f of ["index.html", "app.js", "i18n.js", "style.css"]) expect(readdirSync(new URL("./page/", import.meta.url))).toContain(f)
  expect(pkg.files).toEqual(expect.arrayContaining(["page/*.html", "page/*.js", "page/*.css"]))
})

// ---- claude 2.1.330: progress summaries written from short notes ----
// 2.1.330 writes a subagent's progress label from short notes when the small
// fast model may write it (a first-party API key) or on Bedrock / Vertex /
// Foundry / a gateway: one user message (<task>, <recent_steps>,
// <started_not_finished>, then "Describe the agent's most recent action"),
// its own system prompt, and no tools. Otherwise it still forks the agent's
// transcript with the "Describe your most recent action" prompt, as 2.1.325.
// Both recorded from the TUI with a background agent running 2 x 40 s.
const C330 = "claude-2.1.330", c330 = (name) => fxIn(C330, name)

test("captured 2.1.330: notes-based progress summaries carry no tools, so they never open or end a turn", async () => {
  for (const n of ["agent-notes-04", "agent-notes-06"]) {
    const b = c330(n).body
    expect(lastText(b)).toContain("Describe the agent's most recent action in 3-5 words")
    expect(b.messages.length).toBe(1)
    expect(hasTools(b, "anthropic")).toBe(false)
    expect(ending(c330(n).reply, "anthropic").done).toBe(true)
  }
  expect(await replayIn(C330, "anthropic", "agent-notes", 2)).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
  expect(JSON.parse(calls[0].body).message).toContain("took 14 min")
})

test("captured 2.1.330: transcript-based progress summaries are still side calls", async () => {
  for (const n of ["agent-progress-04", "agent-progress-06"]) expect(progressSummary(c330(n).body, "anthropic")).toBe(true)
  for (const n of ["agent-progress-01", "agent-progress-02", "agent-progress-05", "agent-progress-08"]) expect(progressSummary(c330(n).body, "anthropic")).toBe(false)
  expect(await replayIn(C330, "anthropic", "agent-progress", 2)).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
})

test("captured 2.1.330: a long background agent run with summaries between its rounds pushes once, when the agent reports back", async () => {
  // 01-02 the main conversation launches the agent; 03, 05, 07 are the
  // agent's rounds (05 and 06 sent again, as a longer run would); 04 and 06
  // the summaries; 08 the task-notification the main conversation answers
  for (const prefix of ["agent-notes", "agent-progress"]) {
    reset(() => clock, fakeTimers); calls = []
    const F = (i) => `${prefix}-0${i}`
    const got = await steps([[0, F(1)], [0, F(2)], [0, F(3)], [0.5, F(4)], [0.5, F(5)], [0.5, F(6)], [16, F(5)], [20, F(6)], [20, F(7)], [0, F(8)]].map(([g, n]) => [g, c330(n)]))
    expect(got).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 1])
  }
})

// ---- QQ Official Bot (qqbot) ----
test("qqbot usable() validates required fields, scenes, and aliases", () => {
  expect(usable({ type: "qqbot", appId: "1001", appSecret: "sec", target: "OPENID1" })).toBe(true)
  expect(usable({ type: "qqbot", appId: "1001", clientSecret: "sec", openid: "OPENID1" })).toBe(true)
  expect(usable({ type: "qqbot", appId: "1001", appSecret: "sec", groupOpenid: "GRP1" })).toBe(true)
  expect(usable({ type: "qqbot", appId: "1001", appSecret: "sec", channelId: "CH1" })).toBe(true)
  expect(usable({ type: "qqbot", appId: "1001", appSecret: "sec", guildId: "G1" })).toBe(true)
  expect(usable({ type: "qqbot", appId: "1001", appSecret: "sec" })).toBe(false)
  expect(usable({ type: "qqbot", appId: "1001", target: "OPENID1" })).toBe(false)
  expect(usable({ type: "qqbot", appId: "1001", appSecret: "sec", scene: "bad", target: "X" })).toBe(false)
})

test("qqbot fetches and caches access_token, supports c2c/group/channel/dms and sandbox", async () => {
  let tokenCount = 0
  answer = (url) => {
    if (url.endsWith("/app/getAppAccessToken")) {
      tokenCount++
      return Response.json({ access_token: `tok-${tokenCount}`, expires_in: "7200" })
    }
    return Response.json({ id: "msg_1", timestamp: "2026-12-01T00:00:00Z" })
  }

  const base = { type: "qqbot", appId: "102030", appSecret: "my-secret" }
  // c2c/group default to native Markdown (msg_type: 2)
  expect((await send({ ...base, scene: "c2c", target: "USER_OPENID" }, m)).ok).toBe(true)
  expect(tokenCount).toBe(1)
  expect(calls[0].url).toBe("https://api.bot.qq.com/app/getAppAccessToken")
  expect(JSON.parse(calls[0].body)).toEqual({ appId: "102030", clientSecret: "my-secret" })
  expect(calls[1].url).toBe("https://api.bot.qq.com/v2/users/USER_OPENID/messages")
  expect(calls[1].init.headers.Authorization).toBe("QQBot tok-1")
  expect(JSON.parse(calls[1].body)).toEqual({ msg_type: 2, markdown: { content: "### T\n\nB" } })

  // second send reuses cached token
  expect((await send({ ...base, scene: "group", target: "GRP_OPENID" }, m)).ok).toBe(true)
  expect(tokenCount).toBe(1)
  expect(calls[2].url).toBe("https://api.bot.qq.com/v2/groups/GRP_OPENID/messages")
  expect(JSON.parse(calls[2].body)).toEqual({ msg_type: 2, markdown: { content: "### T\n\nB" } })

  // guild channel & dms & sandbox & explicit plain-text / wakeup
  expect((await send({ ...base, scene: "channel", target: "CH_1", sandbox: true }, m)).ok).toBe(true)
  expect(calls[3].url).toBe("https://sandbox.api.sgroup.qq.com/channels/CH_1/messages")
  expect(JSON.parse(calls[3].body)).toEqual({ content: "T\nB" })

  expect((await send({ ...base, guildId: "GUILD_1" }, m)).ok).toBe(true)
  expect(calls[4].url).toBe("https://api.bot.qq.com/dms/GUILD_1/messages")
  expect(JSON.parse(calls[4].body)).toEqual({ content: "T\nB" })

  expect((await send({ ...base, openid: "USER_2", markdown: false, isWakeup: true }, m)).ok).toBe(true)
  expect(JSON.parse(calls[5].body)).toEqual({ msg_type: 0, content: "T\nB", is_wakeup: true })
})

test("qqbot preserves AI Markdown blocks and falls back to plain text if Markdown is rejected", async () => {
  let sendCount = 0
  answer = (url) => {
    if (url.endsWith("/app/getAppAccessToken")) return Response.json({ access_token: "tok-md", expires_in: 7200 })
    sendCount++
    if (sendCount === 1) return Response.json({ id: "msg_md" })
    if (sendCount === 2) return new Response(JSON.stringify({ code: 40054008, message: "markdown not allowed" }), { status: 400 })
    return Response.json({ id: "msg_plain_fallback" })
  }
  const c = { type: "qqbot", appId: "102030", appSecret: "sec-md", target: "U1" }
  const aiMsg = {
    title: "✅ Claude Code 完成",
    body: "用时 1 分钟\n模型: sonnet\n密钥: my-mac\n\n**完成**\n```js\nconsole.log(1)\n```",
    ok: true,
  }
  expect((await send(c, aiMsg)).ok).toBe(true)
  expect(JSON.parse(calls.at(-1).body)).toEqual({
    msg_type: 2,
    markdown: { content: "### ✅ Claude Code 完成\n\n用时 1 分钟  \n模型: sonnet  \n密钥: my-mac\n\n**完成**\n```js\nconsole.log(1)\n```" },
  })

  // When QQ rejects msg_type: 2 (no permission), automatically fall back to sanitized msg_type: 0
  const fb = await send(c, { title: "T", body: "Visit https://example.com/a", ok: true })
  expect(fb.ok).toBe(true)
  expect(sendCount).toBe(3)
  const fallbackBody = JSON.parse(calls.at(-1).body)
  expect(fallbackBody.msg_type).toBe(0)
  expect(fallbackBody.content).toContain("https:\u200b//example.\u200bcom/a")
})

test("message() preserves Markdown newlines/code blocks and closes truncated code fences", () => {
  const md = "## Summary\n\n- **Bold** item\n\n```js\nconst a = 1\nconst b = 2\n```"
  const full = message({ agent: "claude", model: "sonnet", cwd: "" }, 60_000, true, md, options({ includeText: true, maxTextLength: 500, lang: "zh" }))
  expect(full.body).toContain("## Summary\n\n- **Bold** item\n\n```js\nconst a = 1\nconst b = 2\n```")

  const cut = message({ agent: "claude", model: "sonnet", cwd: "" }, 60_000, true, md, options({ includeText: true, maxTextLength: 38, lang: "zh" }))
  expect(cut.body).toContain("```js")
  expect(cut.body.endsWith("\n```")).toBe(true)
})

test("qqbot refreshes token once on 401 and sanitizes URLs in C2C plain text", async () => {
  let tokenCount = 0
  let sendCount = 0
  answer = (url) => {
    if (url.endsWith("/app/getAppAccessToken")) {
      tokenCount++
      return Response.json({ access_token: `tok-${tokenCount}`, expires_in: 7200 })
    }
    sendCount++
    if (sendCount === 1) return new Response(JSON.stringify({ code: 11244, message: "token expired" }), { status: 401 })
    return Response.json({ id: "msg_ok" })
  }
  const c = { type: "qqbot", appId: "102030", appSecret: "sec", target: "U1", markdown: false }
  const res = await send(c, { ...m, body: "See https://example.com/a.html now" })
  expect(res.ok).toBe(true)
  expect(tokenCount).toBe(2)
  expect(sendCount).toBe(2)
  const sentBody = JSON.parse(calls.at(-1).body)
  expect(sentBody.content).not.toContain("https://example.com")
  expect(sentBody.content).toContain("https:\u200b//example.\u200bcom/a.\u200bhtml")
})

// ---- Gateway key filtering (shared VPS gateway) ----
test("callerKeys allows only listed gateway keys (by name, ID or wildcard) and blocks friends' keys", async () => {
  const keyMap = {
    "sess-me": { id: "gk_me", name: "my-mac" },
    "sess-me2": { id: "gk_me2", name: "my-pc" },
    "sess-friend": { id: "gk_fr", name: "friend-alice" },
  }
  reset(() => clock, fakeTimers, (q) => keyMap[q.session] ?? null)

  const o = { minMinutes: 0, callerKeys: ["my-*", "gk_special"], lang: "zh" }
  await exchange("anthropic", aUser, aFinal, { session: "sess-friend", origin: "gateway-key", options: o })
  await exchange("anthropic", aUser, aFinal, { session: "sess-local", origin: "local", options: o })
  expect(calls).toHaveLength(0)

  await exchange("anthropic", aUser, aFinal, { session: "sess-me", origin: "gateway-key", options: o })
  expect(calls).toHaveLength(1)
  const sent = JSON.parse(calls[0].body)
  expect(sent.message).toContain("密钥: my-mac")

  // explicit "local" in callerKeys opts in local no-key requests
  await exchange("anthropic", aUser, aFinal, { session: "sess-local2", origin: "local", options: { minMinutes: 0, callerKeys: ["my-mac", "local"] } })
  expect(calls).toHaveLength(2)
})

test("per-channel callerKeys routes different keys to different channels", async () => {
  const keyMap = {
    "s-me": { id: "gk_1", name: "owner" },
    "s-bob": { id: "gk_2", name: "bob" },
    "s-eve": { id: "gk_3", name: "eve" },
  }
  reset(() => clock, fakeTimers, (q) => keyMap[q.session] ?? null)

  const channels = [
    { type: "ntfy", topic: "owner-topic", callerKeys: ["owner"] },
    { type: "ntfy", topic: "bob-topic", callerKeys: ["gk_2"] },
  ]
  await exchange("anthropic", aUser, aFinal, { session: "s-me", origin: "gateway-key", options: { minMinutes: 0, channels } })
  await exchange("anthropic", aUser, aFinal, { session: "s-bob", origin: "gateway-key", options: { minMinutes: 0, channels } })
  await exchange("anthropic", aUser, aFinal, { session: "s-eve", origin: "gateway-key", options: { minMinutes: 0, channels } })
  expect(calls.map((c) => JSON.parse(c.body).topic)).toEqual(["owner-topic", "bob-topic"])
})

test("disk lookup resolves callerKey from usage.jsonl and routing/YYYY-MM-DD.jsonl, including error text on failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-notify-test-"))
  try {
    const day = new Date(clock).toISOString().slice(0, 10)
    mkdirSync(join(dir, "routing"), { recursive: true })
    writeFileSync(join(dir, "usage.jsonl"), [
      JSON.stringify({ t: new Date(clock).toISOString(), agent: "claude", session: "s-usage", response_id: "msg_abc", callerKeyId: "gk_u1", callerKeyName: "vps-owner" }),
      JSON.stringify({ t: new Date(clock).toISOString(), agent: "claude", session: "s-fail", status: 429, err: "rate limit hit", callerKeyId: "gk_u1", callerKeyName: "vps-owner" }),
      JSON.stringify({ t: new Date(clock).toISOString(), agent: "claude", session: "s-friend", response_id: "msg_fr", callerKeyId: "gk_fr", callerKeyName: "friend-x" }),
    ].join("\n") + "\n")
    writeFileSync(join(dir, "routing", `${day}.jsonl`),
      JSON.stringify({ time: new Date(clock).toISOString(), agent: "codex", session: "s-route", responseId: "resp_9", callerKey: "gk_r1", callerKeyName: "route-key" }) + "\n")

    expect(lookupFromDisk({ replyId: "msg_abc", session: "s-usage", at: clock, dataDir: dir })).toEqual({ id: "gk_u1", name: "vps-owner", error: "" })
    expect(lookupFromDisk({ replyId: "resp_9", session: "s-route", at: clock, dataDir: dir })).toEqual({ id: "gk_r1", name: "route-key", error: "" })
    expect(matchesKeyList(["vps-owner"], { id: "gk_u1", name: "vps-owner" }, "gateway-key")).toBe(true)
    expect(matchesKeyList(["vps-owner"], { id: "gk_fr", name: "friend-x" }, "gateway-key")).toBe(false)

    // end-to-end hook with real disk lookup (no custom resolver)
    reset(() => clock, fakeTimers)
    const hookOpts = { minMinutes: 0, callerKeys: ["vps-owner"], dataDir: dir, includeText: true, channels: [{ type: "webhook", url: "https://hook.example.com/k" }] }
    await exchange("anthropic", aUser, { ...aFinal, id: "msg_abc" }, { session: "s-usage", origin: "gateway-key", options: hookOpts })
    await exchange("anthropic", aUser, { ...aFinal, id: "msg_fr" }, { session: "s-friend", origin: "gateway-key", options: hookOpts })
    expect(calls).toHaveLength(1)
    const ev = JSON.parse(calls[0].body)
    expect(ev.event.callerKeyId).toBe("gk_u1")
    expect(ev.event.callerKeyName).toBe("vps-owner")
    expect(ev.body).toContain("Key: vps-owner")

    // failed turn carries error text when includeText: true
    await exchange("anthropic", aUser, null, { session: "s-fail", origin: "gateway-key", success: false, options: { ...hookOpts, failureHoldSeconds: 10 } })
    await wait(11_000)
    expect(calls).toHaveLength(2)
    expect(JSON.parse(calls[1].body).body).toContain("rate limit hit")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("remote gateway client without session or cwd still tracks and notifies when key matches", async () => {
  reset(() => clock, fakeTimers, () => ({ id: "gk_1", name: "my-key" }))
  await exchange("anthropic", aUser, aFinal, { session: "", cwd: "", origin: "gateway-key", options: { minMinutes: 0, callerKeys: ["my-key"] } })
  expect(calls).toHaveLength(1)
})

test("long-running failed request (t 90s ago, ms 90000) still attaches error text from usage.jsonl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-notify-long-"))
  try {
    const start = clock - 90_000
    writeFileSync(join(dir, "usage.jsonl"),
      JSON.stringify({ t: new Date(start).toISOString(), ms: 90_000, agent: "claude", session: "s-long", status: 504, err: "upstream timeout", callerKeyId: "gk_me", callerKeyName: "owner" }) + "\n")
    const hit = lookupFromDisk({ session: "s-long", at: clock, dataDir: dir })
    expect(hit).toEqual({ id: "gk_me", name: "owner", error: "upstream timeout" })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("onSignIn does not leak owner sign-in alerts to friend-only keyed channels", async () => {
  const channels = [
    { type: "ntfy", topic: "owner-alerts" },
    { type: "ntfy", topic: "friend-only", callerKeys: ["friend-alice"] },
  ]
  onSignIn({ state: "signed-out", provider: "codex", providerName: "Codex", account: "me@example.com" }, { options: { channels } })
  await settled()
  expect(calls.map((c) => JSON.parse(c.body).topic)).toEqual(["owner-alerts"])
})

test("qqbot-qr: create_bind_task, expired refresh, poll COMPLETED, and AES-256-GCM secret decryption", async () => {
  const encrypt = (plain, keyB64) => {
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), iv)
    const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
    return Buffer.concat([iv, ct, cipher.getAuthTag()]).toString("base64")
  }
  const keys = {}
  let taskSeq = 0
  let polls = 0
  answer = (url, init) => {
    const body = JSON.parse(init.body)
    if (url.endsWith("/lite/create_bind_task")) {
      const id = `task-${++taskSeq}`
      keys[id] = body.key
      return Response.json({ retcode: 0, data: { task_id: id } })
    }
    if (url.endsWith("/lite/poll_bind_result")) {
      polls++
      if (body.task_id === "task-1") return Response.json({ retcode: 0, data: { status: BindStatus.EXPIRED } })
      if (polls === 2) return Response.json({ retcode: 0, data: { status: BindStatus.PENDING } })
      return Response.json({
        retcode: 0,
        data: {
          status: BindStatus.COMPLETED,
          bot_appid: "102999",
          bot_encrypt_secret: encrypt("super-secret-xyz", keys[body.task_id]),
          user_openid: "OPENID_ABC",
        },
      })
    }
    return Response.json({ ok: true })
  }
  const seenUrls = []
  let expiredCount = 0
  const cred = await qrConnect({
    pollMs: 1,
    onQr: (u) => seenUrls.push(u),
    onExpired: () => expiredCount++,
  })
  expect(seenUrls).toHaveLength(2)
  expect(seenUrls[1]).toContain("task_id=task-2")
  expect(expiredCount).toBe(1)
  expect(cred).toEqual({ appId: "102999", appSecret: "super-secret-xyz", userOpenid: "OPENID_ABC" })
  expect(decryptSecret(encrypt("hello", keys["task-2"]), keys["task-2"])).toBe("hello")
})

test("qrMatrix generates valid square finder-patterned QR matrix for QQ bind URL", () => {
  const url = "https://q.qq.com/qqbot/openclaw/connect.html?task_id=abc1234567890&_wv=2"
  const mat = qrMatrix(url)
  expect(mat.length).toBeGreaterThan(28)
  expect(mat.length).toBe(mat[0].length)
  // Top-left 7x7 finder pattern border & 3x3 center
  for (let i = 0; i < 7; i++) {
    expect(mat[0][i]).toBe(true)
    expect(mat[6][i]).toBe(true)
    expect(mat[i][0]).toBe(true)
    expect(mat[i][6]).toBe(true)
  }
  expect(mat[3][3]).toBe(true)
  expect(mat[1][1]).toBe(false)
})

async function invokeService(method, url, body, headers = {}) {
  let status = 0, raw = "", respHeaders = {}
  const chunks = body != null ? [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))] : []
  const req = {
    method, url, headers,
    on(ev, fn) {
      if (ev === "data") for (const c of chunks) fn(c)
      if (ev === "end") fn()
    },
  }
  const res = {
    writeHead(s, h) { status = s; respHeaders = h || {} },
    end(b) { raw = String(b || "") },
  }
  await handleRequest(req, res)
  let data = null
  try { data = raw ? JSON.parse(raw) : null } catch {}
  return { status, headers: respHeaders, raw, data }
}

async function servicePageToken() {
  const page = await invokeService("GET", "/")
  const match = page.raw.match(/<meta name="notify-token" content="([^"]+)">/)
  return { page, token: match ? match[1] : "" }
}

test("service.mjs handles /qqbot/qr/start, /qqbot/qr/poll, and /test endpoints", async () => {
  resetServiceTasks()
  setResolveHostForTest(async () => [{ address: "93.184.216.34", family: 4 }])
  try {
    const encrypt = (plain, keyB64) => {
      const iv = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), iv)
      const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
      return Buffer.concat([iv, ct, cipher.getAuthTag()]).toString("base64")
    }
    let savedKey = ""
    answer = (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {}
      if (url.endsWith("/lite/create_bind_task")) {
        savedKey = body.key
        return Response.json({ retcode: 0, data: { task_id: "srv-task-1" } })
      }
      if (url.endsWith("/lite/poll_bind_result")) {
        return Response.json({
          retcode: 0,
          data: { status: BindStatus.COMPLETED, bot_appid: "109999", bot_encrypt_secret: encrypt("srv-sec", savedKey), user_openid: "U_SRV" },
        })
      }
      return Response.json({ ok: true })
    }

    const { page, token } = await servicePageToken()
    expect(page.status).toBe(200)
    expect(page.headers["access-control-allow-origin"]).toBeUndefined()
    expect(token).toBeDefined()

    const started = await invokeService("POST", "/qqbot/qr/start", { token })
    expect(started.status).toBe(200)
    expect(started.data.ok).toBe(true)
    expect(started.data.taskId).toBe("srv-task-1")
    expect(started.data.url).toContain("task_id=srv-task-1")
    expect(started.data.nonce).toBeDefined()
    expect(Array.isArray(started.data.matrix)).toBe(true)

    const polled = await invokeService("POST", "/qqbot/qr/poll", { token, taskId: "srv-task-1", nonce: started.data.nonce })
    expect(polled.status).toBe(200)
    expect(polled.data).toEqual({ ok: true, status: "completed", appId: "109999", appSecret: "srv-sec", userOpenid: "U_SRV" })

    const tested = await invokeService("POST", "/test", { token, channel: ntfy, lang: "zh" })
    expect(tested.status).toBe(200)
    expect(tested.data.ok).toBe(true)
  } finally {
    setResolveHostForTest(null)
    resetServiceTasks()
  }
})

test("service.mjs rejects cross-site origins and omits ACAO", async () => {
  resetServiceTasks()
  const { token } = await servicePageToken()
  const res = await invokeService("POST", "/qqbot/qr/start", { token }, { origin: "https://evil.com", host: "127.0.0.1:18427" })
  expect(res.status).toBe(403)
  expect(res.data).toEqual({ ok: false, error: "forbidden origin" })
  expect(res.headers["access-control-allow-origin"]).toBeUndefined()
  const opt = await invokeService("OPTIONS", "/test", null, { origin: "https://evil.com", host: "127.0.0.1:18427" })
  expect(opt.status).toBe(403)
  expect(opt.headers["access-control-allow-origin"]).toBeUndefined()
  resetServiceTasks()
})

test("service.mjs allows Origin: null with a valid session token", async () => {
  resetServiceTasks()
  const { token } = await servicePageToken()
  const res = await invokeService("POST", "/qqbot/qr/cancel", { token, taskId: "none" }, { origin: "null" })
  expect(res.status).toBe(200)
  expect(res.data).toEqual({ ok: true })
  expect(res.headers["access-control-allow-origin"]).toBe("null")
  resetServiceTasks()
})

test("service.mjs requires a valid session token for helper endpoints", async () => {
  resetServiceTasks()
  const { token } = await servicePageToken()
  const missing = await invokeService("POST", "/qqbot/qr/cancel", { taskId: "x" })
  expect(missing.status).toBe(403)
  expect(missing.data).toEqual({ ok: false, error: "invalid session token" })
  const wrongToken = token.slice(0, -1) + (token.endsWith("0") ? "1" : "0")
  const wrong = await invokeService("POST", "/test", { token: wrongToken, channel: ntfy })
  expect(wrong.status).toBe(403)
  expect(wrong.data).toEqual({ ok: false, error: "invalid session token" })
  resetServiceTasks()
})

test("service.mjs disables GET on side-effecting helper endpoints", async () => {
  resetServiceTasks()
  const t = await invokeService("GET", "/test")
  expect(t.status).toBe(405)
  expect(t.data).toEqual({ ok: false, error: "method not allowed" })
  expect(t.headers.allow).toBe("POST")
  const s = await invokeService("GET", "/qqbot/qr/start")
  expect(s.status).toBe(405)
  expect(s.data).toEqual({ ok: false, error: "method not allowed" })
  expect(s.headers.allow).toBe("POST")
  const p = await invokeService("GET", "/qqbot/qr/poll?taskId=x")
  expect(p.status).toBe(405)
  const c = await invokeService("GET", "/qqbot/qr/cancel")
  expect(c.status).toBe(405)
  resetServiceTasks()
})

test("service.mjs binds QR tasks to nonce and cancel clears the task", async () => {
  resetServiceTasks()
  setResolveHostForTest(async () => [{ address: "93.184.216.34", family: 4 }])
  try {
    answer = (url) => {
      if (url.endsWith("/lite/create_bind_task")) return Response.json({ retcode: 0, data: { task_id: "nonce-task-1" } })
      if (url.endsWith("/lite/poll_bind_result")) return Response.json({ retcode: 0, data: { status: BindStatus.PENDING } })
      return Response.json({ ok: true })
    }
    const { token } = await servicePageToken()
    const started = await invokeService("POST", "/qqbot/qr/start", { token })
    expect(started.status).toBe(200)
    const nonce = started.data.nonce
    expect(nonce).toBeDefined()

    const badPoll = await invokeService("POST", "/qqbot/qr/poll", { token, taskId: "nonce-task-1", nonce: "wrong" })
    expect(badPoll.status).toBe(403)
    expect(badPoll.data).toEqual({ ok: false, error: "invalid task nonce" })

    const badCancel = await invokeService("POST", "/qqbot/qr/cancel", { token, taskId: "nonce-task-1", nonce: "wrong" })
    expect(badCancel.status).toBe(403)
    expect(badCancel.data).toEqual({ ok: false, error: "invalid task nonce" })

    const pending = await invokeService("POST", "/qqbot/qr/poll", { token, taskId: "nonce-task-1", nonce })
    expect(pending.status).toBe(200)
    expect(pending.data).toEqual({ ok: true, status: "pending" })

    const cancelled = await invokeService("POST", "/qqbot/qr/cancel", { token, taskId: "nonce-task-1", nonce })
    expect(cancelled.status).toBe(200)
    expect(cancelled.data).toEqual({ ok: true })

    const after = await invokeService("POST", "/qqbot/qr/poll", { token, taskId: "nonce-task-1", nonce })
    expect(after.status).toBe(200)
    expect(after.data).toEqual({ ok: true, status: "expired" })
  } finally {
    setResolveHostForTest(null)
    resetServiceTasks()
  }
})

test("service.mjs /test rejects unsupported types and SSRF targets", async () => {
  resetServiceTasks()
  setResolveHostForTest(async () => [{ address: "93.184.216.34", family: 4 }])
  try {
    const { token } = await servicePageToken()
    const call = (channel) => invokeService("POST", "/test", { token, channel, lang: "zh" })

    const unsupported = await call({ type: "nope" })
    expect(unsupported.status).toBe(400)
    expect(unsupported.data).toEqual({ ok: false, error: "unsupported channel type" })

    const badTokenUrl = await call({ type: "qqbot", appId: "1", appSecret: "s", target: "U", tokenUrl: "https://evil.example/tok" })
    expect(badTokenUrl.status).toBe(400)
    expect(badTokenUrl.data.ok).toBe(false)

    const httpTokenUrl = await call({ type: "qqbot", appId: "1", appSecret: "s", target: "U", tokenUrl: "http://api.bot.qq.com/tok" })
    expect(httpTokenUrl.status).toBe(400)

    for (const url of ["http://127.0.0.1:8080", "http://169.254.169.254", "http://[::ffff:127.0.0.1]"]) {
      const res = await call({ type: "webhook", url })
      expect(res.status).toBe(400)
      expect(res.data.ok).toBe(false)
    }

    setResolveHostForTest(async () => [{ address: "10.0.0.5", family: 4 }])
    const dnsPrivate = await call({ type: "webhook", url: "https://rebind.example/hook" })
    expect(dnsPrivate.status).toBe(400)
    expect(dnsPrivate.data.ok).toBe(false)

    setResolveHostForTest(async () => [{ address: "93.184.216.34", family: 4 }])
    const allowed = await call({ type: "webhook", url: "https://hook.example.com/k" })
    expect(allowed.status).toBe(200)
    expect(allowed.data.ok).toBe(true)
  } finally {
    setResolveHostForTest(null)
    resetServiceTasks()
  }
})

test("qqbot rejects non-HTTPS tokenUrl and server", async () => {
  expect(usable({ type: "qqbot", appId: "1", appSecret: "s", target: "U", tokenUrl: "http://api.bot.qq.com/token" })).toBe(false)
  expect(usable({ type: "qqbot", appId: "1", appSecret: "s", target: "U", server: "http://api.bot.qq.com" })).toBe(false)
  expect(usable({ type: "qqbot", appId: "1", appSecret: "s", target: "U", tokenUrl: "https://api.bot.qq.com/token", server: "https://api.bot.qq.com" })).toBe(true)
  const badToken = await kinds.qqbot({ type: "qqbot", appId: "1", appSecret: "s", target: "U", tokenUrl: "http://api.bot.qq.com/token" }, { title: "T", body: "B", ok: true })
  expect(badToken).toEqual({ ok: false, error: "invalid HTTPS URL" })
  const badServer = await kinds.qqbot({ type: "qqbot", appId: "1", appSecret: "s", target: "U", server: "http://api.bot.qq.com" }, { title: "T", body: "B", ok: true })
  expect(badServer).toEqual({ ok: false, error: "invalid HTTPS URL" })
})

test("qqbot concurrent 401 refreshes access token only once", async () => {
  resetChannels()
  let tokenCount = 0
  let msgCount = 0
  answer = (url) => {
    if (url.endsWith("/app/getAppAccessToken")) {
      tokenCount++
      return Response.json({ access_token: `tok-${tokenCount}`, expires_in: 7200 })
    }
    msgCount++
    if (msgCount <= 2) return new Response(JSON.stringify({ code: 11244, message: "expired" }), { status: 401 })
    return Response.json({ id: "ok" })
  }
  const c = { type: "qqbot", appId: "concurrent-1", appSecret: "sec", target: "U1", markdown: false }
  const [a, b] = await Promise.all([
    send(c, { title: "A", body: "a", ok: true }),
    send(c, { title: "B", body: "b", ok: true }),
  ])
  expect(a.ok).toBe(true)
  expect(b.ok).toBe(true)
  expect(tokenCount).toBe(2)
})

test("qqbot treats numeric-string business code as auth failure and refreshes token", async () => {
  resetChannels()
  let tokenCount = 0
  let sendCount = 0
  answer = (url) => {
    if (url.endsWith("/app/getAppAccessToken")) {
      tokenCount++
      return Response.json({ access_token: `tok-${tokenCount}`, expires_in: 7200 })
    }
    sendCount++
    if (sendCount === 1) return Response.json({ code: "11244", message: "expired" })
    return Response.json({ id: "ok" })
  }
  const c = { type: "qqbot", appId: "strcode-1", appSecret: "sec", target: "U1", markdown: false }
  const res = await send(c, { title: "T", body: "B", ok: true })
  expect(res.ok).toBe(true)
  expect(tokenCount).toBe(2)
  expect(sendCount).toBe(2)
})

test("post() handles 2xx invalid JSON, plain text, empty body, and business error codes", async () => {
  answer = () => new Response("{not json", { status: 200, headers: { "content-type": "application/json" } })
  const bad = await send(ntfy, { title: "T", body: "B", ok: true })
  expect(bad.ok).toBe(false)
  expect(bad.status).toBe(200)
  expect(bad.error).toBe("invalid json response")

  answer = () => new Response("OK", { status: 200, headers: { "content-type": "text/plain" } })
  const plain = await send({ type: "webhook", url: "https://example.com/hook" }, { title: "T", body: "B", ok: true })
  expect(plain.ok).toBe(true)

  answer = (url) => url.endsWith("/app/getAppAccessToken")
    ? Response.json({ access_token: "tok-badjson", expires_in: 7200 })
    : new Response("not json", { status: 200, headers: { "content-type": "text/plain" } })
  const qqBad = await send({ type: "qqbot", appId: "badj-1", appSecret: "sec", target: "U1", markdown: false }, { title: "T", body: "B", ok: true })
  expect(qqBad.ok).toBe(false)
  expect(qqBad.error).toBe("invalid json response")

  answer = () => new Response(JSON.stringify({ code: 40001 }), { status: 200, statusText: "OK", headers: { "content-type": "application/json" } })
  const biz = await send(ntfy, { title: "T", body: "B", ok: true })
  expect(biz.ok).toBe(false)
  expect(biz.error).toBe("code 40001")

  answer = () => new Response("", { status: 200 })
  const empty = await send(ntfy, { title: "T", body: "B", ok: true })
  expect(empty.ok).toBe(true)
  expect(empty.status).toBe(200)

  answer = () => Response.json({ code: "0" })
  expect((await send(ntfy, { title: "T", body: "B", ok: true })).ok).toBe(true)
  answer = () => Response.json({ code: "200" })
  expect((await send(ntfy, { title: "T", body: "B", ok: true })).ok).toBe(true)
})

test("qqbot only falls back from Markdown on explicit markdown errors and preserves both errors", async () => {
  resetChannels()
  const sends = []
  answer = (url, init) => {
    if (url.endsWith("/app/getAppAccessToken")) return Response.json({ access_token: "tok-md-fb", expires_in: 7200 })
    sends.push(JSON.parse(init.body))
    if (sends.length === 1) return new Response(JSON.stringify({ message: "rate limited" }), { status: 429 })
    if (sends.length === 2) return new Response(JSON.stringify({ message: "server error" }), { status: 500 })
    if (sends.length === 3) return new Response(JSON.stringify({ code: 40054008, message: "markdown not allowed" }), { status: 400 })
    if (sends.length === 4) return new Response(JSON.stringify({ message: "plain denied" }), { status: 400 })
    return Response.json({ id: "ok" })
  }
  const c = { type: "qqbot", appId: "md-fallback-1", appSecret: "sec", target: "U1" }
  const msg = { title: "T", body: "B", ok: true }

  const r429 = await send(c, msg)
  expect(r429.ok).toBe(false)
  expect(sends).toHaveLength(1)

  const r500 = await send(c, msg)
  expect(r500.ok).toBe(false)
  expect(sends).toHaveLength(2)

  const r400 = await send(c, msg)
  expect(r400.ok).toBe(false)
  expect(sends).toHaveLength(4)
  expect(r400.error).toContain("markdown:")
  expect(r400.error).toContain("plain:")
  expect(r400.error).toContain("markdown not allowed")
  expect(r400.error).toContain("plain denied")

  const ok = await send(c, msg)
  expect(ok.ok).toBe(true)
  expect(sends).toHaveLength(5)
})

test("qrConnect throws after maxConsecutiveErrors poll failures", async () => {
  let polls = 0
  answer = (url) => {
    if (url.endsWith("/lite/create_bind_task")) return Response.json({ retcode: 0, data: { task_id: "err-task" } })
    if (url.endsWith("/lite/poll_bind_result")) {
      polls++
      return new Response(JSON.stringify({ retcode: 1, msg: "boom" }), { status: 500 })
    }
    return Response.json({ ok: true })
  }
  let errors = 0
  await expect(qrConnect({
    pollMs: 1,
    maxPollMs: 1,
    maxConsecutiveErrors: 3,
    onError: () => { errors++ },
  })).rejects.toThrow("HTTP 500")
  expect(errors).toBe(3)
  expect(polls).toBe(3)
})

test("qrConnect throws after too many expired bind tasks", async () => {
  let seq = 0, expired = 0
  answer = (url) => {
    if (url.endsWith("/lite/create_bind_task")) {
      seq++
      return Response.json({ retcode: 0, data: { task_id: `exp-${seq}` } })
    }
    if (url.endsWith("/lite/poll_bind_result")) {
      return Response.json({ retcode: 0, data: { status: BindStatus.EXPIRED } })
    }
    return Response.json({ ok: true })
  }
  await expect(qrConnect({
    pollMs: 1,
    maxExpiredRefreshes: 2,
    onExpired: () => { expired++ },
  })).rejects.toThrow("expired too many times")
  expect(expired).toBe(2)
  expect(seq).toBe(3)
})

test("clipReply does not split emoji surrogate pairs", () => {
  const text = "abc😀def"
  const cut = message({ agent: "claude", cwd: "" }, 60_000, true, text, options({ includeText: true, maxTextLength: 4, lang: "zh" }))
  const clipped = cut.body.split("\n").pop()
  expect(clipped).toBe("abc…")
  const last = clipped.charCodeAt(clipped.length - 2)
  expect(last >= 0xd800 && last <= 0xdbff).toBe(false)

  const full = message({ agent: "claude", cwd: "" }, 60_000, true, text, options({ includeText: true, maxTextLength: 5, lang: "zh" }))
  expect(full.body.split("\n").pop()).toBe("abc😀…")
})

test("qqbot caches short-TTL tokens and send() passes redirect: error when noRedirect is set", async () => {
  resetChannels()
  let tokenCount = 0
  let lastRedirect
  answer = (url, init) => {
    lastRedirect = init?.redirect
    if (url.endsWith("/app/getAppAccessToken")) {
      tokenCount++
      return Response.json({ access_token: `short-${tokenCount}`, expires_in: 30 })
    }
    return Response.json({ id: "ok" })
  }
  const c = { type: "qqbot", appId: "short-ttl", appSecret: "sec", target: "U1", markdown: false }
  expect((await send(c, { title: "T", body: "B", ok: true })).ok).toBe(true)
  expect(lastRedirect).toBe("error")
  expect((await send(c, { title: "T", body: "B", ok: true })).ok).toBe(true)
  expect(tokenCount).toBe(1)

  lastRedirect = undefined
  expect((await send(ntfy, { title: "T", body: "B", ok: true }, { noRedirect: true })).ok).toBe(true)
  expect(lastRedirect).toBe("error")
})

test("service.mjs rejects cross-site GET /, spoofed X-Forwarded-Host, and NAT64/6to4 SSRF", async () => {
  resetServiceTasks()
  setResolveHostForTest(async () => [{ address: "93.184.216.34", family: 4 }])
  const call = async (method, url, body, headers = {}) => {
    let status = 0, outHeaders = {}, raw = ""
    const chunks = body != null ? [Buffer.from(JSON.stringify(body))] : []
    const req = {
      method, url, headers,
      pause() {},
      on(ev, fn) {
        if (ev === "data") for (const c of chunks) fn(c)
        if (ev === "end") fn()
      },
    }
    const res = {
      writeHead(s, h = {}) { status = s; outHeaders = h },
      end(b) { raw = String(b || "") },
    }
    await handleRequest(req, res)
    return { status, headers: outHeaders, raw }
  }

  const badGet = await call("GET", "/", null, { origin: "https://evil.com" })
  expect(badGet.status).toBe(403)
  expect(badGet.raw).not.toContain("notify-token")

  const spoof = await call("GET", "/health", null, {
    host: "127.0.0.1:18427",
    "x-forwarded-host": "evil.com, magpie.example.com",
    origin: "https://evil.com",
  })
  expect(spoof.status).toBe(403)

  const page = await call("GET", "/", null, { host: "127.0.0.1:18427" })
  const token = page.raw.match(/name="notify-token" content="([^"]+)"/)?.[1]
  expect(token).toBeDefined()

  const nat64 = await call("POST", "/test", { token, channel: { type: "webhook", url: "http://[64:ff9b::127.0.0.1]/" } })
  expect(nat64.status).toBe(400)
  const sixToFour = await call("POST", "/test", { token, channel: { type: "webhook", url: "http://[2002:7f00:1::]/" } })
  expect(sixToFour.status).toBe(400)

  resetServiceTasks()
})

test("clipReply handles tilde/indented fences and cuts right after a closing fence", () => {
  const tilde = "~~~py\nprint(1)\nprint(2)\n~~~"
  const c1 = message({ agent: "claude", cwd: "" }, 60_000, true, tilde, options({ includeText: true, maxTextLength: 14, lang: "zh" }))
  expect(c1.body.endsWith("\n~~~")).toBe(true)

  const indented = "  ```js\n  const x = 1\n  const y = 2\n  ```"
  const c2 = message({ agent: "claude", cwd: "" }, 60_000, true, indented, options({ includeText: true, maxTextLength: 18, lang: "zh" }))
  expect(c2.body.endsWith("\n```")).toBe(true)

  const closed = "```js\na\n```\nmore text"
  const c3 = message({ agent: "claude", cwd: "" }, 60_000, true, closed, options({ includeText: true, maxTextLength: 11, lang: "zh" }))
  expect(c3.body.endsWith("```\n…")).toBe(true)
})
