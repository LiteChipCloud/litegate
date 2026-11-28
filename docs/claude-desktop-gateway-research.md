# Claude Desktop 第三方推理 Gateway 调研：模型路由与接入约束

> 2026-11-28 本机实战 + app.asar 源码级调研（Claude Desktop macOS 3p 部署）。
> 起因：适配器只写 gateway 四字段后，桌面端报「Gateway returned no usable models」。

## 结论一览

| 问题 | 结论 |
|---|---|
| 桌面端模型条目名规则 | **必须含 claude/anthropic 字样**，且不在第三方关键词黑名单 |
| 黑名单 | `glm/deepseek/qwen/minimax/kimi/doubao/gpt/gemini/grok/llama/mistral/...`（命中即过滤，discovery 恒为 0） |
| 发给网关的名字 | 条目名**原样**作为 `model` 参数发出（「Name routes to match the underlying model」） |
| anthropic provider 可否自定义 baseUrl | **不可**（无 `inferenceAnthropicBase*` 字段，写死官方端点）→ gateway 模式 + 本地转译层是唯一本机侧出路 |
| 网关不认 claude 名时 | 对话 400（litellm Invalid model name）→ 需网关配 claude 别名，或经本地转译层 |
| 模型名代际 | 必须用**现役代名**（2026-11 为 5.5 代 + Fable 线）——桌面端按内置 catalog 给元数据，旧代名按 200K 窗口提前压缩对话 |

## 校验规则（app.asar 反混淆）

```js
// 模型条目名校验（gateway/mantle provider）：
Qb(name) = Yb黑名单命中 ? 拒绝 : (Kb正则 || 名字含 "claude"/"anthropic"/档位词)
Kb = ^(sonnet|opus|haiku|fable|mythos)(-[\d.]+)?$          // Gy 裸档位 + 可选版本
Yb = /ark-code|...|deepseek|...|glm|...|qwen|.../           // 第三方关键词黑名单
// anthropic provider：case "anthropic" → 直接放行（任何名字），但 baseUrl 不可配
```

## profile schema（flatKey → 桌面端 JSON 顶层键）

| flatKey | 用途 | 现适配器写入 |
|---|---|---|
| `inferenceGatewayBaseUrl` | 网关地址（可指本地转译层） | ✅ |
| `inferenceGatewayApiKey` | key（应用首次读取后封存为 `__sealed__:v1:…`） | ✅ |
| `inferenceModels` | 模型路由数组（1~200 条，纯字符串即可） | ✅ claude 现役四档 |
| `modelDiscoveryEnabled` | discovery 开关 | 不写（默认开） |
| `inferenceStreamIdleTimeoutSec` | 流空闲超时（300~1800s） | 不写 |

Setup UI 的 Model list 表单字段：Model ID（=`name`）+ Display name（=`labelOverride`，对象形态可用）。

## 应用内置模型目录（当前版本 asar 抠取）

`claude-opus-5-5 / claude-sonnet-5-5 / claude-haiku-5-5 / claude-fable-5(-1/-2)` 为现役代；
`claude-opus-4(-x) / claude-sonnet-4(-x) / claude-haiku-4-5` 为旧代（能用但元数据错位）。

## 目标模型能力矩阵（2026-11-28 对网关实测，`/v1/messages` + `thinking.adaptive`）

| 目标模型 | `thinking` 参数 | 响应内容块 |
|---|---|---|
| glm-5.4 | ✓ | text + thinking |
| glm-5.3 | ✓ | text + thinking |
| glm-5.3-flash | ✓ | text + thinking |
| deepseek-v4-pro | ✓ | thinking |
| **deepseek-flash** | **✗ 400** `litellm.UnsupportedParamsError: doesn't support reasoning.effort` | —（不带该参数时：redacted_thinking + text） |

- 桌面端对思考型档位（Fable）**默认带 `thinking: {type: "adaptive"}`**；`output_config.effort`
  对五个目标均被接受，`reasoning.effort` 仅 deepseek-flash 拒绝。
- 结论：别名「能显示」≠ 目标能力兼容（设计评审 P1）。路由表以 `supportsThinking` 显式声明，
  转译层对不支持的目标剥离 `thinking`/`reasoning` 并在 `/healthz` 的 `lastAdjustment` 留痕。
- 影响评估：deepseek-flash 无论是否带该参数都返回 `redacted_thinking` 块——模型照常内部推理，
  剥离只失去「思考内容可见/可调」，不失去推理本身。
- 维护：网关调整模型 cost map 或更换目标后须重新实测并更新 `supportsThinking`。

## 两种接入通路

1. **网关别名**（推荐给可改网关的场景）：litellm `router_settings.model_group_alias` 加
   `claude-opus-5-5 → glm-5.4` 等三/四档；`/v1/models` 会列出别名，桌面端 discovery 也能自动发现。
2. **本地转译层（CLI 已内置，0.10.0 起）**：`litegate bridge` 在 127.0.0.1:3457 把 claude-* 改写为
   网关在售名（转发前改 `body.model`），桌面端 `inferenceGatewayBaseUrl` 指向本地。安全设计经
   GPT-6.1 Terra 设计评审（12 条问题全采纳）：固定端口占用即失败（防凭证发给占用进程）、显式
   回环绑定、Host 校验防 DNS rebinding、最小暴露面、分阶段超时、客户端断开 abort 上游。
   本机实证的前身：`~/.claude-router/router.py` DESKTOP_ALIAS 四档（自研分流器，2026-07 建）。

## CLI 行为（0.10.0 起）

- `configure` 写 `inferenceModels`（现役四档 claude 名）
- `init` 自动 GET 网关 `/v1/models` 检测 claude 别名：`unsupported` → 明确提示网关需配别名或走本地转译层；`unknown` → 提示实测
- `verify` 认 `__sealed__` 封存 key；`inferenceModels` 缺失/无 claude-* → 提示重跑 init 刷新

## 变更记录

| 日期 | 说明 |
|---|---|
| 2026-11-28 | 首版：本机实战闭环（分流器四档别名），源码级规则抠取 |
| 2026-11-28 | `litegate bridge` 立项实装：GPT-6.1 Terra 设计评审（12 条全采纳）+ glm-5.3 交叉评审；真实网关前台冒烟全绿（models 改写/messages 改写/SSE/优雅退出/日志脱敏） |
| 2026-11-28 | 实战暴露能力不兼容：桌面端 Fable 档默认带 `thinking.adaptive`，deepseek-flash 被网关 400。补目标模型能力矩阵，路由表加 `supportsThinking`，转译层剥离并留痕 |
