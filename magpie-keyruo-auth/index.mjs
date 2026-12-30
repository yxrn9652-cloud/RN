// magpie-keyruo-auth — keyruo (api.keyruo.com) GPT provider plugin for magpie / OpenCode
//
// 上游门禁（2026-12-29 实测）：
//   - POST /v1/chat/completions 已停用（400 chat_completions_disabled）
//   - POST /v1/responses 非流式 → 400 Upstream request failed；stream:true → 200
//   - 普通客户端 → 403 client_not_allowed「仅支持最新官方交互式编程客户端」；
//     带 Codex CLI 身份头（User-Agent codex_cli_rs/<ver> + originator）放行
//   - GET /v1/models → GPT Key 返回 gpt-6.1-sol / gpt-6.3-astra
//
// 插件把 magpie 网关收到的 OpenAI Chat 请求翻成 Responses 流式请求，
// 带上 Codex CLI 客户端头，再把上游 Responses SSE 事件翻回
// OpenAI chat.completion.chunk。翻译层改自同作者的 magpie-pirten-auth。
//
// 单账号自用：只使用你自己保存的 API Key，不轮换账号、不转售。
// 注意：本站 Claude 模型走另一把 Key + Claude Code 身份 + Messages 协议，
// 且 2026-12-29 实测上游账号池为空（503 No available accounts），
// 本插件只暴露 GPT 模型；Claude 池恢复后再单独加。

import { isAbsolute } from "node:path"
import { HANDOFF_AT, SESSION_TURN_LIMIT, handoffPath, prepareHandoff, turnLimitNotice } from "./handoff.mjs"

const PROVIDER = "keyruo"
const PROVIDER_NAME = "keyruo"
const API_ORIGIN = "https://api.keyruo.com"
const RESPONSES_PATH = "/v1/responses"
const MODELS_PATH = "/v1/models"
const NPM = "@ai-sdk/openai" // Responses 原生协议，网关负责把各 agent 的 API 翻成 Responses

// 上游认可的编程客户端身份。版本跟本机 Codex 对齐；被拒时先升这里。
const CODEX_UA = "codex_cli_rs/0.164.0 (Ubuntu 24.4.0; x86_64) unknown"
const CODEX_ORIGINATOR = "codex_cli_rs"

const FALLBACK_MODELS = {
  "gpt-6.3-astra": { name: "GPT-6.3 Astra (keyruo)" },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol (keyruo)" },
}

// 显示用能力上限；上游模型列表不返回 context/output 数值，
// 这里只影响 magpie 给 agent 展示的预算，不影响上游真实限额。
const DEFAULT_LIMIT = { context: 1_000_000, output: 32_768 }

const REASONING_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max", "none"])

// store:false 时 Responses 续链需要原样回放 reasoning 项（含 encrypted_content）。
// 复用 reasoning_details 加密块作无损信封，标记防止把别的供应商的项误当 keyruo 的。
const REASONING_REPLAY_FORMAT = "keyruo.responses.reasoning.v1"

function reasoningReplayDetail(item) {
  if (!item || typeof item !== "object" || Array.isArray(item) || item.type !== "reasoning") return undefined
  if (typeof item.id !== "string" || !item.id || typeof item.encrypted_content !== "string" || !item.encrypted_content) return undefined
  return { type: "reasoning.encrypted", id: item.id, format: REASONING_REPLAY_FORMAT, data: JSON.stringify(item) }
}

function replayReasoningItem(detail) {
  if (!detail || typeof detail !== "object" || detail.type !== "reasoning.encrypted") return undefined
  if (detail.format !== REASONING_REPLAY_FORMAT || typeof detail.data !== "string" || typeof detail.id !== "string" || !detail.id) return undefined
  let item
  try { item = JSON.parse(detail.data) } catch { return undefined }
  if (!item || typeof item !== "object" || Array.isArray(item) || item.type !== "reasoning") return undefined
  if (typeof item.id !== "string" || !item.id || typeof item.encrypted_content !== "string" || !item.encrypted_content) return undefined
  if (detail.id !== item.id) return undefined
  return item
}

function authKey(auth) {
  return (auth && (auth.key || auth.access)) || ""
}

function authFor(getAuth, fallbackKey) {
  return getAuth().then((a) => authKey(a) || fallbackKey || "").catch(() => fallbackKey || "")
}

function errorResponse(status, text, code, getHandoffPath) {
  let message = text
  let type = code
  try {
    const j = JSON.parse(text)
    message = j?.error?.message || j?.message || j?.error || j?.code || text
    type = type || j?.error?.code || j?.error?.type || j?.code
  } catch {}
  const limited = status === 400 && (type === "session_turn_limit_exceeded" || /当前会话模型已回复\s*105\s*轮，达到上限|This conversation has reached 105 model turns/i.test(String(message)))
  const notice = limited && getHandoffPath ? `\n[keyruo] ${turnLimitNotice(getHandoffPath())}` : ""
  return new Response(
    JSON.stringify({ error: { message: String(message).slice(0, 2000) + notice, type: type || "keyruo_error", code: type || null } }),
    { status, headers: { "content-type": "application/json" } },
  )
}

