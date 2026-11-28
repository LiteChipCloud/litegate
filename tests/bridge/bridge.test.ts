import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

/**
 * bridge 集成测试：真实起 bridge server（随机端口防冲突）+ 本地假上游（扮演 LiteGate），
 * 断言模型名改写 / fail-fast / 安全门 / SSE 透传 / 上游 abort。
 * 上游地址通过 src/bridge/server.ts 导出的 UPSTREAM 常量 mock 控制。
 */

const upstreamHits: { url?: string; model?: string; auth?: string; thinking?: unknown; reasoning?: unknown; effort?: unknown }[] = [];
let upstreamServer: http.Server;
let upstreamPort = 0;

// 假上游：记录收到的 model，SSE 场景逐块吐 event 并保持连接
vi.mock("../src/core/litegate-api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/litegate-api.js")>();
  return { ...actual };
});

let bridge: typeof import("../../src/bridge/server.js");
let realUpstream: string;
let fakeUpstream = "";

const post = (path: string, body: unknown, port: number, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "sk-lcc-test", ...headers },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  // 假上游：/v1/messages 回 SSE；/v1/models 回在售列表
  upstreamServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(raw || "{}"); } catch { /* noop */ }
      upstreamHits.push({
        url: req.url, model: String(parsed.model ?? ""), auth: req.headers.authorization,
        thinking: parsed.thinking, reasoning: parsed.reasoning, effort: (parsed.output_config as { effort?: unknown } | undefined)?.effort,
      });
      if (req.url === "/v1/models") {
        const body = JSON.stringify({ object: "list", data: [{ id: "glm-5.3", object: "model" }] });
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: message_start\ndata: {"model":"${upstreamHits.at(-1)?.model ?? ""}"}\n\n`);
      setTimeout(() => {
        res.write(`event: content_block_delta\ndata: {"text":"ok"}\n\n`);
        res.end();
      }, 50);
    });
  });
  await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r));
  upstreamPort = (upstreamServer.address() as AddressInfo).port;

  realUpstream = (await import("../../src/bridge/server.js")).UPSTREAM;
  bridge = await import("../../src/bridge/server.js");
  fakeUpstream = `http://127.0.0.1:${upstreamPort}`;
});

afterAll(async () => {
  await new Promise<void>((r) => upstreamServer.close(() => r()));
  vi.restoreAllMocks();
});

let server: http.Server;
let port = 0;
afterEach(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  server = undefined as unknown as http.Server;
  upstreamHits.length = 0;
});

const startBridge = async (customPort?: number) => {
  server = await bridge.startBridgeServer(customPort, fakeUpstream);
  port = (server.address() as AddressInfo).port;
};

describe("bridge 模型名改写", () => {
  it("claude-* 路由名改写为网关在售名（/v1/messages）", async () => {
    await startBridge();
    const res = await post("/v1/messages", { model: "claude-opus-5-5", max_tokens: 8, messages: [] }, port);
    expect(res.status).toBe(200);
    expect(upstreamHits[0].model).toBe("glm-5.4"); // 改写生效
    const text = await res.text();
    expect(text).toContain("event: message_start"); // SSE 透传
  });

  it("count_tokens 同样改写", async () => {
    await startBridge();
    const res = await post("/v1/messages/count_tokens", { model: "claude-haiku-5-5", messages: [] }, port);
    expect(res.status).toBe(200);
    expect(upstreamHits[0].model).toBe("glm-5.3-flash");
  });

  // 能力适配（2026-11-28 实测：桌面端对 Fable 档默认带 thinking.adaptive，
  // 网关 deepseek-flash 报 litellm.UnsupportedParamsError → 转译层剥离）
  it("目标不支持 thinking（deepseek-flash）→ 剥离 thinking/reasoning，其余字段保留", async () => {
    await startBridge();
    const res = await post("/v1/messages", {
      model: "claude-fable-5-2", max_tokens: 64, messages: [{ role: "user", content: "hi" }],
      thinking: { type: "adaptive" }, reasoning: { effort: "high" }, output_config: { effort: "high" },
    }, port);
    expect(res.status).toBe(200);
    expect(upstreamHits[0].model).toBe("deepseek-flash");
    expect(upstreamHits[0].thinking).toBeUndefined(); // 已剥离
    expect(upstreamHits[0].reasoning).toBeUndefined(); // 已剥离
    expect(upstreamHits[0].effort).toBe("high"); // 实测目标接受 output_config.effort，原样保留
  });

  it("目标支持 thinking（glm-5.4）→ thinking 原样透传", async () => {
    await startBridge();
    const res = await post("/v1/messages", {
      model: "claude-opus-5-5", max_tokens: 64, messages: [], thinking: { type: "adaptive" },
    }, port);
    expect(res.status).toBe(200);
    expect(upstreamHits[0].thinking).toEqual({ type: "adaptive" });
  });

  it("剥离事实可在 /healthz 追溯（lastAdjustment，不留黑箱）", async () => {
    await startBridge();
    await post("/v1/messages", { model: "claude-fable-5-2", messages: [], thinking: { type: "adaptive" } }, port);
    const health = (await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()) as { lastAdjustment: string | null };
    expect(health.lastAdjustment).toBe("thinking-stripped claude-fable-5-2→deepseek-flash");
  });

  it("未收录的 claude-* 名 → 400 且列出可用映射（不透传）", async () => {
    await startBridge();
    const res = await post("/v1/messages", { model: "claude-opus-4", messages: [] }, port);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("claude-opus-5-5→glm-5.4");
    expect(upstreamHits).toHaveLength(0); // 未打到上游
  });

  it("非 claude 名（直发网关在售名）→ 原样透传", async () => {
    await startBridge();
    await post("/v1/messages", { model: "glm-5.3-flash", messages: [] }, port);
    expect(upstreamHits[0].model).toBe("glm-5.3-flash");
  });
});

