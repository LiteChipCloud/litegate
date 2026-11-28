/**
 * LiteGate bridge：本地 Anthropic 协议转译层。
 *
 * Claude Desktop 等「只认 claude-* 模型名」的客户端 → 本地回环 bridge → 模型名改写 → LiteGate 网关。
 * bridge 本身不存储任何凭证（鉴权头透传）；磁盘上唯一的敏感数据是客户端自己的配置文件。
 *
 * 安全设计（2026-11-28 GPT-6.1 Terra 评审采纳，P0/P1 全落实）：
 * - 显式绑定 127.0.0.1（Node 默认双栈绑 :: 会暴露局域网）；端口固定 3457，占用即失败
 *   （绝不自动换端口：客户端 profile 固定指向本端口，端口漂移会把 API Key 发给未知进程）
 * - Host 校验（防 DNS rebinding：公网域名可解析到 127.0.0.1 打到本服务）；Origin 若存在必须为本地
 * - 只开放 /v1/messages、/v1/messages/count_tokens（model 改写）、/v1/models（列表改写）、/healthz；
 *   ❌ 不做「其余透传」——最小暴露面
 * - 请求头白名单转发；改写 body 后重建 Content-Length；响应剔除 hop-by-hop/编码/长度头
 * - body 上限按实际字节计数（Content-Length 可伪造），仅缓冲需改写的两个端点
 * - SSE：客户端断开立即 abort 上游（不烧 token）；pipeline 背压；分阶段超时
 *   （上游首字节 30s / SSE chunk 间空闲 300s，无总超时——长对话不被误杀）
 * - 日志只含 method/path/映射/状态码/字节/耗时/错误类型，绝无 headers/body/query
 */
import http from "node:http";
import net from "node:net";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { MODEL_ROUTES, findRoute } from "../core/model-routes.js";

export const BRIDGE_PORT = 3457;
export const UPSTREAM = "https://www.litechipcloud.cn";

/** 本次运行的上游地址（startBridgeServer 可注入替换——测试用假上游；生产恒为官方网关） */
let activeUpstream = UPSTREAM;

/** 上游首字节/响应头最长等待；SSE 建立后不再受它约束 */
const UPSTREAM_HEADERS_TIMEOUT_MS = 30_000;
/** SSE/普通响应相邻数据块最大空闲间隔（超时视为上游挂死） */
const STREAM_IDLE_TIMEOUT_MS = 300_000;
/** 请求体上限（按实际到达字节计数；Content-Length 头可伪造不足为凭） */
const MAX_BODY_BYTES = 50 * 1024 * 1024;

const FORWARDED_REQ_HEADERS = new Set([
  "content-type",
  "accept",
  "anthropic-version",
  "anthropic-beta",
  "authorization",
  "x-api-key",
  "user-agent",
]);

interface BridgeState {
  server?: http.Server;
  active: number;
  lastError?: string;
  /** 最近一次能力适配（如剥离 thinking）——/healthz 可见，剥离不留黑箱 */
  lastAdjustment?: string;
  startedAt: number;
}

const state: BridgeState = { active: 0, startedAt: Date.now() };

function log(msg: string): void {
  // 单行、脱敏（无 headers/body/query）
  process.stderr.write(`[litegate-bridge] ${new Date().toISOString()} ${msg}\n`);
}

/** Host 必须是本服务回环地址（防 DNS rebinding）；Origin 若携带也必须是本地来源 */
function hostAllowed(host: string | undefined): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  return h === `127.0.0.1:${BRIDGE_PORT}` || h === `localhost:${BRIDGE_PORT}` || h === `[::1]:${BRIDGE_PORT}`;
}

function originAllowed(origin: string | undefined): boolean {
  if (!origin) return true; // Claude Desktop 直连不携带 Origin；浏览器场景必带，交给下面判
  try {
    const u = new URL(origin);
    return ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) && u.port === String(BRIDGE_PORT);
  } catch {
    return false;
  }
}