// ───────────────────────────── 请求：Chat → Responses ─────────────────────────────

function contentToParts(content) {
  if (typeof content === "string") return content ? [{ type: "input_text", text: content }] : []
  if (!Array.isArray(content)) return []
  const parts = []
  for (const p of content) {
    if (!p) continue
    if (typeof p === "string") {
      if (p) parts.push({ type: "input_text", text: p })
      continue
    }
    if (p.type === "text" || p.type === "input_text" || p.type === "output_text") {
      if (p.text) parts.push({ type: "input_text", text: p.text })
    } else if (p.type === "image_url") {
      const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url
      if (url) parts.push({ type: "input_image", image_url: url })
    } else if (p.type === "input_image" && p.image_url) {
      parts.push({ type: "input_image", image_url: p.image_url })
    } else if (p.type === "image" && p.source?.url) {
      parts.push({ type: "input_image", image_url: p.source.url })
    }
  }
  return parts
}

function stringifyContent(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === "string" ? p : p?.text ?? (p?.type === "image_url" ? "[image]" : ""))).join("")
  }
  if (content == null) return ""
  return JSON.stringify(content)
}

function mapToolChoice(tc) {
  if (tc === undefined || tc === null) return undefined
  if (typeof tc === "string") return tc
  if (tc.type === "function") {
    const name = tc.function?.name || tc.name
    if (name) return { type: "function", name }
  }
  if (tc.type === "function_call" && tc.name) return { type: "function", name: tc.name }
  if (tc.type === "auto" || tc.type === "none" || tc.type === "required") return tc.type
  return undefined
}

const TOOL_OUTPUT_LIMIT = 96_000
function truncateToolOutput(text) {
  if (typeof text !== "string" || text.length <= TOOL_OUTPUT_LIMIT) return text
  const half = Math.floor(TOOL_OUTPUT_LIMIT / 2)
  return `${text.slice(0, half)}\n[keyruo 插件截断：工具输出共 ${text.length} 字符，中间省略 ${text.length - TOOL_OUTPUT_LIMIT} 字符]\n${text.slice(-half)}`
}

function buildResponsesBody(chat, opts = {}) {
  const avail = opts.available || Object.keys(FALLBACK_MODELS)
  const rawModel = String(chat?.model || "").trim()
  const bareModel = rawModel.includes("/") ? rawModel.slice(rawModel.lastIndexOf("/") + 1) : rawModel
  const upstreamModel = bareModel || avail[0] || "gpt-6.3-astra"

  const input = []
  const messages = Array.isArray(chat?.messages) ? chat.messages : []

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue
    const role = msg.role

    if (role === "system" || role === "developer") {
      const text = stringifyContent(msg.content)
      if (text) input.push({ role: "developer", content: [{ type: "input_text", text }] })
      continue
    }
    if (role === "tool" || role === "function") {
      const callId = msg.tool_call_id || msg.name || `call_${input.length}`
      input.push({ type: "function_call_output", call_id: callId, output: truncateToolOutput(stringifyContent(msg.content)) })
      continue
    }
    if (role === "assistant") {
      for (const detail of Array.isArray(msg.reasoning_details) ? msg.reasoning_details : []) {
        const item = replayReasoningItem(detail)
        if (item) input.push(item)
      }
      const parts = contentToParts(msg.content).map((p) => p.type === "input_text" ? { type: "output_text", text: p.text } : p)
      if (parts.length) input.push({ role: "assistant", content: parts })
      for (const call of msg.tool_calls || []) {
        const name = call?.function?.name || call?.name || ""
        if (!name) continue
        let args = call?.function?.arguments ?? call?.arguments ?? ""
        if (typeof args !== "string") args = JSON.stringify(args)
        input.push({ type: "function_call", call_id: call.id || `call_${input.length}`, name, arguments: args || "{}" })
      }
      continue
    }
    const parts = contentToParts(msg.content)
    if (parts.length) input.push({ role: "user", content: parts })
  }

  // stream:true 是本站硬要求（非流式上游直接 400）；include 拿续链 reasoning 签名。
  const out = { model: upstreamModel, input, stream: true, store: false, include: ["reasoning.encrypted_content"] }

  const tools = []
  for (const t of Array.isArray(chat?.tools) ? chat.tools : []) {
    if (!t) continue
    const fn = t.type === "function" ? (t.function && t.function.name ? t.function : t.name ? t : null) : null
    if (!fn) continue
    tools.push({
      type: "function",
      name: fn.name,
      ...(fn.description ? { description: fn.description } : {}),
      parameters: fn.parameters || { type: "object", properties: {} },
    })
  }
  if (tools.length) {
    out.tools = tools
    const tc = mapToolChoice(chat.tool_choice)
    if (tc !== undefined) out.tool_choice = tc
  }
  if (typeof chat?.parallel_tool_calls === "boolean") out.parallel_tool_calls = chat.parallel_tool_calls

  const maxOut = Number(chat?.max_completion_tokens ?? chat?.max_tokens ?? 0)
  if (Number.isFinite(maxOut) && maxOut > 0) out.max_output_tokens = Math.min(Math.max(1, Math.trunc(maxOut)), 128_000)
  if (typeof chat?.temperature === "number") out.temperature = chat.temperature
  if (typeof chat?.top_p === "number") out.top_p = chat.top_p
  if (typeof chat?.prompt_cache_key === "string" && chat.prompt_cache_key) out.prompt_cache_key = chat.prompt_cache_key
  else if (typeof opts.promptCacheKey === "string" && opts.promptCacheKey) out.prompt_cache_key = opts.promptCacheKey

  const rf = chat?.response_format
  if (rf?.type === "json_object") out.text = { format: { type: "json_object" } }
  else if (rf?.type === "json_schema" && rf.json_schema) {
    out.text = { format: { type: "json_schema", name: rf.json_schema.name || "response", schema: rf.json_schema.schema || {}, ...(rf.json_schema.strict !== undefined ? { strict: rf.json_schema.strict } : {}) } }
  }
  let effort = chat?.reasoning_effort ?? chat?.reasoning?.effort
  if (typeof effort === "string") effort = effort.trim().toLowerCase()
  if (effort === "off") effort = "none"
  if (typeof effort === "string" && REASONING_EFFORTS.has(effort)) {
    if (effort === "none") out.reasoning = { effort: "none" }
    else out.reasoning = { effort, summary: "auto" }
  }

  return { body: out, requestedModel: rawModel || upstreamModel, upstreamModel }
}

