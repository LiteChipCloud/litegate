import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const { ensureTmpHome } = await import("../helpers/tmp-home.js");
  const dir = ensureTmpHome();
  const fake = { ...actual, homedir: () => dir } as typeof actual;
  return { ...fake, default: fake };
});

import fs from "node:fs";
import path from "node:path";
import {
  patchClaudeCode,
  patchCodex,
  patchZCode,
} from "../../src/commands/switch.js";
import { litegateState } from "../../src/commands/status.js";
import { readJSON, sampleChatModels } from "../helpers/fixtures.js";
import { tmpHome } from "../helpers/tmp-home.js";

// patch 函数只用 modelKey/modelName/type/contextWindow，样例数据直接可用
const chat = sampleChatModels().map((m) => ({
  modelKey: m.modelKey, modelName: m.modelName, type: m.type, contextWindow: m.contextWindow,
}));

const seedClaude = (baseUrl?: string) => {
  const p = path.join(tmpHome(), ".claude", "settings.json");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const obj: any = { env: {} };
  if (baseUrl !== undefined) obj.env.ANTHROPIC_BASE_URL = baseUrl;
  obj.env.ANTHROPIC_AUTH_TOKEN = "sk-lcc-test-key-000000000000";
  fs.writeFileSync(p, JSON.stringify(obj));
  return p;
};

beforeEach(() => {
  for (const d of [".claude", ".codex", ".zcode", ".litegate"]) {
    fs.rmSync(path.join(tmpHome(), d), { recursive: true, force: true });
  }
});

describe("switch patchClaudeCode（P0 守门 + P1 picker 刷新）", () => {
  it("🔴 守门：BASE_URL 指向本地代理（127.0.0.1:3456，CCR 场景）→ guard 且文件一字不动", () => {
    const p = seedClaude("http://127.0.0.1:3456");
    const before = fs.readFileSync(p, "utf8");

    const r = patchClaudeCode("glm-5.3", chat);

    expect(r.state).toBe("guard");
    expect(r.reason).toContain("不自动改写");
    expect(fs.readFileSync(p, "utf8")).toBe(before); // 一字不动
  });

  it("🔴 守门：BASE_URL 指向其他网关 → guard；未设 BASE_URL（纯本地用）→ 正常改写", () => {
    const p = seedClaude("https://api.other-gw.com");
    expect(patchClaudeCode("glm-5.3", chat).state).toBe("guard");

    const p2 = seedClaude(undefined);
    const r2 = patchClaudeCode("glm-5.3", chat);
    expect(r2.state).toBe("patched");
    expect(readJSON(p2).model).toBe("glm-5.3");
  });

  it("LiteGate 直连 → patched：model 切换 + modelPicker 刷新（默认标注 + 死条目清理）", () => {
    const p = seedClaude("https://www.litechipcloud.cn");
    // 预置过期 picker：含已下线模型（死条目）、默认标注指向旧模型
    const obj = readJSON(p);
    obj.modelPicker = {
      options: [
        { model: "glm-5.3-flash", label: "GLM-5.3-Flash · 1M（默认）" },
        { model: "claude-sonnet-5-5", label: "Claude Sonnet 5.5（已下线死条目）" },
      ],
    };
    fs.writeFileSync(p, JSON.stringify(obj));

    const r = patchClaudeCode("glm-5.3", chat);

    expect(r.state).toBe("patched");
    const after = readJSON(p);
    expect(after.model).toBe("glm-5.3");
    expect(after.modelPicker.options.map((o: any) => o.model)).not.toContain("claude-sonnet-5-5"); // 死条目被清
    expect(after.modelPicker.options.filter((o: any) => o.label.includes("（默认）"))).toHaveLength(1);
    expect(after.modelPicker.options.find((o: any) => o.model === "glm-5.3").label).toContain("（默认）");
    // 备份产生
    expect(fs.readdirSync(path.dirname(p)).some((f) => f.includes("bak-litegate"))).toBe(true);
  });

  it("settings.json 非法 JSON → guard 拒绝；无配置文件 → missing", () => {
    const p = seedClaude("https://www.litechipcloud.cn");
    fs.writeFileSync(p, "{broken");
    expect(patchClaudeCode("glm-5.3", chat).state).toBe("guard");

    fs.rmSync(path.dirname(p), { recursive: true, force: true });
    expect(patchClaudeCode("glm-5.3", chat).state).toBe("missing");
  });
});

