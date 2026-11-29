/**
 * Mobile-First Persona v2 Hub (`src/ui/persona-hub.ts`):
 *  - Quick switch with badges (`▶ 当前`, `★ 绑定本卡`, `● 全局默认`, `🎭 伪装中`)
 *  - AI world-matched persona generator (`completeWithRegistry` + `extractJsonObject`)
 *  - Full field-by-field editor (`ctx.ui.editor()` for multi-line fields, disguise layer,
 *    card binding, global default, skills, starting items, secrets, and Persona Lorebook)
 *  - Manual creation with collision-free IDs & Character-to-Persona conversion (`{{char}}` <-> `{{user}}`)
 */

import type {
  CompiledCard,
  CompiledLoreEntry,
  PersonaDisguise,
  PersonaProfile,
  PersonaSkill,
  PiExtensionContext,
  RpTxEntry,
  SessionRpState,
} from "../types.js";
import { deletePersona, loadPersonas, savePersona } from "../storage/workspace-store.js";
import { saveUiPrefs } from "./file-picker.js";
import { canCompleteWithRegistry, completeWithRegistry, extractJsonObject, resolveSidecarModel } from "../engine/llm-helper.js";
import { extractEntryEntities } from "../parser/lore-compiler.js";
import { syncPersonaGameplayState } from "./actions.js";

export interface PersonaHubRuntime {
  getState(): SessionRpState;
  getCard(): CompiledCard | null;
  commitTx(tx: RpTxEntry): void;
  refreshHud(ctx: PiExtensionContext): void;
}

function makeUniquePersonaId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20) || "p";
  const suffix = `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`;
  return `persona_${slug}_${suffix}`;
}

function clipPreview(text: string | undefined, maxLen = 28): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

async function editMultiLineText(
  ctx: PiExtensionContext,
  title: string,
  initial: string,
): Promise<string | undefined> {
  if (typeof ctx.ui.editor === "function") {
    return await ctx.ui.editor(title, initial);
  }
  return await ctx.ui.input(title, initial);
}

function swapCharAndUserMacros(text: string): string {
  if (!text) return "";
  const SENTINEL = "\u0000__CHAR_MACRO__\u0000";
  return text
    .replace(/\{\{char\}\}/gi, SENTINEL)
    .replace(/\{\{user\}\}/gi, "{{char}}")
    .replace(new RegExp(SENTINEL, "g"), "{{user}}");
}

function formatPersonaOption(
  p: PersonaProfile,
  activeId: string,
  cardSlug: string | null,
): string {
  const badges: string[] = [];
  if (p.id === activeId) badges.push("▶ 当前");
  if (cardSlug && p.boundCardSlugs?.includes(cardSlug)) badges.push("★ 绑定本卡");
  if (p.isDefault) badges.push("● 全局默认");
  if (p.disguise?.active) badges.push(`🎭 伪装:${p.disguise.coverName}`);
  const badgeStr = badges.length > 0 ? `[${badges.join(" · ")}] ` : "🧑 ";
  const sub = p.title || clipPreview(p.description, 26);
  return `${badgeStr}${p.name}${sub ? ` — ${sub}` : ""}`;
}

function commitPersonaAndSave(
  rt: PersonaHubRuntime,
  ctx: PiExtensionContext,
  persona: PersonaProfile,
  switchActive: boolean,
  mode: "switch" | "edit" = "switch",
): void {
  const updated: PersonaProfile = { ...persona, updatedAt: new Date().toISOString() };
  savePersona(ctx.cwd, updated, "library");
  if (switchActive) {
    saveUiPrefs({ lastPersonaId: updated.id });
    if (rt.getState().active) {
      const prevPersona = rt.getState().currentPersona;
      rt.commitTx({ kind: "persona_set", persona: updated });
      syncPersonaGameplayState(rt, updated, { prevPersona, mode });
      rt.refreshHud(ctx);
    }
  }
}