/** 读 body：按实际字节计数，超限 413；压缩请求体直接 415（不做透明解压） */
function readBody(req: http.IncomingMessage): Promise<{ ok: true; body: Buffer } | { ok: false; status: number; message: string }> {
  return new Promise((resolve) => {
    const enc = (req.headers["content-encoding"] ?? "").toString().toLowerCase();
    if (enc && enc !== "identity") {
      resolve({ ok: false, status: 415, message: `unsupported content-encoding: ${enc}（bridge 只接受未压缩请求体）` });
      req.resume();
      return;
    }
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > MAX_BODY_BYTES) {
      resolve({ ok: false, status: 413, message: `body 超过 ${MAX_BODY_BYTES} 字节上限` });
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (r: { ok: true; body: Buffer } | { ok: false; status: number; message: string }) => {
      if (!done) { done = true; resolve(r); }
    };
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        finish({ ok: false, status: 413, message: `body 超过 ${MAX_BODY_BYTES} 字节上限` });
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => finish({ ok: true, body: Buffer.concat(chunks) }));
    req.on("error", () => finish({ ok: false, status: 400, message: "读取请求体失败" }));
  });
}

/** 发送 JSON 错误（Anthropic error 结构，客户端能正常渲染） */
function sendError(res: http.ServerResponse, status: number, message: string, type = "invalid_request_error"): void {
  if (res.headersSent) { res.destroy(); return; }
  const body = JSON.stringify({ type: "error", error: { type, message } });
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/**
 * 对上游发起请求并转发响应（含 SSE）。
 * 分阶段超时：headers 30s / 流空闲 300s；客户端断开立即 abort 上游。
 */
async function forward(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: Buffer,
  startedAt: number,
): Promise<void> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (FORWARDED_REQ_HEADERS.has(k) && typeof v === "string") headers[k] = v;
  }
  headers["content-length"] = String(body.length); // body 已改写，原值必然失效，重建

  const ac = new AbortController();
  const abortOnClientClose = () => ac.abort();
  res.on("close", abortOnClientClose); // 客户端断开（含正常结束后 close）——abort 对已完成请求无副作用

  let upstream: Response;
  try {
    upstream = await fetch(`${activeUpstream}${req.url}`, {
      method: req.method,
      headers,
      body: body.length > 0 || req.method !== "GET" ? new Uint8Array(body) : undefined,
      redirect: "manual", // 固定可信上游，不自动跟随重定向（凭证头不外泄到别处）
      signal: ac.signal,
    });
  } catch (e) {
    if (ac.signal.aborted) return; // 客户端先断开，静默
    state.lastError = `upstream connect: ${(e as Error).name}`;
    log(`UPSTREAM_CONNECT_ERROR path=${req.url} err=${(e as Error).name}`);
    sendError(res, 502, "LiteGate 网关连接失败（bridge 上游不可达）", "api_error");
    return;
  }

  // 响应头白名单重建（剔除 hop-by-hop / content-length / content-encoding——fetch 已解压）
  const resHeaders: Record<string, string> = {};
  for (const [k, v] of upstream.headers ?? []) {
    const lk = k.toLowerCase();
    if (["content-type", "anthropic-version", "request-id", "retry-after", "x-ratelimit-limit-requests", "x-ratelimit-remaining-requests"].includes(lk)) {
      resHeaders[lk] = v;
    }
  }
  const isSSE = (resHeaders["content-type"] ?? "").includes("text/event-stream");
  if (isSSE) resHeaders["cache-control"] = "no-cache";

  // 上游非 2xx：错误体是 JSON，一次性透传（401/403/429 等原样给客户端，不伪造本地成功）
  if (!isSSE) {
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (upstream.status >= 400) state.lastError = `upstream ${upstream.status}`;
    resHeaders["content-length"] = String(buf.length);
    res.writeHead(upstream.status, resHeaders);
    res.end(buf);
    log(`${req.method} ${req.url} -> ${upstream.status} ${buf.length}B ${Date.now() - startedAt}ms`);
    return;
  }

  // SSE：流式转发（pipeline 处理背压），空闲超时看门狗
  res.writeHead(upstream.status, resHeaders);
  if (!upstream.body) { res.end(); return; }
  const idle = setTimeout(() => {
    log(`SSE_IDLE_TIMEOUT path=${req.url}`);
    ac.abort(); // 触发 upstream 销毁 → pipeline 报错收尾
  }, STREAM_IDLE_TIMEOUT_MS);
  const kick: Transform = new Transform({
    transform(chunk, _enc, cb) {
      clearTimeout(idle);
      idle.refresh();
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(upstream.body as any), kick, res);
    log(`SSE_DONE ${req.url} ${Date.now() - startedAt}ms`);
  } catch (e) {
    if (!ac.signal.aborted) {
      state.lastError = `stream ${(e as Error).name}`;
      log(`SSE_ABORTED path=${req.url} err=${(e as Error).name}`);
    }
    res.destroy(); // 断流后无法伪造完整响应，直接终止连接
  } finally {
    clearTimeout(idle);
  }
}

