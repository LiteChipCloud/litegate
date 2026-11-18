import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { ADAPTERS } from "../adapters/registry.js";
import { isLoopbackBase } from "../core/litegate-api.js";

/**
 * LiteGate 接入状态三态判定（可测纯函数）。
 * 「经本地代理接入」：BASE_URL 指向本地回环（如 claude-code-router 127.0.0.1:3456）
 * 且其上游可能为 LiteGate 也可能不是——只承认间接接入的事实，不断言上游
 * （猜错的代价大于不标：用户会误以为流量走 LiteGate）。
 */
export function litegateState(errs: string[], claudeCodeBase: string | null): string {
  const base = (claudeCodeBase ?? "").toLowerCase();
  if (base && !base.includes("litechipcloud") && isLoopbackBase(base)) {
    return "经本地代理接入（上游未验证）";
  }
  return errs.length === 0 ? "已接入 ✓" : "未接入";
}

/** 读 Claude Code 的 ANTHROPIC_BASE_URL（仅 status 三态判定用；坏文件返回 null 走常规判定） */
function claudeCodeBase(): string | null {
  const p = path.join(homedir(), ".claude", "settings.json");
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"))?.env?.ANTHROPIC_BASE_URL ?? null;
  } catch {
    return null;
  }
}

export function runStatus(): void {
  console.log("\nLiteGate · 本机 AI 编程工具状态\n" + "─".repeat(72));
  const ccBase = claudeCodeBase();
  for (const a of ADAPTERS) {
    const info = a.detect();
    if (!info.present) {
      console.log(`${info.name.padEnd(16)} 未安装`);
      continue;
    }
    let litegate = "未接入";
    try {
      const errs = a.verify({
        apiKey: "", baseUrlAnthropic: "https://www.litechipcloud.cn",
        baseUrlOpenAI: "https://www.litechipcloud.cn/v1",
        models: [], chatModels: [], defaultModelKey: "", mode: "increment", dryRun: true,
      }, info);
      // 「经本地代理」是 Claude Code 特有场景（env.ANTHROPIC_BASE_URL 由用户/其他工具设置）
      litegate = litegateState(errs, a.id === "claude-code" ? ccBase : null);
    } catch { litegate = "未知"; }
    console.log(`${info.name.padEnd(16)} ${info.configExists ? "已配置" : "未初始化"}  LiteGate: ${litegate}`);
    console.log(`${" ".repeat(16)} ${info.configPath}`);
  }
  console.log("\n提示：`litegate init` 一键接入 · `litegate doctor` 环境诊断\n");
}
