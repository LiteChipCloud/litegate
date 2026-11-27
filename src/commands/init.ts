import * as p from "@clack/prompts";
import { ADAPTERS } from "../adapters/registry.js";
import { fetchModelPricing, chatModels, isFree, pickDefaultModel, gatewayClaudeSupport } from "../core/litegate-api.js";
import { serviceInstall, serviceStatus } from "../bridge/service.js";
import { BRIDGE_PORT, probeBridge } from "../bridge/server.js";
import type { LiteGateModel } from "../types.js";

const BASE_ANTHROPIC = "https://www.litechipcloud.cn";
const BASE_OPENAI = "https://www.litechipcloud.cn/v1";

interface InitOptions {
  mode: string;
  key?: string;
  tools?: string;
  dryRun?: boolean;
  yes?: boolean;
  enableBridge?: boolean;
}

export async function runInit(opts: InitOptions): Promise<void> {
  p.intro("LiteGate Cli · 一条命令接入全部 AI 编程工具");

  // 1. 拉取模型目录（公开接口，无需 Key）
  const s0 = p.spinner();
  s0.start("获取 LiteGate 模型目录…");
  let models: LiteGateModel[];
  try {
    models = await fetchModelPricing();
    s0.stop(`LiteGate 模型目录：${models.length} 个（其中免费 ${models.filter(isFree).length} 个）`);
  } catch (e) {
    s0.stop("获取模型目录失败");
    p.log.error(String(e));
    process.exit(1);
  }
  const chat = chatModels(models);

  // 2. Key
  let apiKey = opts.key ?? "";
  if (!apiKey) {
    const r = await p.text({
      message: "粘贴 LiteGate API Key（sk-lcc-…，Console 词元页创建）",
      placeholder: "sk-lcc-…",
      validate: (v) => (v.startsWith("sk-") && v.length > 20) ? undefined : "Key 格式不正确（应以 sk- 开头）",
    });
    if (p.isCancel(r)) { p.cancel("已取消"); process.exit(0); }
    apiKey = r as string;
  }

  // 3. 检测工具
  const s1 = p.spinner();
  s1.start("检测本机 AI 编程工具…");
  const results = ADAPTERS.map((a) => ({ adapter: a, info: a.detect() }));
  s1.stop("检测完成");
  const present = results.filter((r) => r.info.present);
  if (present.length === 0) {
    p.log.warn("未检测到任何受支持的 AI 编程工具");
    process.exit(0);
  }

  let toolIds: string[];
  if (opts.tools) {
    toolIds = opts.tools.split(",").map((x) => x.trim()).filter(Boolean);
    const unknown = toolIds.filter((id) => !present.some((r) => r.info.id === id));
    if (unknown.length) { p.log.error(`未检测到工具：${unknown.join(", ")}`); process.exit(1); }
  } else {
    const selected = await p.multiselect({
      message: "选择要接入 LiteGate 的工具",
      options: present.map((r) => ({
        value: r.info.id,
        label: `${r.info.name}`,
        hint: r.info.configPath,
      })),
      required: true,
    });
    if (p.isCancel(selected)) { p.cancel("已取消"); process.exit(0); }
    toolIds = selected as string[];
  }

  const mode = (opts.mode === "replace" ? "replace" : "increment") as "replace" | "increment";
  if (!opts.yes && !opts.dryRun) {
    const ok = await p.confirm({
      message: `将以 ${mode === "increment" ? "增量" : "替换"}模式写入 ${toolIds.length} 个工具（自动备份，可 rollback），继续？`,
    });
    if (p.isCancel(ok) || !ok) { p.cancel("已取消"); process.exit(0); }
  }

  // 3.5 bridge 决策（在写配置之前完成——先装好并验证 bridge，再写桌面端 profile 指向它，
  // 避免装完服务才发现配置写不进去留下孤儿服务；评审采纳：dry-run 绝不安装，--yes 不隐式装常驻）。
  // 语义：桌面端只认 claude-* 名（客户端源码硬校验），网关无 claude 别名时需要本地转译层。
  let desktopBase = BASE_ANTHROPIC;
  const wantsDesktop = toolIds.includes("claude-desktop");
  let claudeSupport: "supported" | "unsupported" | "unknown" = "supported";
  if (wantsDesktop) {
    const s3 = p.spinner();
    s3.start("检测网关 claude-* 模型支持…");
    claudeSupport = await gatewayClaudeSupport(BASE_ANTHROPIC, apiKey);
    s3.stop(claudeSupport === "supported" ? "网关支持 claude-* 模型（直连即可）" : claudeSupport === "unsupported" ? "网关无 claude-* 别名" : "无法验证网关 claude-* 支持（网络原因）");
    if (claudeSupport === "unsupported" && !opts.dryRun) {
      let enable = opts.enableBridge === true;
      if (!opts.yes && opts.enableBridge === undefined) {
        const r = await p.confirm({
          message: `网关暂无 claude-* 别名，桌面端直连将报 400。是否启用本地转译（litegate bridge，127.0.0.1:${BRIDGE_PORT} 常驻服务，key 透传不落盘）？`,
        });
        if (p.isCancel(r)) { p.cancel("已取消"); process.exit(0); }
        enable = r as boolean;
      }
      if (enable) {
        const s4 = p.spinner();
        s4.start("安装并启动 bridge 常驻服务…");
        try {
          serviceInstall();
          let ready = false;
          for (let i = 0; i < 16 && !ready; i++) {
            ready = await probeBridge();
            if (!ready) await new Promise((r) => setTimeout(r, 500));
          }
          const st = await serviceStatus();
          if (!ready || !st.loaded) throw new Error(st.detail);
          s4.stop(`bridge 就绪（http://127.0.0.1:${BRIDGE_PORT}）`);
          desktopBase = `http://127.0.0.1:${BRIDGE_PORT}`;
        } catch (e) {
          s4.stop("bridge 安装失败");
          p.log.warn(`${(e as Error).message}——本次按直连写入（对话将报 400，可稍后手动 litegate bridge install）`);
        }
      }
    }
  }

  const s2 = p.spinner();
  const outResults: { tool: string; ok: boolean; changes: string[]; skipped?: string; error?: string }[] = [];
  s2.start("配置中…");
  for (const id of toolIds) {
    const r = results.find((x) => x.info.id === id)!;
    try {
      const res = await r.adapter.configure({
        apiKey,
        // claude-desktop：bridge 启用时写本地地址（模型名在 bridge 改写），否则直连网关
        baseUrlAnthropic: id === "claude-desktop" ? desktopBase : BASE_ANTHROPIC,
        baseUrlOpenAI: BASE_OPENAI,
        models,
        chatModels: chat,
        defaultModelKey: pickDefaultModel(chat),
        mode,
        dryRun: !!opts.dryRun,
      }, r.info);
      outResults.push({ tool: r.info.name, ok: res.ok, changes: res.changes, skipped: res.skipped, error: res.error });
    } catch (e) {
      outResults.push({ tool: r.info.name, ok: false, changes: [], error: String(e) });
    }
  }
  s2.stop("配置完成");

  // 4. Claude Desktop 专项提示
  if (wantsDesktop) {
    if (desktopBase !== BASE_ANTHROPIC) {
      p.log.info(`Claude Desktop: 已走本地转译（${desktopBase}，claude-* → LiteGate 在售模型；管理：litegate bridge status / uninstall）`);
    } else if (claudeSupport === "unsupported") {
      p.log.warn("Claude Desktop: 网关无 claude-* 别名且未启用本地转译——桌面端对话将报 400。后续可 `litegate bridge install` 并重跑 init，或在网关侧配置 claude 别名（litellm router_settings.model_group_alias）");
    } else if (claudeSupport === "unknown") {
      p.log.warn("Claude Desktop: 无法验证网关 claude-* 支持（网络原因），接入后请实测一次对话");
    }
  }

  // 5. 汇总
  for (const r of outResults) {
    if (r.error) { p.log.error(`${r.tool}: ${r.error}`); continue; }
    if (r.skipped) { p.log.warn(`${r.tool}: ${r.skipped}`); continue; }
    p.log.success(`${r.tool}: ${r.changes.join("，") || "无变更"}`);
  }
  p.log.info(opts.dryRun ? "（dry-run：未写入任何文件）" : "提示：终端环境变量类配置需重开终端生效；`litegate rollback` 可一键回滚");
  p.outro(`🎉 LiteGate 接入完成 · litechipcloud.cn`);
}