// ───────────────────────────── 响应：Responses SSE → Chat ─────────────────────────────

function nowSec() { return Math.floor(Date.now() / 1000) }

function newCompletionId() {
  return `chatcmpl-${globalThis.crypto?.randomUUID?.().replace(/-/g, "") || Math.random().toString(36).slice(2) + Date.now().toString(36)}`
}

function mapUsage(u) {
  if (!u) return undefined
  const prompt = Number(u.input_tokens ?? u.prompt_tokens ?? 0) || 0
  const completion = Number(u.output_tokens ?? u.completion_tokens ?? 0) || 0
  const cached = Number(u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0) || 0
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number(u.total_tokens ?? prompt + completion) || prompt + completion, ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}) }
}

function translateStream(upstreamBody, model, collect) {
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  let buffer = ""
  const completionId = newCompletionId()
  const created = nowSec()
  const collected = collect
    ? { text: "", reasoning: "", toolCalls: [], finishReason: "stop", usage: undefined, reasoningDetails: undefined, upstreamError: false }
    : null
  const items = new Map()
  let nextToolIndex = 0
  let finishReason = null
  let finished = false
  let reasoningDetailsEmitted = false
  let sawReasoning = false
  const replayItems = new Map()

  const noteReasoningItem = (item, outputIndex) => {
    if (!item || typeof item !== "object" || item.type !== "reasoning") return
    sawReasoning = true
    if (typeof item.id !== "string" || !item.id) return
    const prior = replayItems.get(item.id)
    if (Number.isInteger(outputIndex)) {
      for (const [id, entry] of replayItems) if (entry.index === outputIndex && id !== item.id) replayItems.delete(id)
    }
    const index = Number.isInteger(outputIndex) ? outputIndex : prior?.index ?? Math.max(-1, ...[...replayItems.values()].map((e) => e.index)) + 1
    if (typeof item.encrypted_content === "string" && item.encrypted_content) replayItems.set(item.id, { index, item })
    else if (!prior?.item.encrypted_content) replayItems.set(item.id, { index, item })
    else if (prior.index !== index) prior.index = index
  }

  return new ReadableStream({
    async start(controller) {
      const send = (s) => controller.enqueue(enc.encode(s))
      const chunk = (delta, fr, usage) => {
        const c = { id: completionId, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: fr ?? null }] }
        if (usage) c.usage = usage
        send(`data: ${JSON.stringify(c)}\n\n`)
      }
      const ensureItem = (id, outputIndex, kind) => {
        let st = items.get(id) || (outputIndex !== undefined ? items.get(`idx:${outputIndex}`) : undefined)
        if (!st) {
          st = { kind, toolIndex: undefined, argsEmitted: false, textEmitted: false, callId: "", name: "" }
          items.set(id, st)
          if (outputIndex !== undefined) items.set(`idx:${outputIndex}`, st)
        }
        return st
      }
      const emitToolStart = (st, callId, name) => {
        if (st.toolIndex !== undefined) return
        st.toolIndex = nextToolIndex++
        st.callId = callId || `call_${st.toolIndex}`
        st.name = name || ""
        chunk({ tool_calls: [{ index: st.toolIndex, id: st.callId, type: "function", function: { name: st.name, arguments: "" } }] })
        if (collected) collected.toolCalls[st.toolIndex] = { id: st.callId, type: "function", function: { name: st.name, arguments: "" } }
      }
      const emitText = (st, text) => {
        if (!text) return
        if (collected && st) collected.text += text
        if (st) st.textEmitted = true
        chunk({ content: text })
      }

      send(`data: ${JSON.stringify({ id: completionId, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })}\n\n`)

      const handleEvent = (ev) => {
        const type = ev?.type
        if (!type) return
        if (type === "response.created" || type === "response.in_progress" || type === "response.metadata") return

        if (type === "response.output_item.added") {
          const item = ev.item || {}
          const id = item.id || `idx:${ev.output_index}`
          if (item.type === "function_call") {
            const st = ensureItem(id, ev.output_index, "function_call")
            st.kind = "function_call"
            emitToolStart(st, item.call_id, item.name)
          } else if (item.type === "message") {
            ensureItem(id, ev.output_index, "message").kind = "message"
          } else if (item.type === "reasoning") {
            noteReasoningItem(item, ev.output_index)
            ensureItem(id, ev.output_index, "reasoning").kind = "reasoning"
          }
          return
        }
        if (type === "response.output_text.delta" || type === "response.refusal.delta") {
          emitText(ensureItem(ev.item_id || `idx:${ev.output_index}`, ev.output_index, "message"), ev.delta || "")
          return
        }
        if (type === "response.output_text.done") {
          const st = ensureItem(ev.item_id || `idx:${ev.output_index}`, ev.output_index, "message")
          if (!st.textEmitted && ev.text) emitText(st, ev.text)
          return
        }
        if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
          const d = ev.delta || ""
          if (!d) return
          sawReasoning = true
          ensureItem(ev.item_id || `idx:${ev.output_index}`, ev.output_index, "reasoning")
          if (collected) collected.reasoning += d
          chunk({ reasoning_content: d })
          return
        }
        if (type === "response.function_call_arguments.delta") {
          const st = ensureItem(ev.item_id || `idx:${ev.output_index}`, ev.output_index, "function_call")
          if (st.toolIndex === undefined) emitToolStart(st, st.callId, st.name)
          const d = ev.delta || ""
          if (!d) return
          st.argsEmitted = true
          if (collected?.toolCalls[st.toolIndex]) collected.toolCalls[st.toolIndex].function.arguments += d
          chunk({ tool_calls: [{ index: st.toolIndex, function: { arguments: d } }] })
          return
        }
        if (type === "response.function_call_arguments.done") {
          const st = ensureItem(ev.item_id || `idx:${ev.output_index}`, ev.output_index, "function_call")
          if (st.toolIndex === undefined) emitToolStart(st, st.callId, st.name)
          if (!st.argsEmitted && typeof ev.arguments === "string" && ev.arguments) {
            st.argsEmitted = true
            if (collected?.toolCalls[st.toolIndex]) collected.toolCalls[st.toolIndex].function.arguments += ev.arguments
            chunk({ tool_calls: [{ index: st.toolIndex, function: { arguments: ev.arguments } }] })
          }
          return
        }
        if (type === "response.output_item.done") {
          const item = ev.item || {}
          const st = ensureItem(item.id || `idx:${ev.output_index}`, ev.output_index, item.type)
          if (item.type === "reasoning") noteReasoningItem(item, ev.output_index)
          if (item.type === "function_call") {
            if (st.toolIndex === undefined) emitToolStart(st, item.call_id, item.name)
            if (!st.argsEmitted && typeof item.arguments === "string" && item.arguments) {
              st.argsEmitted = true
              if (collected?.toolCalls[st.toolIndex]) collected.toolCalls[st.toolIndex].function.arguments += item.arguments
              chunk({ tool_calls: [{ index: st.toolIndex, function: { arguments: item.arguments } }] })
            }
          } else if (item.type === "message") {
            const text = Array.isArray(item.content) ? item.content.filter((p) => p?.type === "output_text").map((p) => p.text || "").join("") : ""
            if (!st.textEmitted && text) emitText(st, text)
          }
          return
        }
        if (type === "response.completed" || type === "response.incomplete") {
          const r = ev.response || {}
          finished = true
          const usage = mapUsage(r.usage)
          if (collected) collected.usage = usage
          if (type === "response.completed" && (!r.status || r.status === "completed")) {
            if (Array.isArray(r.output)) r.output.forEach((item, index) => noteReasoningItem(item, index))
            const details = [...replayItems.values()].sort((a, b) => a.index - b.index).map((e) => reasoningReplayDetail(e.item)).filter(Boolean)
            if (details.length && !reasoningDetailsEmitted) {
              reasoningDetailsEmitted = true
              if (collected) collected.reasoningDetails = details
              chunk({ reasoning_details: details })
            }
          }
          let fr = "stop"
          if (nextToolIndex > 0) fr = "tool_calls"
          else if (type === "response.incomplete" || r.status === "incomplete") fr = "length"
          finishReason = fr
          if (collected) collected.finishReason = fr
          chunk({}, fr, usage)
          return
        }
        if (type === "response.failed" || type === "error") {
          finished = true
          if (collected) collected.upstreamError = true
          const err = ev.response?.error || ev.error || ev.message || { message: "upstream response failed" }
          const msg = typeof err === "string" ? err : err.message || JSON.stringify(err)
          finishReason = "stop"
          if (collected) collected.finishReason = "stop"
          chunk({ content: `\n[keyruo error: ${msg}]` })
          chunk({}, "stop", mapUsage(ev.response?.usage))
        }
      }

      const processRaw = (rawEvent) => {
        for (const line of rawEvent.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue
          const data = line.slice(5).trim()
          if (!data || data === "[DONE]") continue
          let ev
          try { ev = JSON.parse(data) } catch { continue }
          try { handleEvent(ev) } catch {}
        }
      }

      try {
        const reader = upstreamBody.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += dec.decode(value, { stream: true })
          let sep
          while ((sep = buffer.search(/\r?\n\r?\n/)) >= 0) {
            const rawEvent = buffer.slice(0, sep)
            buffer = buffer.slice(sep + buffer.slice(sep).match(/^\r?\n\r?\n/)[0].length)
            processRaw(rawEvent)
          }
        }
        if (buffer.trim()) processRaw(buffer)
      } catch (err) {
        if (!finished) {
          chunk({ content: `\n[keyruo stream error: ${err?.message || err}]` })
          chunk({}, "stop")
        }
      }

      if (!finished) chunk({}, finishReason || "stop", collected?.usage)
      send("data: [DONE]\n\n")
      if (collected && collect?.resolve) collect.resolve(collected)
      controller.close()
    },
  })
}

