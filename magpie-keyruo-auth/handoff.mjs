import { createHash } from "node:crypto"
import { lstatSync } from "node:fs"
import { join } from "node:path"

export const SESSION_TURN_LIMIT = 105
export const HANDOFF_AT = 90
export const DEFAULT_HANDOFF_DIRECTORY = "D:\\插件\\handoffs"
const COOLDOWN_MS = 10 * 60_000

export function handoffPath(body, headers, items, directory = DEFAULT_HANDOFF_DIRECTORY) {
  const id = [headers.get("x-keyruo-session"), headers.get("x-session-id"), body.session_id, body.sessionId, body.prompt_cache_key]
    .find(value => typeof value === "string" && value.trim())
  const first = items?.find(item => item?.role === "user" && item.content)
  if (!id && !first) return null
  // 保持旧本地版同一 ID / 首条消息的命名；不使用 loader 的共享回退 ID。
  const anchor = id ? `id:${id.trim()}` : `history:${JSON.stringify(first)}`
  const hash = createHash("sha256").update(anchor).digest("hex").slice(0, 20)
  return join(directory, `HANDOFF-s-keyruo-${hash}.md`)
}

function hasHandoff(path, maxAge = Infinity) {
  if (!path) return false
  try {
    const st = lstatSync(path)
    return st.isFile() && st.size > 0 && Date.now() - st.mtimeMs < maxAge
  } catch { return false }
}

export function prepareHandoff(body, turns, path) {
  if (turns + 1 < HANDOFF_AT || !path || hasHandoff(path, COOLDOWN_MS)) return
  const text = [
    `[keyruo 交接提醒] 本次估计为第 ${turns + 1} 轮，上游最多支持 ${SESSION_TURN_LIMIT} 轮。优先备份当前工作，不扩大范围。`,
    `在权限允许时，用现有的文件工具将交接写到 ${path}，需要时创建目录，写完读回核对。已写好就核对并按需补充，不重复另建文件。`,
    "写明项目绝对路径、目标与验收、已改文件和原因、真实验证结果、关键错误、约束及未完成的 1–3 个下一步。不要写入凭据、个人敏感数据或整段对话。",
    `若工具不可用、无权限或无法核验，请如实说明，并在请求格式允许时给出可手动保存的交接正文。不要假称已保存。交接只是备份，可以继续当前会话；如需新开，发送「阅读 ${path} 继续执行」。`,
  ].join("\n")
  body.input.push({ role: "developer", content: [{ type: "input_text", text }] })
}

export function turnLimitNotice(path) {
  return hasHandoff(path)
    ? `检测到非空交接文件，请核对进度后新建会话发送「阅读 ${path} 继续执行」。`
    : `未确认交接已保存${path ? `（预定路径：${path}）` : ""}。请先保存目标、进度和下一步，再新建会话。`
}
