import assert from "node:assert/strict"
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, basename } from "node:path"
import KeyruoPlugin, { _internal } from "../index.mjs"
import { handoffPath } from "../handoff.mjs"

const directory = mkdtempSync(join(tmpdir(), "keyruo-handoff-"))
const originalFetch = globalThis.fetch
const sent = []
let failure
const completion = { type: "response.completed", response: { id: "resp_mock", status: "completed", output: [] } }
const long = "中文长文本".repeat(60_000)
const prior = (n, native) => [
  { role: "developer", content: "instructions" },
  { role: "user", content: "first task" },
  ...Array.from({ length: n }, (_, i) => native ? [
    { type: "reasoning", id: `rs_${i}`, encrypted_content: `opaque_${i}` },
    { type: "function_call", call_id: `ca_${i}`, name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: `ca_${i}`, output: "ok" },
  ] : [{ role: "assistant", content: `reply ${i}` }]).flat(),
  { role: "user", content: long },
]
const hints = input => input.filter(x => x?.role === "developer" && x.content?.[0]?.text?.startsWith("[keyruo 交接提醒]"))
globalThis.fetch = async (url, init) => {
  if (url.endsWith("/v1/usage")) return Response.json({ balance: 1.25, usage: { today: { requests: 2 } } })
  sent.push({ body: JSON.parse(init.body), headers: new Headers(init.headers) })
  if (failure) return Response.json({ error: failure }, { status: 400 })
  return new Response(`data: ${JSON.stringify(completion)}\n\n`, { headers: { "content-type": "text/event-stream" } })
}