async function editPersonaSkills(
  ctx: PiExtensionContext,
  persona: PersonaProfile,
): Promise<boolean> {
  let changed = false;
  while (true) {
    const skills = persona.skills ?? [];
    const opts = [
      "+ 新增技能 / 专长",
      ...skills.map((sk, i) => {
        const mod = typeof sk.modifier === "number" ? ` (${sk.modifier >= 0 ? "+" : ""}${sk.modifier})` : "";
        const lvl = sk.level ? ` [${sk.level}]` : "";
        return `${i + 1}. ${sk.name}${lvl}${mod}${sk.note ? ` — ${clipPreview(sk.note, 20)}` : ""}`;
      }),
      "← 返回马甲编辑",
    ];
    const pick = await ctx.ui.select(`🎯 技能与检定加值（${skills.length} 项）`, opts);
    if (!pick || pick.startsWith("←")) return changed;

    if (pick.startsWith("+")) {
      const nameRaw = await ctx.ui.input("技能名称（如：潜行 / 剑术 / 嘴炮 / 医术）", "");
      if (nameRaw === undefined) continue;
      const name = nameRaw.trim();
      if (!name) continue;
      const levelRaw = await ctx.ui.input("熟练等级（可选，如：精通 / 大师）", "");
      if (levelRaw === undefined) continue;
      const modRaw = await ctx.ui.input("掷骰检定加值（整数，如 2 或 -1，留空无）", "");
      if (modRaw === undefined) continue;
      const noteRaw = await ctx.ui.input("简短说明（可选）", "");
      if (noteRaw === undefined) continue;
      const modNum = modRaw.trim() !== "" && Number.isFinite(Number(modRaw.trim())) ? Math.trunc(Number(modRaw.trim())) : undefined;
      const nextSkill: PersonaSkill = {
        name,
        ...(levelRaw.trim() ? { level: levelRaw.trim() } : {}),
        ...(modNum !== undefined ? { modifier: modNum } : {}),
        ...(noteRaw.trim() ? { note: noteRaw.trim() } : {}),
      };
      persona.skills = [...skills, nextSkill];
      changed = true;
    } else {
      const idx = opts.indexOf(pick) - 1;
      const chosen = skills[idx];
      if (!chosen) continue;
      const act = await ctx.ui.select(`技能：${chosen.name}`, [
        "✏️ 修改加值与说明",
        "🗑 删除此技能",
        "← 返回",
      ]);
      if (!act || act.startsWith("←")) continue;
      if (act.startsWith("🗑")) {
        persona.skills = skills.filter((_, i) => i !== idx);
        changed = true;
      } else if (act.startsWith("✏️")) {
        const modRaw = await ctx.ui.input("掷骰检定加值（整数，留空清除）", chosen.modifier !== undefined ? String(chosen.modifier) : "");
        if (modRaw === undefined) continue;
        const noteRaw = await ctx.ui.input("简短说明", chosen.note ?? "");
        if (noteRaw === undefined) continue;
        const modNum = modRaw.trim() !== "" && Number.isFinite(Number(modRaw.trim())) ? Math.trunc(Number(modRaw.trim())) : undefined;
        const nextList = [...skills];
        nextList[idx] = {
          ...chosen,
          modifier: modNum,
          note: noteRaw.trim() || undefined,
        };
        persona.skills = nextList;
        changed = true;
      }
    }
  }
}

async function editPersonaStartingItems(
  ctx: PiExtensionContext,
  persona: PersonaProfile,
): Promise<boolean> {
  let changed = false;
  while (true) {
    const items = persona.startingItems ?? [];
    const opts = [
      "+ 新增初始携带物品",
      ...items.map((it, i) => `${i + 1}. ${it.item} ×${it.qty}${it.note ? `（${clipPreview(it.note, 20)}）` : ""}`),
      "← 返回马甲编辑",
    ];
    const pick = await ctx.ui.select(`🎒 初始携带物品（${items.length} 项）`, opts);
    if (!pick || pick.startsWith("←")) return changed;

    if (pick.startsWith("+")) {
      const nameRaw = await ctx.ui.input("物品名称", "");
      if (nameRaw === undefined) continue;
      const item = nameRaw.trim();
      if (!item) continue;
      const qtyRaw = await ctx.ui.input("数量", "1");
      if (qtyRaw === undefined) continue;
      const qty = Math.max(1, Math.trunc(Number(qtyRaw.trim()) || 1));
      const noteRaw = await ctx.ui.input("物品备注/用途（可选）", "");
      if (noteRaw === undefined) continue;
      persona.startingItems = [...items, { item, qty, ...(noteRaw.trim() ? { note: noteRaw.trim() } : {}) }];
      changed = true;
    } else {
      const idx = opts.indexOf(pick) - 1;
      const chosen = items[idx];
      if (!chosen) continue;
      const act = await ctx.ui.select(`🎒 ${chosen.item} ×${chosen.qty}`, [
        "🔢 修改数量",
        "📝 修改备注",
        "🗑 移除该物品",
        "← 返回",
      ]);
      if (!act || act.startsWith("←")) continue;
      if (act.startsWith("🔢")) {
        const qtyRaw = await ctx.ui.input(`修改「${chosen.item}」初始数量`, String(chosen.qty));
        if (qtyRaw === undefined) continue;
        const qty = Math.max(1, Math.trunc(Number(qtyRaw.trim()) || 1));
        persona.startingItems = items.map((it, i) => (i === idx ? { ...it, qty } : it));
        changed = true;
      } else if (act.startsWith("📝")) {
        const noteRaw = await ctx.ui.input(`修改「${chosen.item}」备注`, chosen.note ?? "");
        if (noteRaw === undefined) continue;
        persona.startingItems = items.map((it, i) =>
          i === idx ? { item: it.item, qty: it.qty, ...(noteRaw.trim() ? { note: noteRaw.trim() } : {}) } : it,
        );
        changed = true;
      } else if (act.startsWith("🗑")) {
        persona.startingItems = items.filter((_, i) => i !== idx);
        changed = true;
      }
    }
  }
}

