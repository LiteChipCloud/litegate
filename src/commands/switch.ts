import { homedir } from "node:os";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { fetchModelPricing, chatModels, isLiteGateBase } from "../core/litegate-api.js";
import { backupFile } from "../core/backup.js";
import { buildModelPicker } from "../adapters/claude-code.js";
import { writeCodexCatalog } from "../core/catalog.js";

const BASE_ANTHROPIC = "https://www.litechipcloud.cn";

/** patch 三态：patched=已改写；guard=守门跳过（配置不指向 LiteGate）；missing=工具未接入 */
export type PatchState = "patched" | "guard" | "missing";
export interface PatchResult {
  state: PatchState;
  file?: string;
  /** guard 时的原因（显示给用户） */
  reason?: string;
}

/**
 * Claude Code：改顶层 model + 顺带刷新 modelPicker（与 init 同源逻辑）。
 * 🔴 守门：BASE_URL 已配置且不指向 LiteGate（如本地代理 127.0.0.1:3456）→ 不改写，
 * 否则会把 LiteGate 模型名写进指向其他上游的工具配置（该模型名在上游可能不存在）。
 */
export function patchClaudeCode(
  model: string,
  chatModels: { modelKey: string; modelName: string; type: string; contextWindow: number }[],
): PatchResult {
  const p = path.join(homedir(), ".claude", "settings.json");
  if (!fs.existsSync(p)) return { state: "missing" };
  let obj: any;
  try {
    obj = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return { state: "guard", reason: "settings.json 不是合法 JSON，拒绝修改" };
  }
  const base = (obj?.env?.ANTHROPIC_BASE_URL ?? "").toLowerCase();
  if (base && !isLiteGateBase(base)) {
    return { state: "guard", reason: `ANTHROPIC_BASE_URL 指向其他服务（${obj.env.ANTHROPIC_BASE_URL}），不自动改写；若为本地代理且上游即 LiteGate，请重跑 litegate init --mode replace` };
  }
  obj.model = model;
  obj.env = obj.env ?? {};
  // 顺带刷新 modelPicker（默认标注 → 本次切换的模型；网关已下线模型的死条目一并清掉）
  const picker = buildModelPicker({ chatModels: chatModels as any, defaultModelKey: model });
  if (picker) obj.modelPicker = picker;
  backupFile("claude-code", p, `switch-model:${model}`);
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + "\n");
  return { state: "patched", file: p };
}

/** Codex：替换标记段内 model 行 + 重写模型目录（清理下线模型） */
export function patchCodex(model: string, catalogModels: any[]): PatchResult {
  const p = path.join(homedir(), ".codex", "config.toml");
  if (!fs.existsSync(p)) return { state: "missing" };
  const text = fs.readFileSync(p, "utf8");
  if (!text.includes('model_provider = "litegate"')) {
    return { state: "guard", reason: "config.toml 未接入 LiteGate（无托管段），switch 不改写" };
  }
  const next = text.replace(/(model_provider = "litegate"\n)model = "[^"]*"/, `$1model = "${model}"`);
  if (next === text || !next.includes(`model = "${model}"`)) {
    return { state: "guard", reason: "托管段结构异常，未找到可替换的 model 行" };
  }
  backupFile("codex", p, `switch-model:${model}`);
  fs.writeFileSync(p, next);
  // 模型目录同步刷新（默认标注顺序变化 + 清理已下线模型）；目录路径不依赖本次参数
  writeCodexCatalog(catalogModels, homedir(), false);
  return { state: "patched", file: p };
}

/** ZCode：LiteGate provider 置顶目标模型 + personalModelIds 全量刷新（清理下线模型） */
export function patchZCode(model: string, chatIds: string[]): PatchResult {
  const p = path.join(homedir(), ".zcode", "v2", "provider_config.json");
  if (!fs.existsSync(p)) return { state: "missing" };
  const root = JSON.parse(fs.readFileSync(p, "utf8"));
  const rules = root?.config?.providerConfigRules?.providerRules ?? [];
  const lg = rules.find((r: any) => r.providerName === "LiteGate");
  if (!lg) return { state: "guard", reason: "未检测到 LiteGate provider，switch 不改写" };
  // 全量刷新为当前在售列表（老实现只挪顺序、不清下线模型死条目）
  const ids = Array.from(new Set([model, ...chatIds]));
  lg.config.personalModelIds = ids;
  lg.config.modelOrder = ids;
  backupFile("zcode", p, `switch-model:${model}`);
  fs.writeFileSync(p, JSON.stringify(root, null, 2) + "\n");
  return { state: "patched", file: p };
}

export async function runSwitch(model?: string): Promise<void> {
  if (!model) {
    const { createSelect } = await import("../ui/prompts.js");
    const models = await fetchModelPricing();
    const chat = chatModels(models);
    const sel = await createSelect("选择默认模型", chat.map((m) => ({ value: m.modelKey, label: `${m.modelName}（${m.modelKey}）` })));
    model = sel;
  }
  // 校验模型存在于 LiteGate 目录
  const models = await fetchModelPricing();
  const chat = chatModels(models);
  const known = chat.find((m) => m.modelKey === model);
  if (!known) {
    console.error(`✗ 模型 ${model} 不在 LiteGate 目录中（litegate models 查看列表）`);
    process.exit(1);
  }
  const results: string[] = [];
  const cc = patchClaudeCode(model, chat);
  results.push(render("Claude Code", cc));
  const cx = patchCodex(model, chat);
  results.push(render("Codex CLI", cx));
  const zc = patchZCode(model, chat.map((m) => m.modelKey));
  results.push(render("ZCode", zc));
  console.log("\nLiteGate · 默认模型切换 → " + model + "\n" + "─".repeat(60));
  for (const r of results) console.log(r);
  console.log("\n提示：Claude Code 重启生效；Codex 重启生效；ZCode 新会话生效\n");
}

function render(name: string, r: PatchResult): string {
  if (r.state === "patched") return `✔ ${name} (${r.file})`;
  if (r.state === "guard") return `⚠ ${name}：${r.reason}——跳过`;
  return `– ${name}：未检测到配置，跳过`;
}
