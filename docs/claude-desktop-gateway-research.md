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

## 两种接入通路

1. **网关别名**（推荐给可改网关的场景）：litellm `router_settings.model_group_alias` 加
   `claude-opus-5-5 → glm-5.4` 等三/四档；`/v1/models` 会列出别名，桌面端 discovery 也能自动发现。
2. **本地转译层**（网关零改动）：本机分流代理把 claude-* 改写为网关在售名（转发前改 `body.model`），
   桌面端 `inferenceGatewayBaseUrl` 指向本地代理。本机实证：`~/.claude-router/router.py` DESKTOP_ALIAS 四档。

## CLI 行为（0.10.0 起）

- `configure` 写 `inferenceModels`（现役四档 claude 名）
- `init` 自动 GET 网关 `/v1/models` 检测 claude 别名：`unsupported` → 明确提示网关需配别名或走本地转译层；`unknown` → 提示实测
- `verify` 认 `__sealed__` 封存 key；`inferenceModels` 缺失/无 claude-* → 提示重跑 init 刷新

## 变更记录

| 日期 | 说明 |
|---|---|
| 2026-11-28 | 首版：本机实战闭环（分流器四档别名），源码级规则抠取 |
