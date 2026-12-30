# magpie-keyruo-auth

keyruo（api.keyruo.com）GPT 模型进 magpie 的 provider 插件。

## 为什么需要插件

本站门禁（2026-12-29 实测）：

- `POST /v1/chat/completions` 已停用（400 `chat_completions_disabled`）
- `POST /v1/responses` 非流式 → 400 `Upstream request failed`；`stream:true` → 200
- 普通客户端 → 403 `client_not_allowed`（仅支持最新官方交互式编程客户端）；带 Codex CLI 身份头放行

插件声明原生 Responses 协议（`@ai-sdk/openai`）：magpie 网关把各 agent 的
API 翻成 Responses 后直达上游，插件只强制流式、补 Codex 身份头与会话粘性
（prompt cache），工具/web_search/结构化输出/图片不经翻译层。Chat 形状请求
（OpenCode 直连）走内置翻译层，含工具调用、reasoning 续链信封、cached_tokens。
额度卡经 `/v1/usage` 显示钱包余额与今日用量。

## 模型

- `keyruo/gpt-6.3-astra`
- `keyruo/gpt-6.1-sol`

模型表实时拉 `/v1/models`，只暴露 `gpt-` 开头的。Claude 模型是另一把 Key +
Claude Code 身份 + Messages 协议，且 2026-12-29 实测上游账号池为空
（503 `No available accounts`），本插件不暴露，池恢复后再加。

纯度（lm.ikale.io 指纹，每模型 3 样本，2026-12-29）：gpt-6.3-astra 99.16%、
gpt-6.1-sol 99.84%（指纹类 gpt-6-astra/6.1-sol），均对得上标称。

## 安装

```bash
magpie plugin add "D:\插件\magpie-keyruo-auth"
magpie plugin login keyruo   # 仅在尚未登录时需要
```

本地合并版基于作者 v0.2.1；直接切换到作者包会失去本地交接功能。

之后在 magpie 里选 `keyruo/gpt-6.3-astra` 即可。

## 说明

- 单账号自用，只用你自己保存的 Key，不轮换、不转售。
- 上游若再改客户端门禁（403 `client_not_allowed`），先升 `index.mjs` 里的
  `CODEX_UA` 版本号。
- 上下文/输出上限（1M/32K）是显示用预算，上游不返回真实数值。

## 会话轮次上限

按 105 轮规划。每条助手消息和每个函数调用分别计一轮，Chat 按转换后的内容估算；推理和并行调用按整组裁剪，可能少于 80 轮。估算不代表服务端真实账本。

- **准备发起第 90 轮**（已有 89 个可见回复）开始随正常请求附带交接提示，模型使用客户端现有文件工具写入 `D:\插件\handoffs` 并读回核对。使用真实会话 ID，缺失时以首条用户消息为锚点；无 ID 的同内容开头可能碰到同一文件。非空文件最近 10 分钟更新过则不催写；文件是否完整以读回为准。可使用绝对路径 `handoffDirectory` 覆盖默认目录。
- **已有 95 个可见回复**时，按作者默认策略将出站历史裁至最近 80 轮，保留系统指令与首条任务。工具配对无法完整保留时可能保留更少，或安全跳过裁剪；本地对话历史不变。可用 `{"sessionTrim":{"enabled":false}}` 关闭裁剪，不关闭交接。使用 `previous_response_id` 或 `conversation` 的原生请求不改服务端链，只按请求显示的历史估算。
- 收到上游轮次 HTTP 400 时保留错误码并提示核对交接，不另发保存请求或重试。交接仅为备份；需要新会话时发「阅读 <交接路径> 继续执行」。
- 不新增文本长度、token 预算或本地拒绝线；作者原有协议处理保持不变。