async function editPersonaDisguise(
  ctx: PiExtensionContext,
  persona: PersonaProfile,
): Promise<boolean> {
  let changed = false;
  while (true) {
    const d = persona.disguise;
    const statusLabel = d?.active ? `● 伪装中（化名：${d.coverName}）` : d ? `○ 已暂停（上次化名：${d.coverName}）` : "○ 未设置伪装";
    const opts = [
      d?.active ? "🔓 解除当前伪装（恢复真身）" : d ? "🎭 重新启用已保存的伪装" : "🎭 新建并启用伪装身份",
      "✏️ 编辑伪装化名、外貌与表面身份",
      ...(d ? [`👁 管理已识破伪装的 NPC（${d.seenThroughBy.length} 人）`] : []),
      ...(d ? ["🗑 清除伪装配置"] : []),
      "← 返回马甲编辑",
    ];
    const pick = await ctx.ui.select(`🎭 伪装与潜伏身份 · ${statusLabel}`, opts);
    if (!pick || pick.startsWith("←")) return changed;

    if (pick.startsWith("🔓")) {
      if (d) {
        persona.disguise = { ...d, active: false };
        changed = true;
        ctx.ui.notify("已解除伪装，恢复真实马甲身份。", "info");
      }
    } else if (pick.startsWith("🎭 重新启用")) {
      if (d) {
        persona.disguise = { ...d, active: true };
        changed = true;
        ctx.ui.notify(`已启用伪装：${d.coverName}`, "info");
      }
    } else if (pick.startsWith("🎭 新建") || pick.startsWith("✏️")) {
      const coverNameRaw = await ctx.ui.input("伪装化名（NPC 看到的称呼）", d?.coverName ?? "");
      if (coverNameRaw === undefined) continue;
      const coverName = coverNameRaw.trim();
      if (!coverName) continue;
      const coverIdRaw = await ctx.ui.input("表面身份/来历（如：落魄游医 / 商会学徒）", d?.coverIdentity ?? "");
      if (coverIdRaw === undefined) continue;
      const coverAppRaw = await ctx.ui.input("伪装外貌与衣着（可选）", d?.coverAppearance ?? "");
      if (coverAppRaw === undefined) continue;
      const nextDisguise: PersonaDisguise = {
        active: true,
        coverName,
        coverIdentity: coverIdRaw.trim() || "匿名旅人",
        ...(coverAppRaw.trim() ? { coverAppearance: coverAppRaw.trim() } : {}),
        seenThroughBy: d?.seenThroughBy ?? [],
      };
      persona.disguise = nextDisguise;
      changed = true;
      ctx.ui.notify(`已保存并启用伪装：${coverName}`, "info");
    } else if (pick.startsWith("👁") && d) {
      const raw = await ctx.ui.input("已识破伪装的 NPC 名单（逗号分隔，留空表示无人识破）", d.seenThroughBy.join(", "));
      if (raw === undefined) continue;
      const list = raw
        .split(/[,，、]+/)
        .map((x) => x.trim())
        .filter(Boolean);
      persona.disguise = { ...d, seenThroughBy: list };
      changed = true;
    } else if (pick.startsWith("🗑")) {
      persona.disguise = undefined;
      changed = true;
      ctx.ui.notify("已清除伪装配置。", "info");
    }
  }
}

