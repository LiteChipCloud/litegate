import { describe, it, expect } from "vitest";
import { launchdPlist, LABEL } from "../../src/bridge/service.js";
import { MODEL_ROUTES, routeTarget, MODEL_ROUTE_NAMES } from "../../src/core/model-routes.js";

describe("launchd plist 生成器（纯函数）", () => {
  const plist = launchdPlist("/usr/local/bin/node", "/opt/litegate/dist/index.js", "/Users/x/Library/Logs/litegate-bridge.log");

  it("含 Label/serve 隐藏命令/自启自愈三要素", () => {
    expect(plist).toContain(`<string>${LABEL}</string>`);
    expect(plist).toContain("<string>bridge</string>");
    expect(plist).toContain("<string>serve</string>");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key><true/>");
  });

  it("node 与入口路径原样写入（转义由 XML 结构保证，路径不得被裁剪）", () => {
    expect(plist).toContain("/usr/local/bin/node");
    expect(plist).toContain("/opt/litegate/dist/index.js");
  });

  it("日志路径写入 stdout/stderr 两处", () => {
    expect(plist.match(/litegate-bridge\.log/g)?.length).toBe(2);
  });
});

describe("MODEL_ROUTES 单一来源", () => {
  it("route 全部 claude-* 前缀（过桌面端校验）", () => {
    expect(MODEL_ROUTE_NAMES.every((r) => r.startsWith("claude-"))).toBe(true);
  });

  it("routeTarget 大小写不敏感；未收录返回 undefined", () => {
    expect(routeTarget("CLAUDE-OPUS-5-5")).toBe("glm-5.4");
    expect(routeTarget("claude-opus-4")).toBeUndefined();
    expect(routeTarget("glm-5.3")).toBeUndefined();
  });

  it("target 不得是 claude 名（防自指路由）", () => {
    expect(MODEL_ROUTES.every((r) => !r.target.startsWith("claude-"))).toBe(true);
  });

  it("每条路由必须显式声明 supportsThinking（新增路由不得遗漏能力实测）", () => {
    expect(MODEL_ROUTES.every((r) => typeof r.supportsThinking === "boolean")).toBe(true);
    // 2026-11-28 网关实测快照：仅 deepseek-flash 不接受 thinking 参数
    expect(MODEL_ROUTES.filter((r) => !r.supportsThinking).map((r) => r.target)).toEqual(["deepseek-flash"]);
  });
});