try {
  const plugin = await KeyruoPlugin({}, { apiKey: "offline", handoffDirectory: directory })
  const loader = await plugin.auth.loader(async () => null)
  assert.equal((await plugin.auth.usage(null)).windows[0].balance, 1.25)
  const header = new Headers({ "x-keyruo-session": "session-1" })
  const call = (native, n, headers = header, extra = {}, via = loader) => via.fetch(
    native ? "https://mock.invalid/v1/responses" : "https://mock.invalid/v1/chat/completions",
    { headers, body: JSON.stringify({ model: "gpt-6.3-astra", stream: false, [native ? "input" : "messages"]: prior(n, native), ...extra }) },
  )
  const path = handoffPath({}, header, [], directory)
  for (const native of [true, false]) {
    const a = await call(native, 88)
    assert.equal(a.status, 200)
    assert.ok(native ? (await a.json()).id === "resp_mock" : (await a.json()).choices.length === 1)
    assert.equal(hints(sent.at(-1).body.input).length, 0)
    const b = await call(native, 89)
    await b.json()
    const firstHint = hints(sent.at(-1).body.input)[0].content[0].text
    assert.ok(firstHint.includes(basename(path)))
    assert.match(firstHint, /第 90 轮.+105 轮/)
    await (await call(native, 94)).json()
    const count = input => input.filter(i => native ? i.type === "reasoning" : i.role === "assistant").length
    assert.equal(count(sent.at(-1).body.input), 94)
    const tools = native ? [{ type: "web_search" }] : []
    const format = { format: { type: "json_object" } }
    await (await call(native, 95, header, { tools, text: format, prompt_cache_key: "keep-this" })).json()
    const { body, headers } = sent.at(-1)
    assert.equal(count(body.input), 80)
    assert.equal(body.input[1].content?.[0]?.text ?? body.input[1].content, "first task")
    assert.equal(body.input.at(-2).content?.[0]?.text ?? body.input.at(-2).content, long)
    assert.equal(hints(body.input).length, 1)
    assert.equal(body.prompt_cache_key, "keep-this")
    assert.equal(headers.get("session_id"), "session-1")
    if (native) {
      assert.deepEqual(body.tools, tools)
      assert.deepEqual(body.text, format)
      assert.equal(body.input.find(i => i.type === "reasoning").encrypted_content, "opaque_15")
      const ids = new Set(body.input.filter(i => i.type === "function_call").map(i => i.call_id))
      assert.equal(ids.size, 80)
      assert.ok(body.input.filter(i => i.type === "function_call_output").every(i => ids.has(i.call_id)))
    }
    await (await call(native, 0)).json()
    assert.equal(hints(sent.at(-1).body.input).length, 0)
  }
  for (const native of [true, false]) {
    const groups = Array.from({ length: 48 }, (_, i) => {
      const ids = [`a${i}`, `b${i}`]
      return native ? [
        { type: 'reasoning', id: `r${i}` },
        ...ids.map(call_id => ({ type: 'function_call', name: 'read', arguments: '{}', call_id })),
        ...ids.map(call_id => ({ type: 'function_call_output', call_id, output: 'ok' })),
      ] : [
        { role: 'assistant', content: null, tool_calls: ids.map(id => ({ id, type: 'function', function: { name: 'read', arguments: '{}' } })) },
        ...ids.map(tool_call_id => ({ role: 'tool', tool_call_id, content: 'ok' })),
      ]
    })
    for (const n of [44, 45, 47, 48]) {
      const history = [{ role: 'user', content: 'task' }, ...groups.slice(0,n).flat()]
      await (await call(native, 0, header, { [native ? 'input' : 'messages']: history })).json()
      const input = sent.at(-1).body.input
      assert.equal(hints(input).length, Number(n >= 45))
      const ids = input.filter(x => x.type === 'function_call').map(x => x.call_id)
      assert.equal(ids.length, n === 48 ? 80 : n * 2)
      assert.deepEqual(input.filter(x => x.type === 'function_call_output').map(x => x.call_id), ids)
    }
    const mixed = groups.flat()
    if (native) mixed.splice(1, 0, { role: 'assistant', content: 'text' })
    else mixed[0].content = 'text'
    const result = _internal.trimHistory(mixed, { enabled: true, triggerTurns: 95, keepTurns: 79 })
    assert.equal(result.before, 97)
    assert.equal(result.after, 78)
  }
  console.log('ok parallel accounting')
  writeFileSync(path, "")
  await (await call(true, 95)).json()
  assert.equal(hints(sent.at(-1).body.input).length, 1)
  writeFileSync(path, "mock handoff")
  await (await call(true, 95)).json()
  assert.equal(hints(sent.at(-1).body.input).length, 0)
  const old = new Date(Date.now() - 11 * 60_000)
  utimesSync(path, old, old)
  await (await call(true, 95)).json()
  assert.equal(hints(sent.at(-1).body.input).length, 1)
  assert.notEqual(handoffPath({}, new Headers({ "x-session-id": "other" }), [], directory), path)
  assert.equal(handoffPath({}, new Headers(), prior(89, true), directory), handoffPath({}, new Headers(), prior(105, true), directory))

  await (await call(true, 95, header, { previous_response_id: "resp_keep" })).json()
  assert.equal(sent.at(-1).body.previous_response_id, "resp_keep")
  assert.equal(sent.at(-1).body.input.filter(i => i.type === "reasoning").length, 95)
  const disabled = await KeyruoPlugin({}, { apiKey: "offline", handoffDirectory: directory, sessionTrim: { enabled: false } })
  await (await call(false, 105, header, {}, await disabled.auth.loader(async () => null))).json()
  assert.equal(sent.at(-1).body.input.filter(i => i.role === "assistant").length, 105)
  assert.equal(hints(sent.at(-1).body.input).length, 1)
  assert.equal(_internal.trimOptions({ sessionTrim: { triggerTurns: 104 } }).triggerTurns, 104)
  assert.equal(_internal.trimOptions({ sessionTrim: { triggerTurns: 105 } }).triggerTurns, 95)

  failure = { code: "session_turn_limit_exceeded", message: "This conversation has reached 105 model turns." }
  const beforeFailure = sent.length
  const response = await call(true, 105)
  const { error } = await response.json()
  assert.equal(response.status, 400)
  assert.equal(error.code, failure.code)
  assert.ok(error.message.startsWith(failure.message) && error.message.includes(basename(path)))
  assert.equal(sent.length, beforeFailure + 1)
  failure = { message: "unrelated bad request" }
  assert.equal((await (await call(false, 105)).json()).error.message, failure.message)
  console.log("ok integrated 90/95/105, long text, native/Chat, pairing, cooldown and refusal")
} finally {
  globalThis.fetch = originalFetch
  rmSync(directory, { recursive: true, force: true })
}
