import { Command } from "commander";
import { BRIDGE_PORT, runBridgeServe, probeBridge } from "../bridge/server.js";
import { serviceInstall, serviceUninstall, serviceStatus, platformSupport, LABEL, plistPath } from "../bridge/service.js";
import { MODEL_ROUTES } from "../core/model-routes.js";

/** `litegate bridge serve`：常驻模式入口（launchd/手动均可），阻塞直到收到信号 */
async function serve(port?: string): Promise<void> {
  const p = Number(port ?? BRIDGE_PORT);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) {
    console.error(`✗ 非法端口：${port}`);
    process.exit(1);
  }
  await runBridgeServe(p);
}

/** `litegate bridge install`：装 launchd 常驻（幂等）+ 健康验证 */
async function install(): Promise<void> {
  if (platformSupport() === "unsupported") {
    console.error(`✗ 常驻自启暂只支持 macOS（当前 ${process.platform}）。可在前台运行 \`litegate bridge\`，Linux/Windows 自启为实验性后续版本`);
    process.exit(1);
  }
  try {
    serviceInstall();
  } catch (e) {
    console.error(`✗ ${(e as Error).message}`);
    process.exit(1);
  }
  // bootstrap 后等 launchd 拉起 + health 就绪（最多 8s）
  for (let i = 0; i < 16; i++) {
    if (await probeBridge()) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const st = await serviceStatus();
  if (st.loaded && st.healthy) {
    console.log(`✓ bridge 常驻已安装并就绪（${LABEL}）`);
    console.log(`  端点：http://127.0.0.1:${BRIDGE_PORT}（/v1/messages、/v1/models、/healthz）`);
    console.log(`  路由：${MODEL_ROUTES.map((r) => `${r.route}→${r.target}`).join("、")}`);
    console.log(`  日志：~/Library/Logs/litegate-bridge.log`);
  } else {
    console.error(`✗ 已安装但健康检查未通过：${st.detail}`);
    process.exit(1);
  }
}

async function uninstall(): Promise<void> {
  if (platformSupport() === "unsupported") {
    console.error(`✗ 当前平台（${process.platform}）无常驻实现，无需卸载`);
    process.exit(1);
  }
  serviceUninstall();
  console.log(`✓ bridge 常驻已卸载（launchd 已卸载 + ${plistPath()} 已删除）`);
}

async function status(): Promise<void> {
  if (platformSupport() === "unsupported") {
    console.log(`bridge 常驻：当前平台（${process.platform}）不支持（前台运行 litegate bridge 可用）`);
    return;
  }
  const st = await serviceStatus();
  console.log(`bridge 常驻：${st.detail}`);
  console.log(`  launchd：${st.loaded ? "已装载" : "未装载"} · health：${st.healthy ? "OK" : "不通"}`);
}

export function registerBridgeCommand(program: Command): void {
  const bridge = program
    .command("bridge")
    .description("本地 Anthropic 协议转译层（claude-* 模型名 → LiteGate 在售模型）");
  bridge
    .command("serve [port]")
    .description("前台运行 bridge（常驻模式由 launchd 调起，通常无需手动执行）")
    .action((port) => serve(port));
  bridge
    .command("install")
    .description("安装为 macOS launchd 常驻服务（幂等，登录自启 + 崩溃自愈）")
    .action(() => install());
  bridge
    .command("uninstall")
    .description("卸载常驻服务")
    .action(() => uninstall());
  bridge
    .command("status")
    .description("查看常驻服务与健康状态")
    .action(() => status());
}
