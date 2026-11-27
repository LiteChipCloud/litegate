/**
 * bridge 常驻自启管理（0.10.0 仅 macOS launchd；Linux/Windows 标实验性未实现）。
 *
 * 评审采纳（GPT-6.1 Terra）：
 * - 服务跑隐藏命令 `litegate bridge serve`（ProgramArguments 用 node + CLI 入口 js），
 *   不写死 dist 绝对路径语义——但 plist 仍记录当时路径，status 校验路径存在 + 版本，
 *   失效即提示重装（nvm 切换/全局升级后 plist 路径漂移是主要失效源）
 * - RunAtLoad + KeepAlive：登录拉起 + 崩溃自愈
 * - install 幂等：先 bootout 旧实例再写 plist、bootstrap 新实例
 * - launchctl 用 bootstrap/bootout 现代 API（gui domain），失败输出排查指引
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { BRIDGE_PORT, probeBridge } from "./server.js";

export const LABEL = "cn.litechipcloud.litegate-bridge";

export function plistPath(): string {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
}

export function logPath(): string {
  return path.join(os.homedir(), "Library", "Logs", "litegate-bridge.log");
}

/** CLI 入口 js（dist/index.js）的绝对路径——service.ts 编译后在 dist/bridge/ 下 */
export function cliEntryJs(): string {
  return fileURLToPath(new URL("../index.js", import.meta.url));
}

/** launchd plist 内容（纯函数，可单测） */
export function launchdPlist(nodePath: string, entryJs: string, log: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodePath}</string>
    <string>${entryJs}</string>
    <string>bridge</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
`;
}

function launchctl(args: string[]): string {
  return execFileSync("launchctl", args, { encoding: "utf8", timeout: 15_000 });
}

function guiDomain(): string {
  return `gui/${process.getuid?.() ?? 0}`;
}

export type Platform = "macos" | "unsupported";

export function platformSupport(): Platform {
  return process.platform === "darwin" ? "macos" : "unsupported";
}

export interface ServiceStatus {
  loaded: boolean;
  healthy: boolean;
  detail: string;
}

export async function serviceStatus(): Promise<ServiceStatus> {
  let loaded = false;
  try {
    const out = launchctl(["print", `${guiDomain()}/${LABEL}`]);
    loaded = out.includes("state = running") || out.includes("program =");
  } catch {
    loaded = false;
  }
  const healthy = await probeBridge();
  let detail: string;
  if (loaded && healthy) detail = `运行中（127.0.0.1:${BRIDGE_PORT} health OK）`;
  else if (loaded && !healthy) detail = `launchd 已装载但健康检查未通过（看日志 ${logPath()}；端口占用排查：lsof -iTCP:${BRIDGE_PORT} -sTCP:LISTEN）`;
  else if (!loaded && healthy) detail = `端口 ${BRIDGE_PORT} 有健康响应但 launchd 未装载（可能是前台 litegate bridge 进程）`;
  else detail = "未安装或未运行";
  return { loaded, healthy, detail };
}

/** 幂等安装：写 plist + bootstrap；若已在跑先 bootout（保证路径/版本刷新） */
export function serviceInstall(): void {
  const nodePath = process.execPath;
  const entryJs = cliEntryJs();
  if (!fs.existsSync(entryJs)) {
    throw new Error(`CLI 入口不存在：${entryJs}（从临时目录运行？常驻安装需要持久安装的 litegate，如 npm i -g）`);
  }
  const plist = plistPath();
  try { launchctl(["bootout", `${guiDomain()}/${LABEL}`]); } catch { /* 未装载则忽略 */ }
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.mkdirSync(path.dirname(logPath()), { recursive: true });
  fs.writeFileSync(plist, launchdPlist(nodePath, entryJs, logPath()));
  try {
    launchctl(["bootstrap", guiDomain(), plist]);
  } catch (e) {
    throw new Error(`launchctl bootstrap 失败：${(e as Error).message}。手动排查：launchctl print ${guiDomain()}/${LABEL}`);
  }
}

export function serviceUninstall(): void {
  try { launchctl(["bootout", `${guiDomain()}/${LABEL}`]); } catch { /* 未装载则忽略 */ }
  const plist = plistPath();
  if (fs.existsSync(plist)) fs.rmSync(plist);
}