describe("switch patchCodex / patchZCode 守门", () => {
  it("codex：无 LiteGate 托管段 → guard；有 → patched 且模型目录同步刷新", () => {
    fs.mkdirSync(path.join(tmpHome(), ".codex"), { recursive: true });
    const p = path.join(tmpHome(), ".codex", "config.toml");
    fs.writeFileSync(p, 'model_provider = "other"\n');
    expect(patchCodex("glm-5.3", sampleChatModels()).state).toBe("guard");

    fs.writeFileSync(p, '# >>> LiteGate begin <<<\nmodel_provider = "litegate"\nmodel = "glm-5.3-flash"\n# <<< LiteGate end <<<\n');
    const r = patchCodex("glm-5.3", sampleChatModels());
    expect(r.state).toBe("patched");
    expect(fs.readFileSync(p, "utf8")).toContain('model = "glm-5.3"');
    expect(fs.existsSync(path.join(tmpHome(), ".codex", "litegate-model-catalog.json"))).toBe(true); // 目录刷新
  });

  it("zcode：无 LiteGate provider → guard；有 → patched 且 personalModelIds 全量刷新（清死条目）", () => {
    fs.mkdirSync(path.join(tmpHome(), ".zcode", "v2"), { recursive: true });
    const p = path.join(tmpHome(), ".zcode", "v2", "provider_config.json");
    const seed = (ids: string[]) => {
      fs.writeFileSync(p, JSON.stringify({
        config: { providerConfigRules: { providerRules: [{ providerName: "LiteGate", config: { access: { apiKey: "k" }, personalModelIds: ids, modelOrder: ids } }] } },
      }));
    };
    fs.writeFileSync(p, JSON.stringify({ config: { providerConfigRules: { providerRules: [] } } }));
    expect(patchZCode("glm-5.3", chat.map((m) => m.modelKey)).state).toBe("guard");

    seed(["glm-5.3-flash", "claude-sonnet-5-5"]); // 含死条目
    const r = patchZCode("glm-5.3", chat.map((m) => m.modelKey));
    expect(r.state).toBe("patched");
    const ids = readJSON(p).config.providerConfigRules.providerRules[0].config.personalModelIds;
    expect(ids[0]).toBe("glm-5.3"); // 新默认置顶
    expect(ids).not.toContain("claude-sonnet-5-5"); // 死条目被清
    expect(ids).toContain("glm-5.3-flash"); // 在售保留
  });
});

describe("status litegateState 三态（P2 间接接入承认）", () => {
  it("回环 BASE_URL（CCR 分流）→ 经本地代理接入（上游未验证）——不再误报未接入", () => {
    for (const b of ["http://127.0.0.1:3456", "http://localhost:8080", "http://[::1]:3456"]) {
      expect(litegateState(["ANTHROPIC_BASE_URL != https://www.litechipcloud.cn"], b)).toBe("经本地代理接入（上游未验证）");
    }
  });

  it("直连 LiteGate + verify 空 → 已接入；其他 BASE_URL → 未接入；含相似数字的域名不误判回环", () => {
    expect(litegateState([], "https://www.litechipcloud.cn")).toBe("已接入 ✓");
    expect(litegateState(["x"], "https://api.other.com")).toBe("未接入");
    expect(litegateState(["x"], "https://api.127.0.0.1.example.com")).toBe("未接入"); // 相似数字域名不误判
    // base=null（无 BASE_URL）时 verify 必报缺失，errs 不会为空——现实组合校验
    expect(litegateState(["ANTHROPIC_BASE_URL 缺失"], null)).toBe("未接入");
  });
});