/** 处理需改写 model 的端点（/v1/messages、/v1/messages/count_tokens） */
async function handleRewrite(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  startedAt: number,
): Promise<void> {
  const r = await readBody(req);
  if (!r.ok) { sendError(res, r.status, r.message); return; }

  let obj: any;
  try {
    obj = JSON.parse(r.body.toString("utf8"));
  } catch {
    sendError(res, 400, "请求体不是合法 JSON");
    return;
  }
  const model = typeof obj?.model === "string" ? obj.model : "";
  if (model) {
    const route = findRoute(model);
    if (route) {
      obj.model = route.target; // 已知路由：改写
      // 能力适配：目标模型不接受 thinking 参数时剥离（否则网关 400）。
      // 实测 deepseek-flash 不带该参数时仍返回 redacted_thinking 块——模型照常推理，
      // 只是思考内容不可见、不可调；剥离事实记入 healthz 与日志，不留黑箱。
      if (!route.supportsThinking && (obj.thinking !== undefined || obj.reasoning !== undefined)) {
        delete obj.thinking;
        delete obj.reasoning;
        state.lastAdjustment = `thinking-stripped ${model}→${route.target}`;
        log(`THINKING_STRIPPED ${model} -> ${route.target}`);
      }
    } else if (model.toLowerCase().startsWith("claude-")) {
      // claude 名但未收录：fail-fast 并给出可用映射，绝不静默透传（网关必 400）
      sendError(res, 400, `未知模型路由 ${model}。可用：${MODEL_ROUTES.map((x) => `${x.route}→${x.target}`).join(", ")}`);
      return;
    }
    // 非 claude 名（用户直发 glm-* 等）：原样透传
  }
  const next = Buffer.from(JSON.stringify(obj), "utf8");
  await forward(req, res, next, startedAt);
}

/** /v1/models：透传上游状态；成功时把列表改写为 Anthropic 结构的 route 名 */
async function handleModels(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  startedAt: number,
): Promise<void> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (FORWARDED_REQ_HEADERS.has(k) && typeof v === "string") headers[k] = v;
  }
  let upstream: Response;
  try {
    upstream = await fetch(`${activeUpstream}/v1/models`, { headers, redirect: "manual", signal: AbortSignal.timeout(UPSTREAM_HEADERS_TIMEOUT_MS) });
  } catch (e) {
    state.lastError = `models ${(e as Error).name}`;
    sendError(res, 502, "LiteGate 网关连接失败（bridge 上游不可达）", "api_error");
    return;
  }
  // 非 200 原样透传状态与错误体（不伪造本地成功掩盖鉴权失败）
  if (!upstream.ok) {
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json", "content-length": buf.length });
    res.end(buf);
    log(`GET /v1/models -> ${upstream.status}`);
    return;
  }
  const body = {
    object: "list",
    data: MODEL_ROUTES.map((r) => ({ id: r.route, type: "model", display_name: r.route })),
  };
  const buf = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(200, { "content-type": "application/json", "content-length": buf.length });
  res.end(buf);
  log(`GET /v1/models -> 200（改写为 ${MODEL_ROUTES.length} 条路由）${Date.now() - startedAt}ms`);
}