async function editPersonaLorebook(
  ctx: PiExtensionContext,
  persona: PersonaProfile,
): Promise<boolean> {
  let changed = false;
  while (true) {
    const entries = persona.loreEntries ?? [];
    const opts = [
      "+ 新增马甲专属世界书条目",
      ...entries.map(
        (e, i) => `${i + 1}. ${e.enabled ? "●" : "○"} ${e.constant ? "[常驻]" : "[动态]"} ${e.title}${e.keys.length ? ` (${e.keys.slice(0, 3).join("/")})` : ""}`,
      ),
      "← 返回马甲编辑",
    ];
    const pick = await ctx.ui.select(`📚 马甲专属世界书（${entries.length} 条，跨卡随马甲生效）`, opts);
    if (!pick || pick.startsWith("←")) return changed;

    if (pick.startsWith("+")) {
      const titleRaw = await ctx.ui.input("条目标题（如：家传玉佩 / 师门往事 / 暗杀技法）", "");
      if (titleRaw === undefined) continue;
      const title = titleRaw.trim();
      if (!title) continue;
      const keysRaw = await ctx.ui.input("触发关键词（逗号分隔，留空则常驻）", title);
      if (keysRaw === undefined) continue;
      const contentRaw = await editMultiLineText(ctx, `编辑马甲世界书：${title}`, "");
      if (contentRaw === undefined) continue;
      const content = contentRaw.trim();
      if (!content) continue;
      const keys = keysRaw
        .split(/[,，、]+/)
        .map((k) => k.trim())
        .filter(Boolean);
      const entry: CompiledLoreEntry = {
        id: `plore_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        title,
        content,
        enabled: true,
        constant: keys.length === 0,
        manualRecallOnly: false,
        keys,
        secondaryKeys: [],
        excludeKeys: [],
        selective: false,
        selectiveLogic: "AND_ANY",
        useRegex: false,
        caseSensitive: false,
        matchWholeWords: false,
        priority: 100,
        position: 1,
        depthHint: 0,
        pinned: false,
        lowBudgetPriority: false,
        stickyTurns: 0,
        stickyPermanent: false,
        cooldownTurns: 0,
        oneShot: false,
        probability: 100,
        useProbability: false,
        groupWeight: 100,
        noGraphSpread: false,
        graphSecondHopOnly: false,
        staticPrebound: false,
        scope: "persona",
        entities: extractEntryEntities(title, keys),
      };
      persona.loreEntries = [...entries, entry];
      changed = true;
      ctx.ui.notify(`已添加马甲世界书条目：${title}`, "info");
    } else {
      const idx = opts.indexOf(pick) - 1;
      const entry = entries[idx];
      if (!entry) continue;
      const act = await ctx.ui.select(`条目：${entry.title}`, [
        entry.enabled ? "⏸ 停用此条目" : "▶ 启用此条目",
        "✏️ 编辑正文内容",
        "🗑 删除此条目",
        "← 返回",
      ]);
      if (!act || act.startsWith("←")) continue;
      if (act.startsWith("⏸") || act.startsWith("▶")) {
        const next = [...entries];
        next[idx] = { ...entry, enabled: !entry.enabled };
        persona.loreEntries = next;
        changed = true;
      } else if (act.startsWith("✏️")) {
        const edited = await editMultiLineText(ctx, `编辑：${entry.title}`, entry.content);
        if (edited !== undefined && edited.trim()) {
          const next = [...entries];
          next[idx] = {
            ...entry,
            content: edited.trim(),
            entities: extractEntryEntities(entry.title, entry.keys),
          };
          persona.loreEntries = next;
          changed = true;
        }
      } else if (act.startsWith("🗑")) {
        const ok = await ctx.ui.confirm("删除条目？", `删除马甲世界书条目「${entry.title}」？`);
        if (ok) {
          persona.loreEntries = entries.filter((_, i) => i !== idx);
          changed = true;
        }
      }
    }
  }
}

async function editPersonaFlow(
  rt: PersonaHubRuntime,
  ctx: PiExtensionContext,
  target: PersonaProfile,
): Promise<void> {
  const draft: PersonaProfile = {
    ...target,
    aliases: [...(target.aliases ?? [])],
    skills: [...(target.skills ?? [])],
    startingItems: [...(target.startingItems ?? [])],
    secrets: [...(target.secrets ?? [])],
    boundCardSlugs: [...(target.boundCardSlugs ?? [])],
    loreEntries: [...(target.loreEntries ?? [])],
    ...(target.disguise ? { disguise: { ...target.disguise, seenThroughBy: [...target.disguise.seenThroughBy] } } : {}),
  };

  const persistIfActive = () => {
    const isCurrent = rt.getState().currentPersona.id === draft.id;
    commitPersonaAndSave(rt, ctx, draft, isCurrent, "edit");
  };

  while (true) {
    const card = rt.getCard();
    const isBound = Boolean(card && draft.boundCardSlugs?.includes(card.slug));
    const disguiseStatus = draft.disguise?.active ? `● ${draft.disguise.coverName}` : "○ 未开启";

    const pick = await ctx.ui.select(`✏️ 编辑马甲：${draft.name}${draft.title ? ` (${draft.title})` : ""}`, [
      `🏷 名称 / 副标题 / 代词（${draft.name}${draft.pronouns ? ` · ${draft.pronouns}` : ""}）`,
      `📝 核心设定与背景（${clipPreview(draft.description, 24) || "未填写"}）`,
      `👤 外貌与默认着装（${clipPreview(draft.appearance || draft.defaultAttire, 24) || "未填写"}）`,
      `🎙 说话口吻与风格（${clipPreview(draft.voiceStyle, 24) || "未填写"}）`,
      `🔖 别名 / 绰号（${(draft.aliases ?? []).join("、") || "无"}）`,
      `🎯 技能与检定加值（${(draft.skills ?? []).length} 项）`,
      `🎒 初始携带物品（${(draft.startingItems ?? []).length} 项）`,
      `🔒 隐藏秘密 / 认知盲区（${(draft.secrets ?? []).length} 条）`,
      `🎭 伪装与潜伏身份（${disguiseStatus}）`,
      `📚 马甲专属世界书（${(draft.loreEntries ?? []).length} 条）`,
      ...(card ? [`📌 ${isBound ? "解绑" : "绑定"}当前会话角色卡`] : []),
      `⭐ ${draft.isDefault ? "取消" : "设为"}全局默认马甲`,
      "← 返回马甲中心",
    ]);
    if (!pick || pick.startsWith("←")) return;

    if (pick.startsWith("🏷")) {
      const nameRaw = await ctx.ui.input("玩家角色名称", draft.name);
      if (nameRaw === undefined) continue;
      if (nameRaw.trim()) draft.name = nameRaw.trim();
      const titleRaw = await ctx.ui.input("列表副标题（仅展示用，可留空）", draft.title ?? "");
      if (titleRaw === undefined) continue;
      draft.title = titleRaw.trim() || undefined;
      const pronRaw = await ctx.ui.input("人称代词（如：他/他、她/她、they/them，可留空）", draft.pronouns ?? "");
      if (pronRaw === undefined) continue;
      draft.pronouns = pronRaw.trim() || undefined;
      persistIfActive();
    } else if (pick.startsWith("📝")) {
      const edited = await editMultiLineText(ctx, `编辑「${draft.name}」核心设定`, draft.description);
      if (edited === undefined) continue;
      draft.description = edited.trim();
      persistIfActive();
    } else if (pick.startsWith("👤")) {
      const appEdited = await editMultiLineText(ctx, `编辑「${draft.name}」外貌特征`, draft.appearance ?? "");
      if (appEdited === undefined) continue;
      draft.appearance = appEdited.trim() || undefined;
      const attireRaw = await ctx.ui.input("默认着装（开局自动同步到物理状态）", draft.defaultAttire ?? "");
      if (attireRaw === undefined) continue;
      draft.defaultAttire = attireRaw.trim() || undefined;
      persistIfActive();
    } else if (pick.startsWith("🎙")) {
      const voiceEdited = await editMultiLineText(
        ctx,
        `编辑「${draft.name}」说话口吻与习惯（用于 /rp imp 代写）`,
        draft.voiceStyle ?? "",
      );
      if (voiceEdited === undefined) continue;
      draft.voiceStyle = voiceEdited.trim() || undefined;
      persistIfActive();
    } else if (pick.startsWith("🔖")) {
      const raw = await ctx.ui.input("别名/绰号（逗号分隔，防误判为 NPC）", (draft.aliases ?? []).join(", "));
      if (raw === undefined) continue;
      draft.aliases = raw
        .split(/[,，、]+/)
        .map((x) => x.trim())
        .filter(Boolean);
      persistIfActive();
    } else if (pick.startsWith("🎯")) {
      if (await editPersonaSkills(ctx, draft)) persistIfActive();
    } else if (pick.startsWith("🎒")) {
      if (await editPersonaStartingItems(ctx, draft)) persistIfActive();
    } else if (pick.startsWith("🔒")) {
      const edited = await editMultiLineText(
        ctx,
        `编辑「${draft.name}」隐藏秘密（每行 1 条，仅玩家知情，防 NPC 剧透）`,
        (draft.secrets ?? []).join("\n"),
      );
      if (edited === undefined) continue;
      draft.secrets = edited
        .split(/\r?\n/)
        .map((l) => l.replace(/^[-*•]\s*/, "").trim())
        .filter(Boolean);
      persistIfActive();
    } else if (pick.startsWith("🎭")) {
      if (await editPersonaDisguise(ctx, draft)) persistIfActive();
    } else if (pick.startsWith("📚")) {
      if (await editPersonaLorebook(ctx, draft)) persistIfActive();
    } else if (pick.startsWith("📌") && card) {
      const nextBound = new Set(draft.boundCardSlugs ?? []);
      if (nextBound.has(card.slug)) {
        nextBound.delete(card.slug);
        ctx.ui.notify(`已取消「${draft.name}」与「${card.identity.name}」的绑定。`, "info");
      } else {
        nextBound.add(card.slug);
        ctx.ui.notify(`已将「${draft.name}」绑定到角色卡「${card.identity.name}」。`, "info");
      }
      draft.boundCardSlugs = Array.from(nextBound);
      persistIfActive();
    } else if (pick.startsWith("⭐")) {
      const nextDefault = !draft.isDefault;
      if (nextDefault) {
        const all = loadPersonas(ctx.cwd);
        for (const other of all) {
          if (other.id !== draft.id && other.isDefault) {
            savePersona(ctx.cwd, { ...other, isDefault: false }, "library");
          }
        }
      }
      draft.isDefault = nextDefault;
      persistIfActive();
      ctx.ui.notify(nextDefault ? `已将「${draft.name}」设为全局默认马甲。` : "已取消全局默认马甲。", "info");
    }
  }
}

async function generateAiPersonaForWorld(
  rt: PersonaHubRuntime,
  ctx: PiExtensionContext,
): Promise<PersonaProfile | null> {
  const card = rt.getCard();
  if (!card) {
    ctx.ui.notify("请先加载一张角色卡，再使用 AI 世界适配生成马甲。", "warning");
    return null;
  }
  const state = rt.getState();
  const model = resolveSidecarModel(ctx, state.sidecarModel);
  if (!canCompleteWithRegistry(ctx, model)) {
    ctx.ui.notify("当前环境不支持模型调用，无法 AI 生成马甲。", "warning");
    return null;
  }

  const vibeRaw = await ctx.ui.input(
    "✨ 输入你想扮演的角色方向（可留空由 AI 按世界观自由设计，如：落魄医师、暗藏前朝玉佩）",
    "",
  );
  if (vibeRaw === undefined) return null;
  const vibe = vibeRaw.trim();

  ctx.ui.notify("✨ 正在结合当前世界观生成专属玩家马甲…", "info");

  const wp = card.worldProfile;
  const worldContext = [
    `Card: ${card.identity.name}`,
    wp?.archetype ? `Archetype: ${wp.archetype}` : null,
    state.era ? `Era: ${state.era}` : null,
    wp?.initialLocation ? `Location: ${wp.initialLocation}` : null,
    card.frozen.scenario ? `Scenario:\n${card.frozen.scenario.slice(0, 1800)}` : null,
    card.frozen.description ? `World/Char Excerpt:\n${card.frozen.description.slice(0, 1800)}` : null,
  ]
    .filter(Boolean)
    .join("\n\n");

  const systemPrompt =
    "You are an expert tabletop RPG character designer. Generate a grounded, compelling player persona tailored to the provided story world. " +
    "Match the world's language (Chinese if the card is Chinese, English if English). " +
    "Output ONLY a single JSON object with keys: " +
    'name (string), title (short subtitle string), pronouns (string), aliases (string[]), appearance (string), defaultAttire (string), description (string, 2-4 concise sentences), voiceStyle (string, speech cadence & mannerisms), skills (array of {name, level, modifier: integer -2..5, note}), startingItems (array of {item, qty: integer, note}), secrets (array of 1-2 hidden secret strings).';

  const userPrompt =
    `${worldContext}\n\n` +
    (vibe ? `Player concept preference: ${vibe}\n\n` : "") +
    "Generate the Persona v2 JSON object now:";

  try {
    const raw = await completeWithRegistry(ctx, model, {
      systemPrompt,
      userPrompt,
      maxTokens: 1400,
    });
    const parsed = extractJsonObject<Record<string, unknown>>(raw);
    if (!parsed || typeof parsed.name !== "string" || !parsed.name.trim()) {
      ctx.ui.notify("AI 返回格式无效，请重试。", "warning");
      return null;
    }

    const name = parsed.name.trim();
    const skills: PersonaSkill[] = Array.isArray(parsed.skills)
      ? parsed.skills
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && typeof (x as Record<string, unknown>).name === "string"))
          .slice(0, 6)
          .map((x) => ({
            name: String(x.name).trim(),
            ...(typeof x.level === "string" && x.level.trim() ? { level: x.level.trim() } : {}),
            ...(typeof x.modifier === "number" && Number.isFinite(x.modifier) ? { modifier: Math.max(-5, Math.min(8, Math.trunc(x.modifier))) } : {}),
            ...(typeof x.note === "string" && x.note.trim() ? { note: x.note.trim() } : {}),
          }))
      : [];

    const startingItems = Array.isArray(parsed.startingItems)
      ? parsed.startingItems
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && typeof (x as Record<string, unknown>).item === "string"))
          .slice(0, 6)
          .map((x) => ({
            item: String(x.item).trim(),
            qty: typeof x.qty === "number" && Number.isFinite(x.qty) ? Math.max(1, Math.trunc(x.qty)) : 1,
            ...(typeof x.note === "string" && x.note.trim() ? { note: x.note.trim() } : {}),
          }))
      : [];

    const profile: PersonaProfile = {
      id: makeUniquePersonaId(name),
      name,
      title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : undefined,
      pronouns: typeof parsed.pronouns === "string" && parsed.pronouns.trim() ? parsed.pronouns.trim() : undefined,
      aliases: Array.isArray(parsed.aliases) ? parsed.aliases.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 6) : [],
      appearance: typeof parsed.appearance === "string" && parsed.appearance.trim() ? parsed.appearance.trim() : undefined,
      defaultAttire: typeof parsed.defaultAttire === "string" && parsed.defaultAttire.trim() ? parsed.defaultAttire.trim() : undefined,
      description: typeof parsed.description === "string" ? parsed.description.trim() : "",
      voiceStyle: typeof parsed.voiceStyle === "string" && parsed.voiceStyle.trim() ? parsed.voiceStyle.trim() : undefined,
      skills,
      startingItems,
      secrets: Array.isArray(parsed.secrets) ? parsed.secrets.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 4) : [],
      boundCardSlugs: [card.slug],
      updatedAt: new Date().toISOString(),
    };

    savePersona(ctx.cwd, profile, "library");
    const switchNow = await ctx.ui.confirm(
      `✨ 已生成并保存马甲「${profile.name}」，立即切换？`,
      [
        profile.title ? `头衔：${profile.title}` : null,
        profile.appearance ? `外貌：${profile.appearance}` : null,
        profile.description ? `设定：${profile.description}` : null,
        profile.skills?.length ? `技能：${profile.skills.map((s) => `${s.name}${s.modifier !== undefined ? `(${s.modifier >= 0 ? "+" : ""}${s.modifier})` : ""}`).join("、")}` : null,
        profile.secrets?.length ? `秘密：${profile.secrets.join("；")}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
    );
    if (switchNow) {
      commitPersonaAndSave(rt, ctx, profile, true);
      ctx.ui.notify(`已切换为 AI 生成马甲：${profile.name}`, "info");
    } else {
      ctx.ui.notify(`已保存马甲「${profile.name}」到马甲库。`, "info");
    }
    return profile;
  } catch (err) {
    ctx.ui.notify(`AI 生成马甲失败：${(err as Error).message}`, "error");
    return null;
  }
}

async function createPersonaManually(
  rt: PersonaHubRuntime,
  ctx: PiExtensionContext,
): Promise<PersonaProfile | null> {
  const nameRaw = await ctx.ui.input("玩家角色名称", "旅人");
  if (nameRaw === undefined) return null;
  const name = nameRaw.trim();
  if (!name) return null;

  const descRaw = await editMultiLineText(ctx, `输入「${name}」核心设定/外貌/身份（可留空）`, "");
  if (descRaw === undefined) return null;

  const profile: PersonaProfile = {
    id: makeUniquePersonaId(name),
    name,
    description: descRaw.trim(),
    aliases: [],
    updatedAt: new Date().toISOString(),
  };
  commitPersonaAndSave(rt, ctx, profile, true);
  ctx.ui.notify(`已新建并切换马甲：${profile.name}`, "info");
  return profile;
}

async function convertCurrentCardToPersona(
  rt: PersonaHubRuntime,
  ctx: PiExtensionContext,
): Promise<PersonaProfile | null> {
  const card = rt.getCard();
  if (!card) {
    ctx.ui.notify("当前未加载角色卡，无法转换。", "warning");
    return null;
  }
  const rawDesc = [card.frozen.description, card.frozen.personality]
    .filter((x) => x && x.trim())
    .join("\n\n");
  const swapped = swapCharAndUserMacros(rawDesc).slice(0, 4000);
  const name = card.identity.nickname || card.identity.name;
  const profile: PersonaProfile = {
    id: makeUniquePersonaId(name),
    name,
    title: "由角色卡转换",
    description: swapped,
    aliases: card.identity.nickname && card.identity.nickname !== card.identity.name ? [card.identity.name] : [],
    updatedAt: new Date().toISOString(),
  };
  savePersona(ctx.cwd, profile, "library");
  const switchNow = await ctx.ui.confirm(
    `🔄 已将「${card.identity.name}」转为马甲，立即切换？`,
    `已自动互换 {{char}} ↔ {{user}} 宏（共 ${swapped.length} 字）。`,
  );
  if (switchNow) {
    commitPersonaAndSave(rt, ctx, profile, true);
    ctx.ui.notify(`已切换至转换马甲：${profile.name}`, "info");
  } else {
    ctx.ui.notify(`已保存转换马甲「${profile.name}」到马甲库。`, "info");
  }
  return profile;
}

/** Mobile-first Persona v2 Hub (`/rp persona` & Dashboard Tab 2). */
export async function openPersonaHub(rt: PersonaHubRuntime, ctx: PiExtensionContext): Promise<void> {
  while (true) {
    const state = rt.getState();
    const card = rt.getCard();
    const saved = loadPersonas(ctx.cwd);
    const active = state.currentPersona;
    const cardSlug = card?.slug ?? state.cardSlug ?? null;

    // Sort saved personas: active first, then card-bound, then default, then alphabetical
    const sorted = [...saved].sort((a, b) => {
      const score = (p: PersonaProfile) =>
        (p.id === active.id ? 8 : 0) +
        (cardSlug && p.boundCardSlugs?.includes(cardSlug) ? 4 : 0) +
        (p.isDefault ? 2 : 0);
      return score(b) - score(a) || a.name.localeCompare(b.name);
    });

    const activeInSaved = sorted.find((p) => p.id === active.id);
    const personaRows = sorted.map((p) => formatPersonaOption(p, active.id, cardSlug));

    const header = `🧑 玩家马甲中心（当前：${active.name}${active.disguise?.active ? ` · 🎭${active.disguise.coverName}` : ""}）`;
    const topActions: string[] = [
      `✏️ 编辑当前马甲「${active.name}」（外貌/口吻/技能/秘密/伪装/世界书）`,
      ...(card ? ["✨ AI 为当前世界生成马甲"] : []),
      "➕ 手动新建马甲",
      ...(card ? ["🔄 从当前会话角色卡转马甲"] : []),
    ];

    const options = [...topActions, ...personaRows, "← 返回"];
    const pick = await ctx.ui.select(header, options);
    if (!pick || pick.startsWith("←")) return;

    if (pick.startsWith("✏️")) {
      const target = activeInSaved ?? active;
      await editPersonaFlow(rt, ctx, target);
      continue;
    }
    if (pick.startsWith("✨")) {
      await generateAiPersonaForWorld(rt, ctx);
      continue;
    }
    if (pick.startsWith("➕")) {
      await createPersonaManually(rt, ctx);
      continue;
    }
    if (pick.startsWith("🔄")) {
      await convertCurrentCardToPersona(rt, ctx);
      continue;
    }

    const rowIdx = options.indexOf(pick) - topActions.length;
    const chosen = sorted[rowIdx];
    if (!chosen) continue;

    if (chosen.id === active.id) {
      await editPersonaFlow(rt, ctx, chosen);
      continue;
    }

    const sub = await ctx.ui.select(`🧑 马甲：${chosen.name}`, [
      "▶ 切换为此马甲",
      "✏️ 编辑此马甲",
      "🗑 删除此马甲",
      "← 返回",
    ]);
    if (!sub || sub.startsWith("←")) continue;
    if (sub.startsWith("▶")) {
      commitPersonaAndSave(rt, ctx, chosen, true);
      ctx.ui.notify(`已切换玩家马甲：${chosen.name}`, "info");
    } else if (sub.startsWith("✏️")) {
      await editPersonaFlow(rt, ctx, chosen);
    } else if (sub.startsWith("🗑")) {
      if (chosen.id === state.currentPersona.id) {
        ctx.ui.notify("无法删除当前正在使用的马甲，请先切换其他马甲。", "warning");
        continue;
      }
      const ok = await ctx.ui.confirm("确认删除马甲？", `永久删除「${chosen.name}」？`);
      if (ok) {
        deletePersona(ctx.cwd, chosen.id);
        ctx.ui.notify(`已删除马甲：${chosen.name}`, "info");
      }
    }
  }
}