describe("bridge 安全门", () => {
  // fetch(undici) 不允许自定义 Host/Upgrade 受限头——用原生 socket 发原始 HTTP
  const rawRequest = (port: number, raw: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const sock = net.connect(port, "127.0.0.1");
      let out = "";
      sock.setTimeout(3000);
      sock.on("connect", () => sock.end(raw));
      sock.on("data", (c) => (out += c.toString()));
      sock.on("close", () => resolve(out));
      sock.on("timeout", () => { sock.destroy(); reject(new Error("timeout")); });
      sock.on("error", reject);
    });

  it("非法 Host（DNS rebinding 模拟）→ 403", async () => {
    await startBridge();
    const body = JSON.stringify({ model: "claude-opus-5-5" });
    const raw = await rawRequest(port,
      `POST /v1/messages HTTP/1.1\r\nHost: evil.example.com:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    expect(raw).toContain("403");
    expect(upstreamHits).toHaveLength(0);
  });

  it("带升级头 → 426", async () => {
    await startBridge();
    const body = JSON.stringify({ model: "claude-opus-5-5" });
    const raw = await rawRequest(port,
      `POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    expect(raw).toContain("426");
    expect(upstreamHits).toHaveLength(0);
  });

  it("压缩请求体 → 415", async () => {
    await startBridge();
    const res = await post("/v1/messages", { model: "claude-opus-5-5" }, port, { "content-encoding": "gzip" });
    expect(res.status).toBe(415);
  });

  it("非法路径 → 404（最小暴露面，不透传其他路径）", async () => {
    await startBridge();
    const res = await post("/v1/other", { a: 1 }, port);
    expect(res.status).toBe(404);
  });
});

describe("bridge /v1/models 与 /healthz", () => {
  it("models：上游成功 → 改写为路由名 Anthropic 结构", async () => {
    await startBridge();
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { "x-api-key": "sk-lcc-test", host: `127.0.0.1:${port}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { id: string; type: string; display_name: string }[] };
    expect(body.data.map((m) => m.id)).toContain("claude-opus-5-5");
    expect(body.data.every((m) => m.type === "model" && !!m.display_name)).toBe(true);
  });

  it("healthz：版本/PID/路由可见", async () => {
    await startBridge();
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; pid: number; routes: unknown[] };
    expect(body.ok).toBe(true);
    expect(body.pid).toBe(process.pid);
    expect(body.routes).toHaveLength(4);
  });
});

describe("bridge 与适配器一致性", () => {
  it("MODEL_ROUTE_NAMES 与 inferenceModels 写入同源", async () => {
    const { MODEL_ROUTE_NAMES } = await import("../../src/core/model-routes.js");
    expect(MODEL_ROUTE_NAMES).toContain("claude-opus-5-5");
    expect(new Set(MODEL_ROUTE_NAMES).size).toBe(MODEL_ROUTE_NAMES.length);
  });

  it("每条 route 的 target 均为非空字符串且不与 route 同名", async () => {
    const { MODEL_ROUTES } = await import("../../src/core/model-routes.js");
    for (const r of MODEL_ROUTES) {
      expect(r.target).toBeTruthy();
      expect(r.target).not.toBe(r.route);
    }
  });
});

describe("bridge 端口纪律", () => {
  it("端口被占 → 拒绝启动（绝不静默换端口）", async () => {
    await startBridge();
    await expect(bridge.startBridgeServer(port, fakeUpstream)).rejects.toThrow("已被占用");
  });
});