function handleHealthz(res: http.ServerResponse): void {
  const body = JSON.stringify({
    ok: true,
    version: process.env.npm_package_version ?? "dev",
    pid: process.pid,
    uptimeMs: Date.now() - state.startedAt,
    active: state.active,
    lastError: state.lastError ?? null,
    lastAdjustment: state.lastAdjustment ?? null,
    routes: MODEL_ROUTES,
  });
  const buf = Buffer.from(body, "utf8");
  res.writeHead(200, { "content-type": "application/json", "content-length": buf.length });
  res.end(buf);
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const startedAt = Date.now();
  // 安全门：Host/DNS-rebinding、Origin、Upgrade（本服务无任何升级语义）
  if (!hostAllowed(req.headers.host)) {
    log(`REJECT_BAD_HOST host=${req.headers.host ?? "∅"}`);
    sendError(res, 403, `非法 Host（bridge 仅接受 127.0.0.1:${BRIDGE_PORT}）`);
    return;
  }
  if (!originAllowed(req.headers.origin)) {
    log("REJECT_BAD_ORIGIN");
    sendError(res, 403, "非法 Origin");
    return;
  }
  if (req.headers.upgrade) {
    sendError(res, 426, "bridge 不支持 Upgrade");
    return;
  }

  const pathOnly = (req.url ?? "").split("?")[0];
  if (req.method === "GET" && pathOnly === "/healthz") { handleHealthz(res); return; }
  if (req.method === "GET" && pathOnly === "/v1/models") { await handleModels(req, res, startedAt); return; }
  if (req.method === "POST" && (pathOnly === "/v1/messages" || pathOnly === "/v1/messages/count_tokens")) {
    state.active++;
    try {
      await handleRewrite(req, res, startedAt);
    } finally {
      state.active--;
    }
    return;
  }
  sendError(res, 404, `bridge 仅支持 POST /v1/messages、POST /v1/messages/count_tokens、GET /v1/models、GET /healthz（收到 ${req.method} ${pathOnly}）`);
}

/** 启动并监听；端口被占直接抛错（绝不静默换端口），错误信息含占用进程提示 */
export function startBridgeServer(port = BRIDGE_PORT, upstream: string = UPSTREAM): Promise<http.Server> {
  activeUpstream = upstream; // 测试注入假上游；生产走默认官方网关
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      handle(req, res).catch((e) => {
        log(`HANDLER_ERROR ${(e as Error).name}`);
        sendError(res, 500, "bridge 内部错误", "api_error");
      });
    });
    server.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "EADDRINUSE") {
        reject(new Error(`端口 ${port} 已被占用（拒绝启动：客户端凭证可能发给占用进程）。排查：lsof -iTCP:${port} -sTCP:LISTEN`));
        return;
      }
      reject(e);
    });
    // 显式绑定回环：Node 默认双栈绑 :: 会暴露到局域网
    server.listen(port, "127.0.0.1", () => {
      state.server = server;
      state.startedAt = Date.now();
      log(`listening on 127.0.0.1:${port}（上游 ${UPSTREAM}，${MODEL_ROUTES.length} 条路由）`);
      resolve(server);
    });
  });
}

/** 供常驻模式调用的阻塞入口 */
export async function runBridgeServe(port = BRIDGE_PORT): Promise<void> {
  const server = await startBridgeServer(port);
  const shutdown = () => {
    log("SIGTERM：停止接收新请求，限时排空后退出");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

/** 供 status/doctor 探测：端口是否有健康响应（3 秒超时） */
export function probeBridge(port = BRIDGE_PORT): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.setTimeout(3000);
    socket.once("connect", () => {
      socket.end(`GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.once("data", (buf) => {
      const ok = buf.toString().startsWith("HTTP/1.1 200");
      socket.destroy();
      resolve(ok);
    });
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
    socket.once("error", () => resolve(false));
  });
}
