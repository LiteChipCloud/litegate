/**
 * Claude Desktop 模型路由表（单一来源，bridge 与适配器共用，禁止两处硬编码漂移）。
 *
 * 🔴 route 必须用 claude-* 名（2026-11-28 app.asar 源码级调研）：桌面端 gateway 模式
 * 对条目名有硬校验——含第三方关键词（glm/deepseek/qwen/minimax…）直接过滤，discovery
 * 恒为 0；且请求把 route 原样作为 model 参数发给网关（bridge 负责把它改写成 target）。
 *
 * ⚠️ route 必须用现役代名（2026-11 为 5.5 代 + Fable 线）：桌面端按内置 catalog 给
 * 元数据（上下文窗口/effort/价格），旧代名（如 claude-opus-4）会按 200K 窗口提前压缩。
 * target 必须是 LiteGate 网关在售模型（litegate models 可查）。
 */
export interface ModelRoute {
  /** 桌面端看到的模型名（claude-*，过客户端校验） */
  route: string;
  /** 实际转发给 LiteGate 网关的模型名（在售 ID） */
  target: string;
  /**
   * 目标模型是否接受 thinking 参数（必填：新增路由必须对网关实测后再写）。
   * 桌面端对思考型档位（如 Fable）默认带 `thinking: {type: "adaptive"}` 发出；
   * 目标不支持时网关直接 400（litellm.UnsupportedParamsError），
   * 转译层据此剥离 thinking/reasoning 字段。影响很小：实测 deepseek-flash 无论
   * 是否带该参数都返回 redacted_thinking 块——模型照常内部推理，只是思考内容
   * 不可见、不可用参数调节。
   * 2026-11-28 对网关逐个实测（/v1/messages + thinking.adaptive）：
   * glm-5.4 / glm-5.3 / glm-5.3-flash / deepseek-v4-pro 返回 thinking 块；
   * deepseek-flash 报「doesn't support reasoning.effort」。
   */
  supportsThinking: boolean;
}

export const MODEL_ROUTES: ModelRoute[] = [
  { route: "claude-opus-5-5", target: "glm-5.4", supportsThinking: true },
  { route: "claude-sonnet-5-5", target: "glm-5.3", supportsThinking: true },
  { route: "claude-haiku-5-5", target: "glm-5.3-flash", supportsThinking: true },
  { route: "claude-fable-5-2", target: "deepseek-flash", supportsThinking: false },
];

/** 桌面端 inferenceModels 用的 route 名列表（保持顺序：第一条为桌面端默认模型） */
export const MODEL_ROUTE_NAMES: string[] = MODEL_ROUTES.map((r) => r.route);

/** 按模型名（大小写不敏感）查路由；未收录返回 undefined（调用方决定 fail-fast 还是透传） */
export function findRoute(name: string): ModelRoute | undefined {
  return MODEL_ROUTES.find((r) => r.route.toLowerCase() === name.toLowerCase());
}

/** route → target 映射；未收录的名字返回 undefined */
export function routeTarget(route: string): string | undefined {
  return findRoute(route)?.target;
}