async function collectCompletion(upstreamBody, model) {
  let resolve
  const done = new Promise((r) => { resolve = r })
  const stream = translateStream(upstreamBody, model, { resolve })
  const reader = stream.getReader()
  for (;;) {
    const { done: rdone } = await reader.read()
    if (rdone) break
  }
  const c = await done
  const message = { role: "assistant", content: c.text || null }
  if (c.reasoning) message.reasoning_content = c.reasoning
  if (c.reasoningDetails?.length) message.reasoning_details = c.reasoningDetails
  if (c.toolCalls.length) {
    message.tool_calls = c.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.function.name, arguments: t.function.arguments || "{}" } }))
  }
  if (!message.content && !message.tool_calls) message.content = ""
  return new Response(
    JSON.stringify({
      id: newCompletionId(),
      object: "chat.completion",
      created: nowSec(),
      model,
      choices: [{ index: 0, message, finish_reason: c.finishReason || "stop" }],
      usage: c.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

// ───────────────────────────── 上游调用 ─────────────────────────────

async function upstreamFetch(path, { key, method = "POST", body, stream = false, signal, origin = API_ORIGIN, sessionId: givenSession }) {
  const sessionId = givenSession || globalThis.crypto?.randomUUID?.() || `${Date.now()}`
  const headers = {
    Authorization: `Bearer ${key}`,
    "User-Agent": CODEX_UA,
    originator: CODEX_ORIGINATOR,
    "OpenAI-Beta": "responses=experimental",
    session_id: sessionId,
    "x-client-request-id": sessionId,
    Accept: stream ? "text/event-stream" : "application/json",
  }
  if (body !== undefined) headers["Content-Type"] = "application/json"
  return fetch(`${origin}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
    redirect: "error",
  })
}

async function fetchLiveModels(key, signal, origin = API_ORIGIN) {
  if (!key) return null
  try {
    const res = await upstreamFetch(MODELS_PATH, { key, method: "GET", signal, origin })
    if (!res.ok) return null
    const j = await res.json().catch(() => null)
    const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : []
    const out = {}
    for (const m of list) {
      const id = typeof m === "string" ? m : m?.id
      // 只暴露 GPT：Claude 模型走另一协议/身份，本插件调不了，列出来只会误导。
      if (!id || !String(id).startsWith("gpt-")) continue
      out[id] = { name: FALLBACK_MODELS[id]?.name || (typeof m === "object" && (m.display_name || m.name)) || id }
    }
    return Object.keys(out).length ? out : null
  } catch {
    return null
  }
}

function modelEntry(provider, id, meta) {
  return {
    id,
    providerID: provider?.id || PROVIDER,
    name: meta?.name || id,
    api: { id, url: `${API_ORIGIN}/v1`, npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: DEFAULT_LIMIT.context, output: DEFAULT_LIMIT.output },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, image: true, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: reasoningVariants(),
    free: false,
    searchTool: true,
  }
}

function reasoningVariants() {
  return { low: {}, medium: {}, high: {}, xhigh: {}, max: {} }
}

function configModels() {
  return Object.fromEntries(
    Object.entries(FALLBACK_MODELS).map(([id, m]) => [
      id,
      {
        name: m.name,
        limit: { context: DEFAULT_LIMIT.context, output: DEFAULT_LIMIT.output },
        tool_call: true,
        reasoning: true,
        variants: reasoningVariants(),
        temperature: true,
        attachment: true,
        modalities: { input: ["text", "image"], output: ["text"] },
      },
    ]),
  )
}


// 上游 429/503/502 在流开始前有限重试（尊重 retry-after，封顶 30 秒，最多 2 次）。
async function upstreamWithRetry(path, opts) {
  let res
  for (let attempt = 0; ; attempt++) {
    res = await upstreamFetch(path, opts)
    if (res.ok || ![429, 502, 503].includes(res.status) || attempt >= 2) return res
    const hint = Number(res.headers.get("retry-after"))
    const waitMs = Math.min(Number.isFinite(hint) && hint > 0 ? hint * 1000 : 2000 * (attempt + 1), 30_000)
    await res.body?.cancel().catch(() => {})
    const cancelled = await new Promise((r) => {
      const t = setTimeout(() => r(false), waitMs)
      opts.signal?.addEventListener("abort", () => { clearTimeout(t); r(true) }, { once: true })
    })
    if (cancelled) return res
  }
}

// 非流式 Responses 请求：上游只接受 stream:true，收完整条 SSE 取终态 response 对象。
async function collectResponsesJson(upstreamBody) {
  const dec = new TextDecoder()
  let buffer = ""
  let final = null
  let failure = null
  const processRaw = (rawEvent) => {
    for (const line of rawEvent.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (!data || data === "[DONE]") continue
      let ev
      try { ev = JSON.parse(data) } catch { continue }
      if (ev.type === "response.completed" || ev.type === "response.incomplete") final = ev.response
      else if (ev.type === "response.failed" || ev.type === "error") failure = ev.response?.error || ev.error || ev.message
      else if (ev.type === "response.created" && !final) final = ev.response
    }
  }
  const reader = upstreamBody.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += dec.decode(value, { stream: true })
    let sep
    while ((sep = buffer.search(/\r?\n\r?\n/)) >= 0) {
      const rawEvent = buffer.slice(0, sep)
      buffer = buffer.slice(sep + buffer.slice(sep).match(/^\r?\n\r?\n/)[0].length)
      processRaw(rawEvent)
    }
  }
  if (buffer.trim()) processRaw(buffer)
  if (failure && !final?.output?.length) {
    const msg = typeof failure === "string" ? failure : failure.message || JSON.stringify(failure)
    return errorResponse(502, `keyruo 上游失败：${msg}`, "upstream_error")
  }
  if (!final) return errorResponse(502, "keyruo 上游流提前结束且无终态", "upstream_bad_response")
  return new Response(JSON.stringify(final), { status: 200, headers: { "content-type": "application/json" } })
}

function signInHeader(status, text) {
  // 分组权限被收回 / Key 失效：标记账号需重新登录，而不是当普通 403 放过。
  if ((status === 403 && /GROUP_NOT_ALLOWED|group/i.test(text)) || status === 401) return { "x-magpie-sign-in": "expired" }
  return {}
}


// ───────────────── 会话轮次裁剪（上游单会话 105 次模型回复上限）─────────────────
// 6.3a 顾问方案：95 轮触发、裁至最近 80 轮，保留 system/developer 与第一条
// user，按工具调用依赖完整性裁剪，旧历史直接省略不造伪摘要，只改发往上游的副本。
const TRIM_DEFAULTS = { enabled: true, triggerTurns: 95, keepTurns: 80, preserveFirstUser: true }

function trimOptions(options) {
  const o = { ...TRIM_DEFAULTS, ...(options?.sessionTrim ?? {}) }
  if (![o.keepTurns, o.triggerTurns].every(Number.isInteger) || !(o.keepTurns >= 1 && o.keepTurns < o.triggerTurns && o.triggerTurns < SESSION_TURN_LIMIT)) return { ...TRIM_DEFAULTS, enabled: o.enabled }
  return o
}

const isDirective = (it) => it && (it.role === "system" || it.role === "developer")
const callKinds = new Set(["function_call", "custom_tool_call", "web_search_call", "file_search_call", "code_interpreter_call", "image_generation_call", "computer_call", "mcp_call", "mcp_list_tools", "mcp_approval_request", "local_shell_call", "shell_call", "apply_patch_call"])

// 每个出站 assistant 消息和 function_call 各占一轮。同组共用起点，避免拆开推理和并行调用。
function turnStarts(items) {
  const starts = []
  let group = null
  let start = 0
  let counted = false
  for (const [i, item] of items.entries()) {
    const newGroup = () => {
      start = i
      counted = false
      starts.push(i) // 预留首轮，单独推理或其他内置工具沿用原估算
    }
    if (item?.type === "reasoning") {
      if (group !== "reasoning") newGroup()
      group = "reasoning"
    } else if (item?.role === "assistant") {
      if (group !== "reasoning") newGroup()
      const calls = Array.isArray(item.tool_calls) ? item.tool_calls.filter(c => c?.function?.name || c?.name).length : 0
      const weight = calls + Number(calls === 0 || contentToParts(item.content).length > 0)
      for (let n = 1; n < weight; n++) starts.push(start)
      counted = true
      group = "message"
    } else if (callKinds.has(item?.type)) {
      if (group === null) newGroup()
      if (item.type === "function_call") {
        if (counted) starts.push(start)
        counted = true
      }
      group = "calls"
    } else {
      group = null
    }
  }
  return starts
}

// 通用裁剪：items 为 Responses input 或 Chat messages。
// 返回 { items, before, after } 或 null（未触发/无法安全裁剪时原样）。
function trimHistory(items, opts) {
  if (!opts.enabled || !Array.isArray(items)) return null
  const starts = turnStarts(items)
  const before = starts.length
  if (before < opts.triggerTurns) return null

  const firstUserIdx = opts.preserveFirstUser ? items.findIndex((it) => it?.role === "user") : -1
  let pos = before - opts.keepTurns
  // 窗口落入同一组中间时跳到下一整组；不能丢掉唯一的最新组。
  while (pos < before && starts[pos] === starts[pos - 1]) pos++
  if (pos === before) return null
  let cut = starts[pos]
  // 保留这组回复对应的用户消息，不把保留窗口无故切在问答中间。
  if (items[cut - 1]?.role === "user") cut--
  // 安全切点：窗口内若有 function_call_output/tool，其 call 必须也在窗口内；
  // 否则把切点后移到该孤立结果之后（宁可少保留）。
  const callIdsIn = (from) => {
    const ids = new Set()
    for (let i = from; i < items.length; i++) {
      const it = items[i]
      if (callKinds.has(it?.type) && it.call_id) ids.add(it.call_id)
      if (Array.isArray(it?.tool_calls)) for (const tc of it.tool_calls) if (tc.id) ids.add(tc.id)
    }
    return ids
  }
  for (;;) {
    const ids = callIdsIn(cut)
    let orphanAt = -1
    for (let i = cut; i < items.length; i++) {
      const it = items[i]
      const need = (it?.type?.endsWith?.("_call_output") || it?.type === "mcp_approval_response")
        ? it.call_id ?? it.approval_request_id : it?.role === "tool" ? it.tool_call_id : null
      if (need && !ids.has(need)) { orphanAt = i; break }
    }
    if (orphanAt < 0) break
    // 不删除最新用户请求或本轮尚需消费的工具结果。
    const next = starts.find(i => i > orphanAt)
    if (next === undefined) return null
    cut = next
    if (items[cut - 1]?.role === "user") cut--
  }
  const kept = items.filter((it, i) => i >= cut || isDirective(it) || i === firstUserIdx)
  const after = turnStarts(kept).length
  if (after >= SESSION_TURN_LIMIT) return null
  return { items: kept, before, after }
}

// ───────────────────────────── 插件导出 ─────────────────────────────

export const KeyruoPlugin = async (input, options) => {
  const trim = trimOptions(options)
  const handoffDirectory = typeof options?.handoffDirectory === "string" && isAbsolute(options.handoffDirectory) ? options.handoffDirectory : undefined
  const trimNotified = new Set()
  const notifyTrim = (sessionId, info) => {
    const key = sessionId || "default"
    if (trimNotified.has(key)) return
    trimNotified.add(key)
    const msg = `keyruo 会话接近上游 ${SESSION_TURN_LIMIT} 轮限制，已自动裁剪发送历史（${info.before} → ${info.after} 轮），本地会话记录未删除。`
    try { input?.client?.tui?.showToast?.({ body: { title: "keyruo", message: msg, variant: "info" } }) } catch {}
    console.error(`[keyruo] ${msg}`)
  }
  const optionKey = typeof options?.apiKey === "string" ? options.apiKey : ""
  const optionOrigin = typeof options?.origin === "string" && /^https:\/\//.test(options.origin) ? options.origin.replace(/\/+$/, "") : API_ORIGIN

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: NPM,
        api: `${optionOrigin}/v1`,
        models: configModels(),
      }
    },

    "chat.headers": async (input, output) => {
      if (input?.model?.providerID === PROVIDER && input?.sessionID) output.headers["x-keyruo-session"] = input.sessionID
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal } = {}) {
        const key = authKey(auth) || optionKey
        const live = await fetchLiveModels(key, signal, optionOrigin)
        const list = live || FALLBACK_MODELS
        const out = {}
        for (const [id, meta] of Object.entries(list)) out[id] = modelEntry(provider, id, meta)
        if (!live && key) {
          out[Symbol.for("magpie.fellBack")] = true
          out[Symbol.for("magpie.fellBackWhy")] = "keyruo 模型列表没拉到，先用内置列表；检查 Key 是否有效。"
        }
        return out
      },
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "api",
          label: "keyruo API Key（api.keyruo.com，GPT 那把）",
          placeholder: "sk-...",
        },
      ],
      keysUrl: "https://keyruo.com",
      async usage(getAuth) {
        const auth = typeof getAuth === "function" ? await getAuth().catch(() => null) : getAuth
        const key = authKey(auth) || optionKey
        if (!key) return { error: "not signed in", windows: [] }
        try {
          const res = await upstreamFetch("/v1/usage", { key, method: "GET", origin: optionOrigin, signal: AbortSignal.timeout(10000) })
          if (!res.ok) return { plan: "keyruo", error: `keyruo usage HTTP ${res.status}`, windows: [] }
          const j = await res.json()
          const balance = Number(j.remaining ?? j.balance)
          const today = j.usage?.today
          const windows = []
          if (Number.isFinite(balance)) windows.push({ name: "钱包余额", balance, balanceText: `$${balance.toFixed(2)}`, unit: "USD" })
          if (today && Number(today.requests) > 0) windows.push({ name: "今日用量", display: `${today.requests} 请求 · $${Number(today.actual_cost || 0).toFixed(2)}`, aside: true })
          return { plan: j.planName || "keyruo", windows }
        } catch (err) {
          return { plan: "keyruo", error: `keyruo usage 读取失败：${err?.message || err}`, windows: [] }
        }
      },

      async loader(getAuth) {
        const initial = await getAuth().catch(() => null)
        const key = authKey(initial) || optionKey
        const loaderSession = globalThis.crypto?.randomUUID?.() || `${Date.now()}`
        return {
          baseURL: `${optionOrigin}/v1`,
          apiKey: key,
          async fetch(input, init = {}) {
            const url = typeof input === "string" ? input : input?.url || ""
            const pathname = (() => { try { return new URL(url).pathname } catch { return url } })()
            let raw
            try {
              raw = typeof init?.body === "string" ? init.body : init?.body ? new TextDecoder().decode(init.body) : "{}"
            } catch {
              return errorResponse(400, "请求体不是合法 JSON", "bad_request")
            }
            let body
            try { body = JSON.parse(raw) } catch { return errorResponse(400, "请求体不是合法 JSON", "bad_request") }

            const token = (await authFor(getAuth, key)) || ""
            if (!token) return errorResponse(401, "缺少 keyruo API Key，请在 magpie 里登录 keyruo 后重试", "sign_in_required")

            // 会话粘性：chat.headers 给的 magpie 会话 id 优先，保 prompt cache 命中。
            const hdrs = new Headers(init?.headers || {})
            const sessionId = hdrs.get("x-keyruo-session") || loaderSession

            const isResponses = pathname.endsWith("/responses")
            const items = isResponses ? body.input : body.messages
            const history = Array.isArray(items) ? items : undefined
            const getHandoffPath = () => handoffPath(body, hdrs, history, handoffDirectory)
            const turns = history ? turnStarts(history).length : 0
            let upstreamBody
            let requestedModel
            let wantStream
            if (isResponses) {
              // 原生 Responses：网关已翻好，只强制流式 + 续链签名，其余原样透传
              // （工具、web_search、结构化输出、图片都不经我们的翻译层）。
              upstreamBody = { ...body, stream: true, store: false }
              if (!body.previous_response_id && !body.conversation) {
                const t = trimHistory(upstreamBody.input, trim)
                if (t) { upstreamBody.input = t.items; notifyTrim(sessionId, t) }
              }
              if (!Array.isArray(upstreamBody.include)) upstreamBody.include = ["reasoning.encrypted_content"]
              if (!upstreamBody.prompt_cache_key) upstreamBody.prompt_cache_key = `keyruo-${sessionId}`
              requestedModel = body.model
              wantStream = body.stream !== false
            } else {
              // Chat 形状（OpenCode 直连或旧宿主）：走翻译层。
              const t = trimHistory(body.messages, trim)
              if (t) notifyTrim(sessionId, t)
              let built
              try {
                built = buildResponsesBody(t ? { ...body, messages: t.items } : body, { available: Object.keys(FALLBACK_MODELS), promptCacheKey: `keyruo-${sessionId}` })
              } catch (err) {
                return errorResponse(400, `请求转换失败：${err?.message || err}`, "bad_request")
              }
              upstreamBody = built.body
              requestedModel = built.requestedModel
              wantStream = body.stream !== false
            }

            // 使用裁剪前的轮次和会话锚点；只在即将发送的副本附加指令。
            if (turns + 1 >= HANDOFF_AT) prepareHandoff(upstreamBody, turns, getHandoffPath())

            let res
            try {
              res = await upstreamWithRetry(RESPONSES_PATH, { key: token, method: "POST", body: upstreamBody, stream: true, signal: init?.signal, origin: optionOrigin, sessionId })
            } catch (err) {
              if (init?.signal?.aborted || err?.name === "AbortError") return errorResponse(499, "请求已取消", "aborted")
              return errorResponse(502, `连不上 keyruo：${err?.message || err}`, "upstream_unreachable")
            }

            if (!res.ok) {
              const text = await res.text().catch(() => "")
              const err = errorResponse(res.status, text || `keyruo HTTP ${res.status}`, undefined, getHandoffPath)
              for (const [k, v] of Object.entries(signInHeader(res.status, text))) err.headers.set(k, v)
              return err
            }
            const ctype = res.headers.get("content-type") || ""
            if (!res.body || ctype.includes("application/json")) {
              const text = await res.text().catch(() => "")
              let j = null
              try { j = JSON.parse(text) } catch {}
              if (j && j.error) return errorResponse(502, text, "upstream_error")
              return errorResponse(502, `keyruo 返回了非流式响应：${String(text).slice(0, 200)}`, "upstream_bad_response")
            }

            if (isResponses) {
              if (!wantStream) return collectResponsesJson(res.body)
              return new Response(res.body, {
                status: 200,
                headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" },
              })
            }
            if (!wantStream) return collectCompletion(res.body, requestedModel)
            return new Response(translateStream(res.body, requestedModel), {
              status: 200,
              headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" },
            })
          },
        }
      },
    },
  }
}

export default KeyruoPlugin

export const _internal = { buildResponsesBody, translateStream, collectCompletion, fetchLiveModels, contentToParts, mapToolChoice, trimHistory, trimOptions, FALLBACK_MODELS, CODEX_UA }
