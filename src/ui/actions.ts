/**
 * Humanized, interactive action handlers for `/rp` commands and shortcuts.
 *
 * Key guarantees:
 *  - Strictly session-only binding (NEVER writes project-wide auto-activation files!)
 *  - Complete, clean exit (`actionExitRp`) wiping all runtime state, restoring coding tools & clearing HUD
 *  - Effortless file import via interactive file browser + auto-sniffer + batch import + post-import quick-start
 *  - Official Pi SDK compliance for bookmarks (`sessionManager.getLabel(id)` + `type === "label"`),
 *    floor hiding (both `entryId` & deterministic message fingerprint), and rich narrative messages.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { stripInlineDelta } from "../engine/inline-delta.js";
import type {
  CompiledCard,
  CompiledLoreEntry,
  CompiledPreset,
  ContextXRaySnapshot,
  HudMode,
  MemoryBookEntry,
  NarrativePovMode,
  PacingMode,
  ResponseLengthMode,
  PersonaProfile,
  PiExtensionAPI,
  PiExtensionContext,
  PiMessage,
  QuickReplyItem,
  RpTxEntry,
  SessionRpState,
  SettlementMode,
} from "../types.js";
import { unpackFile } from "../parser/unpack.js";
import { compileCharacterCard } from "../parser/card-compiler.js";
import { analyzeCardWithModel, analyzeGiantCardMultiPass, applyAnalyzedProfileToCard, extractHeuristicVoiceAnchor } from "../parser/analyzer.js";
import { applyConsolidationPlan, runMemoryConsolidator } from "../memory/consolidator.js";
import { compileLoreBook, extractEntryEntities } from "../parser/lore-compiler.js";
import { compileSillyTavernPreset } from "../parser/preset.js";
import { evaluateMacros } from "../parser/macros.js";
import { rollDiceCheck } from "../engine/dice.js";
import {
  buildContinuityDirective,
  computeCalendarAnchor,
  detectLifespanProfile,
  parseTimeSpan,
  type ContinuityMode,
} from "../engine/temporal.js";
import { computeMessageFingerprint } from "../engine/state-replay.js";
import { getActiveFacts } from "../memory/bitemporal.js";
import { buildEntityRegistry } from "../memory/entity-registry.js";
import {
  buildEpistemicProjection,
  formatEpistemicProjection,
  type SceneRegister,
} from "../context/epistemic-projection.js";
import {
  canCompleteWithRegistry,
  completeWithRegistry,
  extractJsonObject,
  listRegistryModels,
  resolveSidecarModel,
  stripThinkingBlocks,
} from "../engine/llm-helper.js";
import {
  deleteCompiledCard,
  deleteCompiledPreset,
  deletePersona,
  getGlobalLibraryDir,
  getProjectRpDir,
  listAllCardSummaries,
  listPresetIds,
  loadCompiledPreset,
  loadPersonas,
  loadRawCardJson,
  mergeExternalLoreBook,
  resolveCardBySlug,
  saveCompiledCard,
  saveCompiledPreset,
  savePersona,
  saveUpdatedCard,
} from "../storage/workspace-store.js";
import {
  DEFAULT_QUICK_REPLIES,
  loadQuickReplies,
  loadUiPrefs,
  normalizeUserFilePath,
  pickFilesToImport,
  saveQuickReplies,
  saveUiPrefs,
} from "./file-picker.js";
import { RP_SHORTCUT_LIST } from "./shortcuts.js";

export interface RpRuntimeHandle {
  pi: PiExtensionAPI;
  getState(): SessionRpState;
  getCard(): CompiledCard | null;
  getExtraCastCards(): CompiledCard[];
  getPreset(): CompiledPreset | null;
  getLastXRay(): ContextXRaySnapshot | null;
  getAllActiveLoreEntries?(): CompiledLoreEntry[];
  commitTx(tx: RpTxEntry): void;
  reloadRuntime(ctx: PiExtensionContext): void;
  refreshHud(ctx: PiExtensionContext): void;
  activateRpTools(): void;
  restoreCodingTools(): void;
  markNextTurnOoc(): void;
  teardownSessionRuntime(ctx: PiExtensionContext): void;
}

function previewText(text: string, maxLen = 68): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}…` : oneLine;
}

/** Normalize both regular `message` entries and Pi's native `custom_message` entries from `getBranch()`. */
function normalizeBranchMessage(e: {
  type: string;
  customType?: string;
  message?: PiMessage;
  content?: unknown;
  display?: boolean;
  details?: unknown;
  timestamp?: number | string;
}): PiMessage | null {
  if (e.type === "message" && e.message) return e.message;
  if (e.type === "custom_message" && e.content !== undefined) {
    const ts = typeof e.timestamp === "number" ? e.timestamp : undefined;
    return {
      role: "custom",
      customType: e.customType,
      content: e.content as PiMessage["content"],
      display: Boolean(e.display),
      details: e.details,
      timestamp: ts,
    };
  }
  return null;
}

function extractMsgPlain(msg: PiMessage | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((b): b is { type: "text"; text: string } => Boolean(b && b.type === "text" && typeof b.text === "string"))
      .map((b) => b.text)
      .join("");
  }
  return "";
}

function getTargetStorageDir(cwd: string, scope: "project" | "library"): string {
  return scope === "library" ? getGlobalLibraryDir() : getProjectRpDir(cwd);
}

let activeWorkingCount = 0;

interface GuardedTaskHandle {
  signal: AbortSignal;
  guardedCtx: PiExtensionContext;
  isStillValid: () => boolean;
  cleanup: () => void;
}

/**
 * Shared guard for async LLM actions:
 * - Ref-counted `workingMessage` (clears only when last task finishes)
 * - 90s timeout chained with `ctx.signal`
 * - Session key, branch leaf & active card CAS check so late responses never pollute a switched session/branch
 */
function beginGuardedLlmTask(
  rt: RpRuntimeHandle,
  ctx: PiExtensionContext,
  workingLabel?: string,
  timeoutMs = 90_000,
): GuardedTaskHandle {
  const startSessionKey =
    ctx.sessionManager?.getSessionId?.() ?? ctx.sessionManager?.getSessionFile?.() ?? "";
  const startLeafId = ctx.sessionManager?.getLeafId?.() ?? null;
  const startCardSlug = rt.getState().cardSlug;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (ctx.signal) {
    if (ctx.signal.aborted) controller.abort();
    else ctx.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof (timer as { unref?: () => void }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }
  if (workingLabel) {
    activeWorkingCount += 1;
    ctx.ui.setWorkingMessage?.(workingLabel);
  }
  const guardedCtx: PiExtensionContext = { ...ctx, signal: controller.signal };
  let cleaned = false;
  return {
    signal: controller.signal,
    guardedCtx,
    isStillValid: () => {
      const curState = rt.getState();
      if (!curState.active || curState.cardSlug !== startCardSlug) return false;
      const curSessionKey =
        ctx.sessionManager?.getSessionId?.() ?? ctx.sessionManager?.getSessionFile?.() ?? "";
      if (curSessionKey !== startSessionKey) return false;
      const curLeaf = ctx.sessionManager?.getLeafId?.() ?? null;
      if (curLeaf !== startLeafId) return false;
      return true;
    },
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      if (ctx.signal) {
        ctx.signal.removeEventListener("abort", onParentAbort);
      }
      if (workingLabel) {
        activeWorkingCount = Math.max(0, activeWorkingCount - 1);
        if (activeWorkingCount === 0) {
          ctx.ui.setWorkingMessage?.(undefined);
        }
      }
    },
  };
}

async function pickGreeting(ctx: PiExtensionContext, card: CompiledCard, quickDefault = false): Promise<number | undefined> {
  const all = [card.greetings.firstMes, ...card.greetings.alternates].filter((g) => g.trim().length > 0);
  if (all.length <= 1 || quickDefault) return 0;

  const opts = all.map((g, i) => `${i === 0 ? "★ 主开场白" : `❖ 备选 #${i}`}  ${previewText(g, 58)}`);
  const pick = await ctx.ui.select(`🎭 选择「${card.identity.name}」的开场白（共 ${all.length} 条）`, opts);
  if (!pick) return undefined;
  const idx = opts.indexOf(pick);
  return idx >= 0 ? idx : undefined;
}

function resolvePreferredPersona(
  saved: PersonaProfile[],
  current: PersonaProfile,
  lastPersonaId?: string,
  cardSlug?: string,
): PersonaProfile {
  return (
    (cardSlug ? saved.find((p) => p.boundCardSlugs?.includes(cardSlug)) : undefined) ??
    saved.find((p) => p.isDefault) ??
    saved.find((p) => p.id === lastPersonaId) ??
    (current.id !== "default" ? current : saved[0]) ??
    current
  );
}

async function pickOrCreatePersona(
  ctx: PiExtensionContext,
  current: PersonaProfile,
  cardSlug?: string,
): Promise<PersonaProfile | undefined> {
  const saved = loadPersonas(ctx.cwd);
  const prefs = loadUiPrefs();
  const preferred = resolvePreferredPersona(saved, current, prefs.lastPersonaId, cardSlug);

  const others = saved.filter((p) => p.id !== preferred.id);
  const options = [
    `▶ 使用当前/默认人设：${preferred.name}${preferred.description ? ` (${previewText(preferred.description, 28)})` : ""}`,
    ...others.map((p) => `🧑 ${p.name}${p.description ? ` — ${previewText(p.description, 32)}` : ""}`),
    "+ 新建玩家人设（保存到全局库，跨卡通用）",
  ];

  const choice = await ctx.ui.select("🧑 选择本次会话的玩家马甲", options);
  if (!choice) {
    return undefined;
  }
  if (choice.startsWith("▶")) {
    return preferred;
  }
  if (choice.startsWith("+")) {
    const nameRaw = await ctx.ui.input("玩家角色名称", "旅人");
    if (nameRaw === undefined) return undefined;
    const name = nameRaw.trim();
    if (!name) return undefined;
    const descRaw = await ctx.ui.input("简短设定/外貌/身份（可留空）", "");
    if (descRaw === undefined) return undefined;
    const desc = descRaw.trim();
    const profile: PersonaProfile = {
      id: name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_").slice(0, 32) || `p_${Date.now()}`,
      name,
      description: desc,
    };
    savePersona(ctx.cwd, profile, "library");
    saveUiPrefs({ lastPersonaId: profile.id });
    return profile;
  }

  const chosenIdx = options.indexOf(choice);
  const matched = chosenIdx >= 1 && chosenIdx <= others.length ? others[chosenIdx - 1] : undefined;
  if (matched) {
    saveUiPrefs({ lastPersonaId: matched.id });
    return matched;
  }
  return preferred;
}

/**
 * Deterministically hydrate ALL 7 narrative dimensions of a CompiledCard's WorldProfile
 * and multi-actor/category-routed `salvagedStateSchema` into the active session.
 * Runs in <2ms with 0 LLM cost whenever binding a card or applying `/rp analyze`.
 */
export function hydrateWorldProfileAndVariables(
  rt: RpRuntimeHandle,
  card: CompiledCard,
  reasonPrefix: "salvaged" | "llm_analyze" = "salvaged",
): void {
  const wp = card.worldProfile;

  // 1. WorldProfile core archetype, modules & spatio-temporal anchors
  if (wp) {
    const s0 = rt.getState();
    rt.commitTx({
      kind: "profile_apply",
      archetype: wp.archetype,
      modules: wp.modules,
      initialStage: wp.modules.stages ? wp.initialStage : undefined,
      initialTime: wp.initialTime,
    });
    const nextLoc = !s0.location && wp.initialLocation ? wp.initialLocation : s0.location;
    const nextNpcs = s0.presentNpcs.length === 0 && wp.initialPresentNpcs.length > 0 ? wp.initialPresentNpcs : s0.presentNpcs;
    if (nextLoc !== s0.location || nextNpcs.join("|") !== s0.presentNpcs.join("|")) {
      rt.commitTx({
        kind: "location_set",
        location: nextLoc,
        presentNpcs: nextNpcs,
      });
    }
    if (wp.initialObjective && !rt.getState().sceneObjective) {
      rt.commitTx({ kind: "scene_objective_set", objective: wp.initialObjective });
    }
    // 2. Multi-actor inventory (idempotent: never double-add an item already owned!)
    for (const inv of wp.initialInventory ?? []) {
      const targetActor = inv.actorId || "player";
      if (inv.item && inv.count > 0 && !rt.getState().inventory[targetActor]?.[inv.item]) {
        rt.commitTx({
          kind: "inventory_patch",
          actorId: targetActor,
          item: inv.item,
          delta: inv.count,
          note: `${reasonPrefix}:profile_init`,
        });
      }
    }
    // 3. Multi-actor CFSM axes (idempotent: never overwrite an already-defined axis)
    for (const ax of wp.suggestedCfsmAxes ?? []) {
      const targetActor = ax.actorId || card.identity.name;
      if (!rt.getState().cfsmDefs[targetActor]?.[ax.axis]) {
        rt.commitTx({
          kind: "cfsm_define",
          actorId: targetActor,
          def: ax,
        });
      }
    }
    // 4. Initial RoleMemo DualMem beliefs (idempotent by id)
    (wp.initialBeliefs ?? []).forEach((b, idx) => {
      const id = `belief_init_${idx}`;
      const stNow = rt.getState();
      if (!stNow.beliefs.some((existing) => existing.id === id)) {
        rt.commitTx({
          kind: "belief_update",
          id,
          actorId: b.actorId || card.identity.name,
          target: b.target || stNow.currentPersona.name,
          activatingEvent: b.activatingEvent || "初始设定",
          belief: b.belief,
          subjectiveInsight: b.subjectiveInsight,
          emotionalTone: b.emotionalTone,
          turn: stNow.turn,
        });
      }
    });
    // 5. Initial FANToM facts & hidden secrets (idempotent by id; never resurrect invalidated facts)
    (wp.initialFacts ?? []).forEach((f, idx) => {
      const id = `fact_init_${idx}`;
      const stNow = rt.getState();
      if (!stNow.facts.has(id)) {
        rt.commitTx({
          kind: "fact_add",
          fact: {
            id,
            statement: f.statement,
            entities: f.entities,
            validFromTurn: 0,
            validUntilTurn: null,
            ingestedAtTurn: stNow.turn,
            eventTimeLabel: wp.initialTime || undefined,
            witnessIds: f.witnessIds,
          },
        });
      }
    });
    // 6. Initial EverMemOS foresights (idempotent by id; never reset paid_off hooks)
    (wp.initialForesights ?? []).forEach((h, idx) => {
      const id = `hook_init_${idx}`;
      if (!rt.getState().foresights.has(id)) {
        rt.commitTx({
          kind: "foresight_upsert",
          hook: {
            id,
            summary: h.summary,
            triggerHint: h.triggerHint,
            entities: h.entities,
            plantedTurn: 0,
            status: "open",
          },
        });
      }
    });
    // 7. Initial condition-gated Storylets & clocks (idempotent by id; never reset completed storylets or double-tick clocks)
    (wp.initialStorylets ?? []).forEach((st, idx) => {
      const id = `st_init_${idx}`;
      if (!rt.getState().storylets.has(id)) {
        rt.commitTx({
          kind: "storylet_upsert",
          storylet: {
            id,
            title: st.title,
            triggerPrompt: st.triggerPrompt,
            gate: st.gate,
            postEffects: st.postEffects,
            oneTime: st.oneTime ?? true,
            status: "armed",
            createdTurn: 0,
          },
        });
      }
    });
    for (const ck of wp.initialClocks ?? []) {
      if (!rt.getState().clocks[ck.clockId]) {
        rt.commitTx({
          kind: "progress_clock",
          clockId: ck.clockId,
          label: ck.label,
          delta: ck.value,
          max: ck.max,
        });
      }
    }
  }

  // 7b. Voice & Backbone Anchors (L1 /rp analyze or zero-cost L0 heuristic fallback)
  const anchorsToHydrate = wp?.voiceAnchors && wp.voiceAnchors.length > 0
    ? wp.voiceAnchors
    : (() => {
        const h = extractHeuristicVoiceAnchor(card);
        return h ? [h] : [];
      })();
  for (const va of anchorsToHydrate) {
    if (!rt.getState().voiceAnchors[va.actorId]) {
      rt.commitTx({ kind: "voice_anchor_upsert", anchor: va });
    }
  }

  // 8. Route salvaged / LLM-analyzed variables cleanly by actorId & semantic category (idempotent!)
  const allVars = card.salvagedStateSchema.length > 0 ? card.salvagedStateSchema : wp?.initialStats ?? [];
  for (const v of allVars) {
    const stNow = rt.getState();
    const actor = v.actorId || card.identity.name;
    const cat = v.category ?? "stat";
    if (cat === "inventory") {
      const targetActor = actor === "world" ? "player" : actor;
      if (!stNow.inventory[targetActor]?.[v.key]) {
        const count = typeof v.initialValue === "number" && v.initialValue > 0 ? Math.trunc(v.initialValue) : 1;
        rt.commitTx({
          kind: "inventory_patch",
          actorId: targetActor,
          item: v.key,
          delta: count,
          note: `${reasonPrefix}:${v.source}`,
        });
      }
    } else if (cat === "flag") {
      const flagKey = actor !== card.identity.name && actor !== "world" ? `${actor}.${v.key}` : v.key;
      if (!Object.prototype.hasOwnProperty.call(stNow.flags, flagKey)) {
        rt.commitTx({
          kind: "flag_set",
          flag: flagKey,
          value: Boolean(v.initialValue),
        });
      }
    } else if (cat === "clock") {
      const clockId = v.key.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_").slice(0, 24) || `clk_${v.key}`;
      if (!stNow.clocks[clockId]) {
        const cur = typeof v.initialValue === "number" ? Math.max(0, Math.trunc(v.initialValue)) : 0;
        const max = typeof v.max === "number" && v.max > 0 ? Math.trunc(v.max) : Math.max(4, cur);
        rt.commitTx({ kind: "progress_clock", clockId, label: v.key, delta: cur, max });
      }
    } else if (cat === "anchor") {
      const valStr = String(v.initialValue).trim();
      const kLower = v.key.toLowerCase();
      if (valStr && /(?:地点|位置|场景|location|place)/i.test(kLower) && !stNow.location) {
        rt.commitTx({ kind: "location_set", location: valStr, presentNpcs: stNow.presentNpcs });
      } else if (valStr && /(?:时间|日期|时刻|天气|time|date|clock)/i.test(kLower) && !stNow.worldTimeLabel) {
        rt.commitTx({ kind: "clock_tick", beatDelta: 0, worldTimeLabel: valStr });
      } else if (stNow.stats[actor]?.[v.key] === undefined) {
        rt.commitTx({
          kind: "stat_patch",
          actorId: actor,
          key: v.key,
          op: "set",
          value: v.initialValue,
          min: v.min,
          max: v.max,
          reason: `${reasonPrefix}:${v.source}`,
        });
      }
    } else if (stNow.stats[actor]?.[v.key] === undefined) {
      rt.commitTx({
        kind: "stat_patch",
        actorId: actor,
        key: v.key,
        op: "set",
        value: v.initialValue,
        min: v.min,
        max: v.max,
        reason: `${reasonPrefix}:${v.source}`,
      });
    }
  }
}

/**
 * Unified Persona v2 gameplay hydration for bind, mid-session switch, and active persona edits:
 * - Syncs `defaultAttire`/`appearance` -> `physicalState["player"]`
 * - Hydrates `startingItems` -> `inventory["player"]` (bind/switch, or newly added items on edit)
 * - Syncs `secrets` -> private `facts` (`witnessIds: ["player"]`), invalidating old/deleted persona secrets.
 */
export function syncPersonaGameplayState(
  rt: Pick<RpRuntimeHandle, "getState" | "commitTx">,
  nextPersona: PersonaProfile,
  options: { prevPersona?: PersonaProfile | null; mode: "bind" | "switch" | "edit" },
): void {
  const { prevPersona, mode } = options;
  const st0 = rt.getState();
  if (!st0.active && mode !== "bind") return;

  // 1. Default attire / appearance -> player physicalState
  const attireParts = [nextPersona.defaultAttire?.trim(), nextPersona.appearance?.trim()].filter(Boolean);
  const attireChanged =
    mode === "switch" ||
    (mode === "edit" &&
      (nextPersona.defaultAttire !== prevPersona?.defaultAttire ||
        nextPersona.appearance !== prevPersona?.appearance));
  if (attireParts.length > 0 && (!rt.getState().physicalState["player"] || attireChanged)) {
    rt.commitTx({
      kind: "physical_patch",
      snapshot: {
        actorId: "player",
        attire: attireParts.join(" · "),
        updatedTurn: rt.getState().turn,
      },
      reason: "persona_init",
    });
  }

  // 2. Starting items -> player inventory
  const prevItemNames = new Set(
    (prevPersona?.startingItems ?? []).map((x) => x.item?.trim().toLowerCase()).filter(Boolean),
  );
  for (const itemSpec of nextPersona.startingItems ?? []) {
    const itemName = itemSpec.item?.trim();
    const qty = Math.max(0, Math.trunc(itemSpec.qty || 0));
    if (!itemName || qty <= 0) continue;
    if (mode === "edit" && prevItemNames.has(itemName.toLowerCase())) continue;
    if (!rt.getState().inventory["player"]?.[itemName]) {
      rt.commitTx({
        kind: "inventory_patch",
        actorId: "player",
        item: itemName,
        delta: qty,
        note: itemSpec.note?.trim() || "persona_init",
      });
    }
  }

  // 3. Secrets -> private player-only facts (epistemic blind spots) + cleanup of old/deleted secrets
  const curTurn = rt.getState().turn;
  if (prevPersona && prevPersona.id !== nextPersona.id) {
    const oldPrefix = `persona_secret_${prevPersona.id}_`;
    for (const fact of rt.getState().facts.values()) {
      if (fact.id.startsWith(oldPrefix) && fact.validUntilTurn === null) {
        rt.commitTx({
          kind: "fact_invalidate",
          factId: fact.id,
          validUntilTurn: curTurn,
          reason: "persona_switch",
        });
      }
    }
  }

  const nextSecrets = (nextPersona.secrets ?? []).map((x) => x?.trim()).filter((x): x is string => Boolean(x));
  const nextPrefix = `persona_secret_${nextPersona.id}_`;
  const desiredIds = new Set(nextSecrets.map((_, idx) => `${nextPrefix}${idx}`));

  for (const fact of rt.getState().facts.values()) {
    if (fact.id.startsWith(nextPrefix) && !desiredIds.has(fact.id) && fact.validUntilTurn === null) {
      rt.commitTx({
        kind: "fact_invalidate",
        factId: fact.id,
        validUntilTurn: curTurn,
        reason: "persona_edit",
      });
    }
  }

  nextSecrets.forEach((cleanSecret, idx) => {
    const factId = `${nextPrefix}${idx}`;
    const existing = rt.getState().facts.get(factId);
    const entities = ["player", nextPersona.name].filter(Boolean);
    if (!existing || existing.validUntilTurn !== null) {
      rt.commitTx({
        kind: "fact_add",
        fact: {
          id: factId,
          statement: cleanSecret,
          entities,
          validFromTurn: 0,
          validUntilTurn: null,
          ingestedAtTurn: curTurn,
          witnessIds: ["player"],
        },
      });
    } else if (existing.statement !== cleanSecret) {
      rt.commitTx({
        kind: "fact_update",
        factId,
        statement: cleanSecret,
        entities,
      });
    }
  });
}

/** Bind a compiled card strictly to THIS session (never touches any project auto-bind config!). */
export async function bindCardToCurrentSession(
  rt: RpRuntimeHandle,
  ctx: PiExtensionContext,
  options: {
    card: CompiledCard;
    source: "project" | "library";
    baseDir: string;
    greetingIndex?: number;
    persona?: PersonaProfile;
    presetId?: string;
    rawPassthrough?: boolean;
  },
): Promise<void> {
  const { card, source, baseDir, greetingIndex = 0, persona, presetId, rawPassthrough = false } = options;

  rt.commitTx({
    kind: "bind",
    cardId: card.id,
    cardSlug: card.slug,
    cardSource: source,
    worldDir: baseDir,
    greetingIndex,
    activeCharacters: [card.slug],
    presetId,
    rawPassthrough,
    persona,
  });

  // Hydrate full 7-dimension WorldProfile + multi-actor/category-routed variables in <2ms!
  hydrateWorldProfileAndVariables(rt, card, "salvaged");

  // Hydrate Persona v2 fields (defaultAttire/appearance -> physicalState, startingItems -> inventory, secrets -> private facts)
  const activePersona = persona ?? rt.getState().currentPersona;
  if (activePersona) {
    syncPersonaGameplayState(rt, activePersona, { mode: "bind" });
  }

  rt.reloadRuntime(ctx);
  rt.activateRpTools();
  rt.refreshHud(ctx);
  rt.pi.setSessionName?.(`🎭 ${card.identity.name}`);
  ctx.ui.setTitle?.(`◆ ${card.identity.name} · Pi RP`);

  const state = rt.getState();
  const allGreetings = [card.greetings.firstMes, ...card.greetings.alternates];
  const chosenGreeting = allGreetings[greetingIndex] ?? card.greetings.firstMes;
  if (chosenGreeting.trim()) {
    const rendered = evaluateMacros(chosenGreeting, {
      charName: card.identity.nickname || card.identity.name,
      userName: state.currentPersona.name,
      personaDescription: state.currentPersona.description,
    });
    rt.pi.sendMessage(
      {
        customType: "rp:greeting",
        content: rendered,
        display: true,
        details: { cardName: card.identity.name, greetingIndex, era: state.era },
      },
      { triggerTurn: false },
    );
  }

  ctx.ui.notify(
    `已在本会话开启角色扮演：${card.identity.name}（仅当前会话生效，可随时从菜单退出）`,
    "info",
  );
}

/** Import one file into library/project and return summary metadata. */
async function importSingleFile(
  rt: RpRuntimeHandle,
  ctx: PiExtensionContext,
  resolvedPath: string,
  storageScope: "project" | "library",
  rawMode: boolean,
  silent = false,
): Promise<{ kind: "card"; card: CompiledCard; source: "project" | "library"; baseDir: string } | { kind: "lorebook" | "preset"; name: string } | null> {
  let unpacked;
  try {
    unpacked = unpackFile(resolvedPath);
  } catch (err) {
    ctx.ui.notify(`解包失败 (${path.basename(resolvedPath)}): ${(err as Error).message}`, "error");
    return null;
  }

  const targetDir = getTargetStorageDir(ctx.cwd, storageScope);

  if (unpacked.kind === "card") {
    const card = compileCharacterCard(unpacked.rawJson, unpacked.specOrigin, {
      rawPassthrough: rawMode,
    });
    saveCompiledCard({
      baseDir: targetDir,
      card,
      rawJson: unpacked.rawJson,
      avatarPng: unpacked.avatarPng,
      assets: unpacked.assets,
    });

    if (!silent) {
      const r = card.importReport;
      const summaryLines = [
        `角色：${card.identity.name} (${card.specOrigin.toUpperCase()}) · 存入${storageScope === "library" ? "全局角色库" : "项目角色库"}`,
        `对话示例保留：${r.mesExampleCharsAfter}/${r.mesExampleCharsBefore} 字符 (100% 无损) · 世界书 ${r.loreCount} 条`,
        `前端壳剥离：${r.strippedItems.length} 项 · 打捞数值变量：${r.salvagedVariables.length} 项`,
      ];
      ctx.ui.notify(summaryLines.join(" | "), "info");
    }
    return { kind: "card", card, source: storageScope, baseDir: targetDir };
  }

  if (unpacked.kind === "lorebook") {
    const book = compileLoreBook(unpacked.rawJson, { rawPassthrough: rawMode });
    const state = rt.getState();
    let targetSlug = state.cardSlug ?? "";
    let targetBase = state.worldDir ?? targetDir;

    if (!targetSlug) {
      const cards = listAllCardSummaries(ctx.cwd);
      if (cards.length === 0) {
        ctx.ui.notify("请先导入至少一张角色卡，再将独立世界书挂载到角色卡。", "warning");
        return null;
      }
      const opts = cards.map((c) => `${c.name} (${c.slug}) [${c.source === "project" ? "项目" : "全局库"}]`);
      const pick = await ctx.ui.select(`选择要挂载世界书（${book.entries.length} 条）的目标角色卡`, opts);
      if (!pick) return null;
      const chosen = cards[opts.indexOf(pick)];
      if (!chosen) return null;
      targetSlug = chosen.slug;
      targetBase = chosen.baseDir;
    }

    const updated = mergeExternalLoreBook(targetBase, targetSlug, book);
    if (!updated) {
      ctx.ui.notify(`未找到目标角色卡：${targetSlug}`, "error");
      return null;
    }
    rt.reloadRuntime(ctx);
    ctx.ui.notify(`已将 ${book.entries.length} 条世界书条目合并至「${updated.identity.name}」`, "info");
    return { kind: "lorebook", name: book.name || path.basename(resolvedPath) };
  }

  // Preset
  const preset = compileSillyTavernPreset(unpacked.rawJson, {
    name: path.basename(resolvedPath, path.extname(resolvedPath)),
    rawPassthrough: rawMode,
  });
  saveCompiledPreset(targetDir, preset);
  const depthCount = preset.zone3Prompts.filter((p) => p.isDepthInjection && p.depth > 0).length;
  const regexCount = (preset.displayRegexRules?.length ?? 0) + (preset.promptRegexRules?.length ?? 0);
  const extras: string[] = [];
  if (depthCount > 0) extras.push(`@D 深度插入 ${depthCount} 条`);
  if (regexCount > 0) extras.push(`内置正则 ${regexCount} 条`);
  if (preset.postProcessing?.assistantPrefill) extras.push("含 Assistant Prefill");
  if (preset.postProcessing?.squashPrompts) extras.push("已开启消息挤压");
  const extraStr = extras.length > 0 ? `（${extras.join(" · ")}）` : "";
  ctx.ui.notify(
    `已导入酒馆预设「${preset.name}」：静态 ${preset.zone1Prompts.length} 段 / 动态 ${preset.zone3Prompts.length} 段${extraStr}`,
    "info",
  );
  if (rt.getState().active) {
    const applyNow = await ctx.ui.confirm("立即启用预设", `是否立即在当前 RP 会话中启用预设「${preset.name}」？`);
    if (applyNow) {
      rt.commitTx({ kind: "preset_set", presetId: preset.id });
      rt.reloadRuntime(ctx);
      ctx.ui.notify(`已切换至预设：${preset.name}`, "info");
    }
  }
  return { kind: "preset", name: preset.name };
}

/** Humanized `/rp import`: supports direct path args OR full interactive file browser + batch import! */
export async function actionImportFile(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const tokens = argsText.trim().split(/\s+/).filter(Boolean);
  let storageScope: "project" | "library" | null = null;
  let rawMode = false;
  const pathParts: string[] = [];

  for (const t of tokens) {
    if (t === "--global" || t === "--library" || t === "-g") storageScope = "library";
    else if (t === "--project" || t === "-p") storageScope = "project";
    else if (t === "--raw") rawMode = true;
    else pathParts.push(t);
  }

  let filePaths: string[] = [];
  if (pathParts.length > 0) {
    const resolved = normalizeUserFilePath(pathParts.join(" "), ctx.cwd);
    if (!fs.existsSync(resolved)) {
      ctx.ui.notify(`找不到文件：${resolved}`, "error");
      return;
    }
    if (fs.statSync(resolved).isDirectory()) {
      ctx.ui.notify("已检测到目录，正在打开交互式文件浏览器…", "info");
      const picked = await pickFilesToImport(ctx);
      if (!picked || picked.length === 0) return;
      filePaths = picked;
    } else {
      filePaths = [resolved];
      saveUiPrefs({ lastImportDir: path.dirname(resolved) });
    }
  } else {
    const picked = await pickFilesToImport(ctx);
    if (!picked || picked.length === 0) return;
    filePaths = picked;
  }

  // Ask storage scope once (defaulting cleanly to Global Library so cards are reusable anywhere!)
  if (!storageScope) {
    const scopePick = await ctx.ui.select("🗂 选择存放位置", [
      "🌐 全局角色库 (~/.pi/agent/rp-library) — 推荐，任何目录都能直接加载",
      "📁 当前项目库 (.pi/rp) — 仅存放在本目录，绝不自动激活其他会话",
    ]);
    if (!scopePick) return;
    storageScope = scopePick.startsWith("📁") ? "project" : "library";
  }

  // Batch import
  if (filePaths.length > 1) {
    const importedCards: Array<{ card: CompiledCard; source: "project" | "library"; baseDir: string }> = [];
    for (const fp of filePaths) {
      const res = await importSingleFile(rt, ctx, fp, storageScope, rawMode, true);
      if (res && res.kind === "card") importedCards.push(res);
    }
    ctx.ui.notify(`批量导入完成：成功导入 ${importedCards.length}/${filePaths.length} 张角色卡`, "info");
    if (importedCards.length > 0) {
      const start = await ctx.ui.confirm("立即开玩？", "是否从刚导入的角色卡中选择一张立即开启本会话 RP？");
      if (start) await actionLoadCard(rt, ctx, "");
    }
    return;
  }

  // Single file import
  const singleRes = await importSingleFile(rt, ctx, filePaths[0]!, storageScope, rawMode, false);
  if (!singleRes || singleRes.kind !== "card") return;

  const { card, source, baseDir } = singleRes;
  const alreadyActive = rt.getState().active;
  const canAiAnalyze = card.worldProfile?.source !== "llm-analyzed" && canCompleteWithRegistry(ctx);
  const nextOpts = [
    ...(canAiAnalyze ? ["✨ AI 深度建档后开玩（推荐纯文字卡）"] : []),
    "▶ 立即在本会话开启角色扮演（进入此角色）",
    ...(alreadyActive ? ["👥 加入当前同场共演阵容（保留当前主卡）"] : []),
    "📚 仅存入角色库，稍后再玩",
  ];
  const nextPick = await ctx.ui.select(`✨ 「${card.identity.name}」已就绪，下一步？`, nextOpts);
  if (!nextPick || nextPick.startsWith("📚")) return;

  if (nextPick.startsWith("👥")) {
    const nextCast = Array.from(new Set([...rt.getState().activeCharacters, card.slug]));
    rt.commitTx({ kind: "cast_set", slugs: nextCast });
    rt.reloadRuntime(ctx);
    rt.refreshHud(ctx);
    ctx.ui.notify(`已将「${card.identity.name}」加入当前同场共演阵容。`, "info");
    return;
  }

  const runAnalyzeFirst = nextPick.startsWith("✨");
  const greetingIndex = await pickGreeting(ctx, card);
  if (greetingIndex === undefined) return;
  const persona = await pickOrCreatePersona(ctx, rt.getState().currentPersona, card.slug);
  if (!persona) return;
  await bindCardToCurrentSession(rt, ctx, {
    card,
    source,
    baseDir,
    greetingIndex,
    persona,
    rawPassthrough: rawMode,
  });
  if (runAnalyzeFirst) {
    await actionAnalyzeCard(rt, ctx);
  }
}

/** Humanized `/rp load`: rich card picker, seamless fallback to import when library is empty, quick-start option. */
export async function actionLoadCard(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const summaries = listAllCardSummaries(ctx.cwd);

  if (summaries.length === 0) {
    const goImport = await ctx.ui.confirm(
      "角色库为空",
      "当前项目与全局库还没有导入任何角色卡。是否立即打开文件浏览器导入？",
    );
    if (goImport) {
      await actionImportFile(rt, ctx, "");
    }
    return;
  }

  let chosenSlug = argsText.trim();
  let preferredSource: "project" | "library" | undefined;

  if (!chosenSlug) {
    const opts = [
      ...summaries.map((c) => {
        const srcTag = c.source === "project" ? "项目" : "全局库";
        const tags = c.tags.length > 0 ? ` · ${c.tags.join("/")}` : "";
        return `🎭 ${c.name}  [${srcTag} · ${c.specOrigin.toUpperCase()} · 世界书 ${c.loreCount} 条${tags}]`;
      }),
      "📥 导入新的角色卡…",
    ];
    const pick = await ctx.ui.select(`🎭 选择角色卡（仅绑定当前会话 · 共 ${summaries.length} 张）`, opts);
    if (!pick) return;
    if (pick.startsWith("📥")) {
      await actionImportFile(rt, ctx, "");
      return;
    }
    const idx = opts.indexOf(pick);
    const chosen = summaries[idx];
    if (!chosen) return;
    chosenSlug = chosen.slug;
    preferredSource = chosen.source;
  }

  const resolved = resolveCardBySlug(ctx.cwd, chosenSlug, preferredSource);
  if (!resolved) {
    ctx.ui.notify(`未找到角色卡：${chosenSlug}`, "error");
    return;
  }

  const { card, source, baseDir } = resolved;
  const presets = listPresetIds(ctx.cwd);
  const prefs = loadUiPrefs();
  const savedPersonas = loadPersonas(ctx.cwd);
  const defaultPersona = resolvePreferredPersona(
    savedPersonas,
    rt.getState().currentPersona,
    prefs.lastPersonaId,
    card.slug,
  );

  const startStyle = await ctx.ui.select(`🎭 准备进入「${card.identity.name}」`, [
    `⚡ 立即开局（人设：${defaultPersona.name} · 首条开场白）`,
    "⚙️ 自定义开局（挑选开场白 / 玩家人设 / 酒馆预设）",
    "← 取消",
  ]);
  if (!startStyle || startStyle.startsWith("←")) return;

  if (startStyle.startsWith("⚡")) {
    await bindCardToCurrentSession(rt, ctx, {
      card,
      source,
      baseDir,
      greetingIndex: 0,
      persona: defaultPersona,
    });
    return;
  }

  const greetingIndex = await pickGreeting(ctx, card);
  if (greetingIndex === undefined) return;
  const persona = await pickOrCreatePersona(ctx, rt.getState().currentPersona, card.slug);
  if (!persona) return;
  let presetId: string | undefined;
  if (presets.length > 0) {
    const pPick = await ctx.ui.select("🎛 是否加载酒馆预设（可选）", ["不使用预设（推荐）", ...presets]);
    if (!pPick) return;
    if (!pPick.startsWith("不使用")) presetId = pPick;
  }

  await bindCardToCurrentSession(rt, ctx, {
    card,
    source,
    baseDir,
    greetingIndex,
    persona,
    presetId,
  });
}

/** Complete, thorough exit from RP mode in THIS session. Restores coding tools & wipes runtime cleanly. */
export async function actionExitRp(rt: RpRuntimeHandle, ctx: PiExtensionContext, askConfirm = false): Promise<void> {
  if (!rt.getState().active) {
    ctx.ui.notify("当前会话本来就处于普通编程模式（未开启 RP）。", "info");
    return;
  }

  if (askConfirm) {
    const ok = await ctx.ui.confirm(
      "彻底退出角色扮演模式",
      "退出后将恢复原有编程工具、清空 RP 状态与界面组件，且不会影响角色库中的文件。确定退出？",
    );
    if (!ok) return;
  }

  rt.commitTx({ kind: "unbind" });
  rt.teardownSessionRuntime(ctx);
  ctx.ui.notify("已彻底退出本会话 RP 模式，已恢复为纯净编程助手。", "info");
}

export async function actionContinue(rt: RpRuntimeHandle, ctx: PiExtensionContext): Promise<void> {
  if (!rt.getState().active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  const nudge =
    rt.getPreset()?.utilityPrompts.continueNudge ||
    "[Continue the scene seamlessly from the exact point where the narrative left off, maintaining voice, atmosphere, and momentum without repeating prior paragraphs.]";
  const busy = ctx.isIdle?.() === false;
  rt.pi.sendMessage(
    { customType: "rp:event", content: nudge, display: false, details: { kind: "continue" } },
    busy ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: true },
  );
}

export async function actionIdeas(rt: RpRuntimeHandle, ctx: PiExtensionContext): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  // Zero-pollution interactive Bottom Sheet picker (strictly zero-spoiler PCView + register-adaptive!)
  const registry = buildEntityRegistry({ card, extraCastCards: rt.getExtraCastCards(), state });
  const recentForIdeas = collectRecentDialogueLines(ctx, state, 6);
  const pcView = buildEpistemicProjection({
    state,
    card,
    mode: "pc",
    registry,
    recentText: recentForIdeas.join("\n"),
  });
  const registerHintMap: Record<SceneRegister, string> = {
    intimate_banter: "Scene register is intimate_banter: craft 3 emotionally distinct conversational/gesture beats (no artificial tactical/combat tropes).",
    tactical_crisis: "Scene register is tactical_crisis: craft 3 high-stakes decisive options contrasting Blades-style Position/Effect leverage (press, reposition/item, or de-escalate).",
    investigation: "Scene register is investigation: craft 3 grounded investigative probes based strictly on PC-known clues or observable details.",
    court_intrigue: "Scene register is court_intrigue: craft 3 sharp social/political plays contrasting leverage, concession, and veiled probing.",
    exploration: "Scene register is exploration: craft 3 concrete spatial/world interactions (route, scouting/tool use, or engaging surroundings/locals).",
  };
  if (canCompleteWithRegistry(ctx)) {
    const povRule =
      state.narrativePov === "third"
        ? `Write in third person for "${state.currentPersona.name}".`
        : `Write from "${state.currentPersona.name}"'s perspective ready to send as a player turn.`;
    const systemPrompt =
      `Generate 3 distinct, concrete, directly-sendable player replies for an interactive roleplay. ` +
      `${povRule} ${registerHintMap[pcView.register]} ` +
      `Ground at least 1 option in the player's actual inventory, skills, active commitments, physical state, or observable NPC demeanor when relevant. ` +
      `Strictly obey epistemic boundaries: use ONLY PC-known facts below; NEVER invent items or reference secrets the player does not know. ` +
      `Match the story's language and tone strictly. Choose 3 concise, situation-authentic tags in the story's language (do NOT reuse generic fixed categories). ` +
      `Return ONLY strict JSON array: [{"tag":"...","text":"..."},{"tag":"...","text":"..."},{"tag":"...","text":"..."}]. Each text should be 1-3 natural sentences ready to send as-is.`;
    const userPrompt =
      `${formatEpistemicProjection(pcView)}\n\n` +
      (recentForIdeas.length ? `Recent dialogue:\n${recentForIdeas.join("\n")}\n\n` : "") +
      `Output JSON array now:`;

    const task = beginGuardedLlmTask(rt, ctx, "正在构思 3 个行动建议…");
    try {
      const raw = await completeWithRegistry(ctx, ctx.model, {
        systemPrompt,
        userPrompt,
        maxTokens: 480,
        signal: task.signal,
      });
      const m = /\[[\s\S]*\]/.exec(raw);
      if (m) {
        const parsed = JSON.parse(m[0]!) as Array<{ tag?: string; text?: string }>;
        const choices = parsed
          .filter((x) => x && typeof x.text === "string" && x.text.trim().length > 0)
          .slice(0, 4);
        if (!task.isStillValid()) {
          ctx.ui.notify("会话或分支已变更，已放弃本次行动建议。", "warning");
          return;
        }
        if (choices.length > 0) {
          task.cleanup();
          const opts = choices.map((c, i) => `${i + 1}. [${c.tag || "选项"}] ${previewText(c.text!, 58)}`);
          const pick = await ctx.ui.select("💡 选择行动建议（点选填入输入框）", [...opts, "✕ 取消"]);
          if (!pick || pick.startsWith("✕")) return;
          if (!task.isStillValid()) {
            ctx.ui.notify("会话或分支已变更，已取消填入行动建议。", "warning");
            return;
          }
          const idx = opts.indexOf(pick);
          const chosen = choices[idx];
          if (chosen?.text) {
            const textToUse = chosen.text.trim();
            const sendPick = await ctx.ui.select(`💡 ${previewText(textToUse, 42)}`, [
              "🚀 直接发送这条行动",
              "✍️ 先填入输入框微调",
              "✕ 取消",
            ]);
            if (!sendPick || sendPick.startsWith("✕")) return;
            if (sendPick.startsWith("🚀") && typeof rt.pi.sendUserMessage === "function") {
              const busy = ctx.isIdle?.() === false;
              rt.pi.sendUserMessage(textToUse, busy ? { deliverAs: "followUp" } : undefined);
            } else {
              ctx.ui.setEditorText(textToUse);
              ctx.ui.notify("✍️ 已填入输入框，可直接微调后发送。", "info");
            }
          }
          return;
        }
      }
      ctx.ui.notify("未能解析行动建议，请稍后重试。", "warning");
      return;
    } catch (err) {
      ctx.ui.notify(`构思行动建议失败：${(err as Error).message}`, "error");
      return;
    } finally {
      task.cleanup();
    }
  }

  if (ctx.isIdle?.() === false) {
    ctx.ui.notify("当前正在生成回复，请等待本轮结束后再请求行动建议。", "warning");
    return;
  }
  rt.markNextTurnOoc();
  rt.pi.sendMessage(
    {
      customType: "rp:ooc",
      content:
        `[OOC Request] Please suggest 3 genuinely distinct, in-character replies the player could take right now (register=${pcView.register}; ground options in visible scene/inventory/commitments with zero unwitnessed spoilers). Keep each concise (1-2 sentences) and do NOT advance the scene.`, 
      display: true,
      details: { kind: "ideas" },
    },
    { triggerTurn: true },
  );
}

export async function actionOoc(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  if (!rt.getState().active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  if (ctx.isIdle?.() === false) {
    ctx.ui.notify("当前正在生成剧情回复，请等本轮结束后再发送场外讨论。", "warning");
    return;
  }
  let text = argsText.trim();
  if (!text) {
    const entered = await ctx.ui.input("💬 输入场外讨论内容（不推进剧情与时钟）", "请问角色现在对玩家是什么看法？");
    if (!entered?.trim()) return;
    text = entered.trim();
  }
  if (ctx.isIdle?.() === false) {
    ctx.ui.notify("当前正在生成剧情回复，请等本轮结束后再发送场外讨论。", "warning");
    return;
  }
  rt.markNextTurnOoc();
  rt.pi.sendMessage(
    {
      customType: "rp:ooc",
      content: `[OOC - Meta/Director Discussion; do NOT advance story prose. Answer accurately using full context/tools; ONLY call rp_state_patch/rp_fact_commit if the user explicitly asks to fix or update state/memory.]\n${text}`,
      display: true,
      details: { kind: "ooc" },
    },
    { triggerTurn: true },
  );
}

export async function actionDirectorNote(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  const trimmed = argsText.trim();
  if (trimmed === "clear") {
    rt.commitTx({ kind: "note_clear" });
    rt.refreshHud(ctx);
    ctx.ui.notify("已清空全部导演指令。", "info");
    return;
  }

  if (trimmed) {
    const ttlMatch = /^--ttl\s+(\d+)\s+(.+)$/i.exec(trimmed);
    const remainingTurns = ttlMatch ? Math.max(1, Number(ttlMatch[1])) : null;
    const text = ttlMatch ? ttlMatch[2]!.trim() : trimmed;
    rt.commitTx({
      kind: "note_set",
      note: { id: `note_${Date.now().toString(36)}`, text, remainingTurns },
    });
    rt.refreshHud(ctx);
    ctx.ui.notify(`导演指令已生效${remainingTurns ? `（持续 ${remainingTurns} 轮）` : "（常驻）"}`, "info");
    return;
  }

  // Interactive humanized manager
  const quickTemplateItems = [
    { label: "去 AI 味 · 克制白描", text: "去 AI 味：禁止排比句、总结式升华与“空气仿佛凝固/眼底闪过一丝”等陈词滥调，用克制白描和具体动作推动场景" },
    { label: "严禁越权 · 留白给玩家", text: "严禁越权：绝不替玩家说话、动作或揣测玩家内心决定，把选择权完整留给玩家" },
    { label: "保持棱角 · 拒绝无端讨好", text: "保持人物棱角：角色遵循自身立场、利害与防备心，不无端讨好或瞬间软化，对白留有潜台词" },
    { label: "群像运转 · 配角自有主张", text: "群像自然运转：在场配角各自有短期意图与小动作，不全部围着主角转，允许打断与信息差" },
    { label: "细节慢镜 · 感官氛围刻画", text: "细节镜头：放慢当前一拍，通过声音、气味、光线与微表情展现情绪，避免直接点破心理" },
    { label: "打破平淡 · 引入外部变数", text: "打破平淡：引入一个合乎逻辑的外部变数、意外访客或隐蔽线索，在结尾留出明确行动钩子" },
    { label: "紧凑提速 · 短篇快节奏", text: "紧凑提速：正文控制在 250–400 字内，对白干脆利落，加快交互节奏" },
  ];

  const opts = [
    "✏️ 输入自定义导演指令",
    "✨ 选择常用导演预设模板",
    ...state.notes.map(
      (n, i) => `🗑 移除 #${i + 1}: ${previewText(n.text, 44)}${n.remainingTurns !== null ? ` (${n.remainingTurns}轮)` : " (常驻)"}`,
    ),
    ...(state.notes.length > 0 ? ["🧹 清空全部导演指令"] : []),
    "✕ 返回",
  ];

  const pick = await ctx.ui.select(`🎬 导演指令管理（当前 ${state.notes.length} 条）`, opts);
  if (!pick || pick.startsWith("✕")) return;

  if (pick.startsWith("🧹")) {
    rt.commitTx({ kind: "note_clear" });
    rt.refreshHud(ctx);
    ctx.ui.notify("已清空全部导演指令。", "info");
    return;
  }
  if (pick.startsWith("🗑")) {
    const idx = Number(/^🗑 移除 #(\d+)/.exec(pick)?.[1]) - 1;
    const target = state.notes[idx];
    if (target) {
      rt.commitTx({ kind: "note_clear", noteId: target.id });
      rt.refreshHud(ctx);
      ctx.ui.notify("已移除该导演指令。", "info");
    }
    return;
  }

  let noteText = "";
  if (pick.startsWith("✨")) {
    const tpl = await ctx.ui.select("选择导演模板", [...quickTemplateItems.map((x) => x.label), "← 返回"]);
    if (!tpl || tpl.startsWith("←")) return;
    noteText = quickTemplateItems.find((x) => x.label === tpl)?.text ?? tpl;
  } else {
    const entered = await ctx.ui.input("输入导演指令", "");
    if (!entered?.trim()) return;
    noteText = entered.trim();
  }

  const ttlPick = await ctx.ui.select("设置指令持续时间", [
    "1 轮（仅下一回合生效）",
    "3 轮（短期场景引导）",
    "常驻（直到手动清除）",
  ]);
  if (!ttlPick) return;
  const remainingTurns = ttlPick.startsWith("1") ? 1 : ttlPick.startsWith("3") ? 3 : null;
  rt.commitTx({
    kind: "note_set",
    note: { id: `note_${Date.now().toString(36)}`, text: noteText, remainingTurns },
  });
  rt.refreshHud(ctx);
  ctx.ui.notify(`导演指令已添加${remainingTurns ? `（${remainingTurns}轮）` : "（常驻）"}`, "info");
}

export async function actionPersona(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  const arg = argsText.trim();
  const saved = loadPersonas(ctx.cwd);
  if (arg) {
    const found = saved.find((p) => p.name === arg || p.id === arg);
    const next: PersonaProfile = found ?? {
      id: arg.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_"),
      name: arg,
      description: "",
    };
    const prevPersona = state.currentPersona;
    savePersona(ctx.cwd, next, "library");
    saveUiPrefs({ lastPersonaId: next.id });
    rt.commitTx({ kind: "persona_set", persona: next });
    syncPersonaGameplayState(rt, next, { prevPersona, mode: "switch" });
    rt.refreshHud(ctx);
    ctx.ui.notify(`已切换玩家人设：${next.name}`, "info");
    return;
  }

  const prevPersona = state.currentPersona;
  const next = await pickOrCreatePersona(ctx, state.currentPersona);
  if (!next) return;
  rt.commitTx({ kind: "persona_set", persona: next });
  syncPersonaGameplayState(rt, next, { prevPersona, mode: "switch" });
  rt.refreshHud(ctx);
  ctx.ui.notify(`已切换玩家马甲：${next.name}`, "info");
}

export async function actionGreeting(rt: RpRuntimeHandle, ctx: PiExtensionContext): Promise<void> {
  const card = rt.getCard();
  const state = rt.getState();
  if (!state.active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  const all = [card.greetings.firstMes, ...card.greetings.alternates].filter((g) => g.trim().length > 0);
  if (all.length === 0) {
    ctx.ui.notify("当前角色卡没有配置开场白。", "warning");
    return;
  }
  const idx = await pickGreeting(ctx, card, false);
  if (idx === undefined) return;
  const rendered = evaluateMacros(all[idx]!, {
    charName: card.identity.nickname || card.identity.name,
    userName: state.currentPersona.name,
    personaDescription: state.currentPersona.description,
  });
  rt.pi.sendMessage(
    {
      customType: "rp:greeting",
      content: rendered,
      display: true,
      details: { cardName: card.identity.name, greetingIndex: idx, era: state.era },
    },
    { triggerTurn: false },
  );
  ctx.ui.notify(`已发送开场白 #${idx + 1}`, "info");
}

export async function actionPreset(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  const arg = argsText.trim();
  if (arg === "off" || arg === "none") {
    rt.commitTx({ kind: "preset_set", presetId: null });
    rt.reloadRuntime(ctx);
    ctx.ui.notify("已关闭当前酒馆预设。", "info");
    return;
  }

  const presets = listPresetIds(ctx.cwd);
  let chosen = arg;
  if (!chosen) {
    if (presets.length === 0) {
      ctx.ui.notify("尚未导入任何酒馆预设。请使用 /rp import 导入 .json 预设。", "info");
      return;
    }
    const pick = await ctx.ui.select(
      `🎛 选择酒馆预设（当前：${state.presetId ?? "无"}）`,
      ["关闭预设", ...presets],
    );
    if (!pick) return;
    if (pick === "关闭预设") {
      rt.commitTx({ kind: "preset_set", presetId: null });
      rt.reloadRuntime(ctx);
      ctx.ui.notify("已关闭酒馆预设。", "info");
      return;
    }
    chosen = pick;
  }

  const loaded = loadCompiledPreset(ctx.cwd, chosen);
  if (!loaded) {
    ctx.ui.notify(`未找到预设：${chosen}`, "error");
    return;
  }
  rt.commitTx({ kind: "preset_set", presetId: loaded.id });
  rt.reloadRuntime(ctx);
  ctx.ui.notify(`已切换酒馆预设：${loaded.name}`, "info");
}

/** Collect all labeled entries using official Pi SDK `sessionManager.getLabel(id)` + `type === "label"` fallback. */
export function collectLabeledBookmarks(ctx: PiExtensionContext): Array<{ targetId: string; label: string }> {
  const entries = ctx.sessionManager.getEntries();
  const byTarget = new Map<string, string>();

  // 1. Official Pi SDK method: `sessionManager.getLabel(entry.id)`
  if (typeof ctx.sessionManager.getLabel === "function") {
    for (const e of entries) {
      const lbl = ctx.sessionManager.getLabel(e.id);
      if (lbl && lbl.trim()) {
        byTarget.set(e.id, lbl.trim());
      }
    }
  }

  // 2. Fallback: scan `type === "label"` entries (Pi JSONL persistence format) and direct `e.label`
  for (const e of entries) {
    if (e.type === "label" && typeof e.targetId === "string") {
      if (typeof e.label === "string" && e.label.trim()) {
        byTarget.set(e.targetId, e.label.trim());
      } else {
        byTarget.delete(e.targetId);
      }
    } else if (typeof e.label === "string" && e.label.trim() && !byTarget.has(e.id)) {
      byTarget.set(e.id, e.label.trim());
    }
  }

  return Array.from(byTarget.entries()).map(([targetId, label]) => ({ targetId, label }));
}

export async function actionBookmarkSave(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  const leafId = ctx.sessionManager.getLeafId();
  if (!leafId) {
    ctx.ui.notify("当前会话尚无可标记的历史节点。", "warning");
    return;
  }
  const suggested = [state.era, state.worldTimeLabel, state.location, `T${state.turn}`].filter(Boolean).join(" · ");
  let label = argsText.trim();
  if (!label) {
    const entered = await ctx.ui.input("🔖 输入剧情书签名称（回车使用默认）", suggested);
    if (entered === undefined) return;
    label = entered.trim() || suggested;
  }
  if (typeof rt.pi.setLabel === "function") {
    rt.pi.setLabel(leafId, label);
    ctx.ui.notify(`已保存剧情书签：「${label}」`, "info");
  } else {
    ctx.ui.notify("当前 Pi 运行环境不支持 setLabel API。", "warning");
  }
}

export async function actionBookmarkGoto(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const bookmarks = collectLabeledBookmarks(ctx);
  if (bookmarks.length === 0) {
    ctx.ui.notify("当前会话还没有保存任何剧情书签，请先创建一个书签。", "info");
    return;
  }

  let target = argsText.trim()
    ? bookmarks.find((b) => b.label === argsText.trim() || b.label.includes(argsText.trim()))
    : undefined;

  if (!target) {
    const opts = bookmarks.map((b, i) => `🔖 #${i + 1}  ${b.label}  (${b.targetId.slice(0, 8)})`);
    const pick = await ctx.ui.select(`🔖 跳转到剧情书签（共 ${bookmarks.length} 个）`, opts);
    if (!pick) return;
    target = bookmarks[opts.indexOf(pick)];
  }
  if (!target) {
    ctx.ui.notify(`未找到书签：${argsText}`, "error");
    return;
  }

  const modePick = await ctx.ui.select(`跳转到「${target.label}」的方式`, [
    "⏪ 原地回溯到该书签（自动还原状态）",
    ...(typeof ctx.fork === "function" ? ["🌿 从该书签分叉新剧情线（保留原分支）"] : []),
    "✕ 取消",
  ]);
  if (!modePick || modePick.startsWith("✕")) return;

  if (modePick.startsWith("🌿") && typeof ctx.fork === "function") {
    try {
      const forkFn = ctx.fork as (
        targetId: string,
        opts?: { position?: "before" | "at"; withSession?: (newCtx: PiExtensionContext) => Promise<void> | void },
      ) => Promise<{ cancelled?: boolean } | void>;
      await forkFn(target.targetId, {
        position: "at",
        withSession: (newCtx) => {
          newCtx.ui?.notify?.(`已从书签「${target.label}」创建新剧情分支。`, "info");
        },
      });
    } catch (err) {
      ctx.ui.notify(`创建分支失败：${err instanceof Error ? err.message : String(err)}`, "warning");
    }
    return;
  }

  if (typeof ctx.navigateTree === "function") {
    try {
      const res = await ctx.navigateTree(target.targetId);
      if (!res?.cancelled) {
        rt.reloadRuntime(ctx);
        rt.refreshHud(ctx);
        ctx.ui.notify(`已回溯至书签「${target.label}」，所有数值与事实账本已同步还原。`, "info");
      }
    } catch (err) {
      ctx.ui.notify(`无法回溯至书签：${err instanceof Error ? err.message : String(err)}`, "warning");
    }
  } else {
    ctx.ui.setEditorText?.(`/rp goto ${target.label}`);
    ctx.ui.notify(`已将跳转命令填入输入框，按回车即可回溯/分叉至「${target.label}」（或用 /tree 切换）。`, "info");
  }
}

/** Humanized floor hiding with readable snippet previews and dual (entryId + fingerprint) matching. */
export async function actionToggleHide(
  rt: RpRuntimeHandle,
  ctx: PiExtensionContext,
  argsText: string,
  hide: boolean,
): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  const branch = ctx.sessionManager.getBranch();
  const msgEntries = branch
    .map((e) => ({ entry: e, msg: normalizeBranchMessage(e) }))
    .filter(
      (x): x is { entry: (typeof branch)[number]; msg: PiMessage } =>
        Boolean(
          x.msg &&
            (x.msg.role === "user" ||
              x.msg.role === "assistant" ||
              x.msg.customType === "rp:rewrite" ||
              x.msg.customType === "rp:greeting"),
        ),
    );

  if (msgEntries.length === 0) {
    ctx.ui.notify("当前分支暂无可隐藏的对话楼层。", "info");
    return;
  }

  const isEntryHidden = (x: (typeof msgEntries)[number]): boolean => {
    const fp = computeMessageFingerprint(x.msg);
    return state.hiddenEntryIds.has(x.entry.id) || state.hiddenFingerprints.has(fp);
  };

  const hasHidden = state.hiddenEntryIds.size > 0 || state.hiddenFingerprints.size > 0;
  const pool = hide ? msgEntries : msgEntries.filter(isEntryHidden);

  const arg = argsText.trim();
  if (arg) {
    if (!hide && pool.length === 0) {
      ctx.ui.notify("当前没有已隐藏的对话楼层。", "info");
      return;
    }
    const count = Math.max(1, Number(arg) || 1);
    const targets = pool.slice(-count);
    const ids = targets.map((x) => x.entry.id);
    const fps = targets.map((x) => computeMessageFingerprint(x.msg));
    rt.commitTx({ kind: "hide_toggle", entryIds: ids, fingerprints: fps, hidden: hide });
    rt.refreshHud(ctx);
    ctx.ui.notify(`已${hide ? "隐藏" : "恢复"}最近 ${ids.length} 条对话楼层（非破坏性，不删日志）。`, "info");
    return;
  }

  if (!hide && pool.length === 0 && !hasHidden) {
    ctx.ui.notify("当前没有已隐藏的对话楼层。", "info");
    return;
  }

  // Interactive floor picker showing last 16 messages (or only hidden floors in unhide mode)
  const recent = pool.slice(-16).reverse();
  const opts = recent.map((x, idx) => {
    const fp = computeMessageFingerprint(x.msg);
    const isHidden = state.hiddenEntryIds.has(x.entry.id) || state.hiddenFingerprints.has(fp);
    const roleTag = x.msg.role === "user" ? "玩家" : x.msg.customType === "rp:rewrite" ? "改写" : "叙事";
    const badge = isHidden ? "🙈已隐藏" : "👁可见";
    return `${idx + 1}. [${badge}] [${roleTag}] ${previewText(extractMsgPlain(x.msg), 50)}`;
  });

  const pick = await ctx.ui.select(
    hide ? "🙈 隐藏或恢复对话楼层（点击切换可见/隐藏）" : "👁 选择要恢复显示的已隐藏楼层",
    [...opts, ...(hasHidden ? ["✨ 一键恢复全部已隐藏楼层"] : []), "✕ 返回"],
  );
  if (!pick || pick.startsWith("✕")) return;

  if (pick.startsWith("✨")) {
    const userIds = Array.from(state.hiddenEntryIds).filter((id) => !state.systemHiddenEntryIds.has(id));
    const userFps = Array.from(state.hiddenFingerprints).filter((fp) => !state.systemHiddenFingerprints.has(fp));
    if (userIds.length === 0 && userFps.length === 0) {
      ctx.ui.notify("没有可恢复的用户手动隐藏楼层（系统自动隔离的 OOC/废稿保持隐藏）。", "info");
      return;
    }
    rt.commitTx({
      kind: "hide_toggle",
      entryIds: userIds,
      fingerprints: userFps,
      hidden: false,
      reason: "user",
    });
    rt.refreshHud(ctx);
    ctx.ui.notify(`已恢复 ${Math.max(userIds.length, userFps.length)} 条用户手动隐藏楼层（OOC/废稿保持隔离）。`, "info");
    return;
  }

  const idx = opts.indexOf(pick);
  const chosen = recent[idx];
  if (!chosen) return;
  const fp = computeMessageFingerprint(chosen.msg);
  const currentlyHidden = state.hiddenEntryIds.has(chosen.entry.id) || state.hiddenFingerprints.has(fp);
  const nextHidden = !currentlyHidden;
  rt.commitTx({ kind: "hide_toggle", entryIds: [chosen.entry.id], fingerprints: [fp], hidden: nextHidden });
  rt.refreshHud(ctx);
  ctx.ui.notify(`该楼层已设为：${nextHidden ? "隐藏（模型不可见）" : "恢复可见"}`, "info");
}

/** Humanized `/rp roll` & `Alt+G`: supports direct syntax OR 1-click dice presets + optional DC. */
export async function actionManualRoll(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const trimmed = argsText.trim();
  const preState = rt.getState();
  let expr = "";
  let dc: number | undefined;
  let reason = "";
  let chosenSkill: { name: string; modifier: number } | null = null;

  if (trimmed) {
    const dcMatch = /\bdc\s*(\d+)/i.exec(trimmed);
    dc = dcMatch ? Number(dcMatch[1]) : undefined;
    expr = trimmed.replace(/\bdc\s*\d+/i, "").trim() || "1d20";
  } else {
    const tensionVal = preState.sceneTension ?? 0;
    const positionLabel = tensionVal >= 70 ? "绝境 · 高危" : tensionVal >= 40 ? "冒险 · 标准" : "受控 · 稳健";
    const presetPick = await ctx.ui.select(`🎲 快捷掷骰检定（当前立场：${positionLabel}）`, [
      "⚡ 1d20 — 极速一键检定（免设 DC/事由）",
      "🎯 2d6 — 极速叙事检定（10+大胜 / 7-9代价成功 / 6-变故）",
      "1d20 — 标准二十面骰（自选 DC/技能）",
      "2d20kh1 — 优势检定（掷 2 颗取高）",
      "2d20kl1 — 劣势检定（掷 2 颗取低）",
      "1d100 — 百分骰 (COC / 技能检定)",
      "✏️ 输入自定义公式（如 4d6kh3+2）",
    ]);
    if (!presetPick) return;
    const isQuickRoll = presetPick.startsWith("⚡") || presetPick.startsWith("🎯");
    if (presetPick.startsWith("⚡")) {
      expr = "1d20";
    } else if (presetPick.startsWith("🎯")) {
      expr = "2d6";
    } else if (presetPick.startsWith("✏️")) {
      const custom = (await ctx.ui.input("输入掷骰公式（支持 kh/kl 与 +/- 修正）", "1d20+3"))?.trim();
      if (!custom) return;
      expr = custom;
    } else {
      expr = presetPick.split(" ")[0]!;
    }

    if (!isQuickRoll) {
      const dcPick = await ctx.ui.select("设置检定难度 (DC，可选)", [
        "不设难度（仅输出点数）",
        "DC 10（简单）",
        "DC 15（中等）",
        "DC 20（困难）",
        "✏️ 自定义 DC",
      ]);
      if (!dcPick) return;
      if (dcPick.startsWith("DC ")) {
        const m = /^DC\s+(\d+)/.exec(dcPick);
        if (m) dc = Number(m[1]);
      } else if (dcPick.startsWith("✏️")) {
        const dcRaw = await ctx.ui.input("输入目标 DC", "12");
        if (dcRaw === undefined) return;
        const d = Number(dcRaw.trim());
        if (Number.isFinite(d) && d > 0) dc = d;
      }
    }

    const modSkills = preState.active
      ? (preState.currentPersona?.skills ?? []).filter(
          (sk) => typeof sk.modifier === "number" && Number.isFinite(sk.modifier) && sk.modifier !== 0 && sk.name.trim(),
        )
      : [];
    if (modSkills.length > 0) {
      const skillOpts = [
        "○ 不指定技能（可按事由自动匹配）",
        ...modSkills.map(
          (sk) => `🎯 ${sk.name}${sk.level ? ` [${sk.level}]` : ""} (${sk.modifier! >= 0 ? "+" : ""}${Math.trunc(sk.modifier!)})`,
        ),
      ];
      const skPick = await ctx.ui.select("🎯 套用马甲技能加值（可选）", skillOpts);
      if (!skPick) return;
      const skIdx = skillOpts.indexOf(skPick) - 1;
      if (skIdx >= 0 && modSkills[skIdx]) {
        chosenSkill = { name: modSkills[skIdx]!.name.trim(), modifier: Math.trunc(modSkills[skIdx]!.modifier!) };
      }
    }

    const reasonRaw = isQuickRoll ? (chosenSkill ? chosenSkill.name : "") : await ctx.ui.input("检定事由（可留空）", chosenSkill ? chosenSkill.name : "");
    if (reasonRaw === undefined) return;
    reason = reasonRaw.trim();
  }

  // Compute Persona v2 skill bonus & active impairing condition penalty (-2) for parity with rp_roll_check
  let totalAutoBonus = 0;
  const bonusNotes: string[] = [];
  const stateForBonuses = rt.getState();
  if (stateForBonuses.active) {
    if (chosenSkill) {
      totalAutoBonus += chosenSkill.modifier;
      bonusNotes.push(`技能 ${chosenSkill.name} ${chosenSkill.modifier >= 0 ? "+" : ""}${chosenSkill.modifier}`);
    } else if (stateForBonuses.currentPersona?.skills?.length) {
      const searchHay = `${reason} ${trimmed}`.toLowerCase();
      if (searchHay.trim()) {
        const matchedSkill = stateForBonuses.currentPersona.skills.find(
          (sk) =>
            typeof sk.modifier === "number" &&
            Number.isFinite(sk.modifier) &&
            sk.modifier !== 0 &&
            sk.name.trim().length > 0 &&
            searchHay.includes(sk.name.trim().toLowerCase()),
        );
        if (matchedSkill && matchedSkill.modifier) {
          const mod = Math.trunc(matchedSkill.modifier);
          totalAutoBonus += mod;
          bonusNotes.push(`技能 ${matchedSkill.name} ${mod >= 0 ? "+" : ""}${mod}`);
        }
      }
    }
    const IMPAIR_RE = /重伤|濒危|虚弱|中毒|束缚|眩晕|疲惫|瘫痪|wounded|injured|weakened|poisoned|restrained|stunned|exhausted/i;
    const personaLow = (stateForBonuses.currentPersona?.name ?? "").toLowerCase();
    const impairing = Object.values(stateForBonuses.conditions).find(
      (c) =>
        (c.actorId.toLowerCase() === "player" || (Boolean(personaLow) && c.actorId.toLowerCase() === personaLow)) &&
        IMPAIR_RE.test(c.label),
    );
    if (impairing) {
      totalAutoBonus -= 2;
      bonusNotes.push(`状态 ${impairing.label} -2`);
    }
  }

  try {
    const res = rollDiceCheck({ expression: expr, extraModifier: totalAutoBonus, dc });
    const outcomeText =
      res.critical === "nat_max"
        ? "大成功 ★"
        : res.critical === "nat_min"
          ? "大失败 ✖"
          : res.success === true
            ? "检定成功 ✓"
            : res.success === false
              ? "检定失败 ✗"
              : null;
    const keptText =
      res.keptRolls.length !== res.rolls.length ? `  保留 [${res.keptRolls.join(", ")}]` : "";
    const bonusText = bonusNotes.length > 0 ? `  [${bonusNotes.join("；")}]` : "";
    const lines = [
      `公式：${res.expression}${bonusText}${reason ? `  ·  事由：${reason}` : ""}`,
      `骰面：[${res.rolls.join(", ")}]${keptText}${res.modifier ? `  修正 ${res.modifier >= 0 ? "+" : ""}${res.modifier}` : ""}`,
      `总计：${res.total}${dc !== undefined ? `  /  DC ${dc}` : ""}${outcomeText ? `  →  ${outcomeText}` : ""}`,
    ];
    const curState = rt.getState();
    if (curState.active) {
      rt.commitTx({
        kind: "roll_record",
        roll: {
          turn: curState.turn,
          actor: curState.currentPersona.name,
          expression: res.expression,
          rolls: res.rolls,
          keptRolls: res.keptRolls,
          modifier: res.modifier,
          total: res.total,
          dc,
          success: res.success,
          critical: res.critical ?? null,
          reason: reason || undefined,
          source: "manual",
        },
      });
      rt.refreshHud(ctx);
    }

    let sendMode: "none" | "strict" | "fail_forward" | "devils_bargain" = "none";
    if (curState.active && !trimmed) {
      const isFailureOrClose = res.success === false || res.tier === "partial_success" || res.tier === "miss" || (dc !== undefined && res.total < dc);
      const tierBadge =
        res.tier === "full_success"
          ? "完全成功"
          : res.tier === "partial_success"
            ? "代价成功(7-9/擦边)"
            : res.tier === "miss"
              ? "失手变故"
              : outcomeText;
      const rollOpts = isFailureOrClose
        ? [
            "😈 接受「魔鬼交易」换取成功（立刻达成目标，但引发 1 项不可逆代价/警戒+1）",
            "🔥 向前失败 / 代价成功（推进剧情，付出代价或触发新变故）",
            "🚀 严格按检定结果发给 AI 续写",
            "👀 仅记录点数，不触发 AI 回复",
          ]
        : [
            "🚀 将本次检定结果发给 AI 续写剧情（推荐）",
            "👀 仅记录点数，不触发 AI 回复",
          ];
      const follow = await ctx.ui.select(
        `🎲 ${res.expression} → ${res.total}${tierBadge ? ` · ${tierBadge}` : ""}`,
        rollOpts,
      );
      if (follow?.startsWith("😈")) sendMode = "devils_bargain";
      else if (follow?.startsWith("🔥")) sendMode = "fail_forward";
      else if (follow?.startsWith("🚀")) sendMode = "strict";
    }

    if (sendMode !== "none") {
      const busy = ctx.isIdle?.() === false;
      const pacingDirective =
        sendMode === "devils_bargain"
          ? "玩家接受了「魔鬼交易（Devil's Bargain）」：请让本次行动成功达成核心目标，但必须立刻兑现一项不可逆的戏剧代价（如势力警戒升级、遗留铁证、重要NPC起疑或推进一条危机时钟）。"
          : sendMode === "fail_forward" || res.tier === "partial_success"
            ? "采用「向前失败 / 代价成功（Fail Forward / PbtA 7-9）」原则：绝不让剧情原地卡死，让主角勉强达成目标但付出明确代价（受伤/暴露/欠人情/触发警报），或顺势引爆新的戏剧变故。"
            : res.success === false || res.tier === "miss"
              ? "请严格依据失手结果继续演绎，并顺势带出新的阻力或危机推进，不让剧情原地停滞。"
              : "请严格依据此判定结果继续演绎剧情。";
      const rollPrompt = `[玩家掷骰检定] 公式：${res.expression}${reason ? `（事由：${reason}）` : ""}，结果：${res.total}${dc !== undefined ? ` / DC ${dc}` : ""}${outcomeText ? ` → ${outcomeText}` : ""}。${pacingDirective}`;
      rt.pi.sendMessage(
        {
          customType: "rp:event",
          content: lines.join("\n"),
          display: true,
          details: {
            kind: "roll",
            title: `掷骰 ${res.expression}`,
            subtitle: outcomeText ?? `结果 ${res.total}`,
            ...res,
          },
        },
        { triggerTurn: false },
      );
      rt.pi.sendUserMessage?.(rollPrompt, busy ? { deliverAs: "followUp" } : undefined);
    } else {
      rt.pi.sendMessage(
        {
          customType: "rp:event",
          content: lines.join("\n"),
          display: true,
          details: {
            kind: "roll",
            title: `掷骰 ${res.expression}`,
            subtitle: outcomeText ?? `结果 ${res.total}`,
            ...res,
          },
        },
        { triggerTurn: false },
      );
    }
  } catch (err) {
    ctx.ui.notify(`无效掷骰公式：${(err as Error).message}`, "error");
  }
}

export async function actionSkipMontage(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  let spanKind: "hours" | "days" | "long" | "scene_only" = "days";
  let desc = argsText.trim();
  let playerPlan = "";

  if (!desc) {
    const pick = await ctx.ui.select("⏳ 时间推进与幕间世界推演 (Downtime)", [
      "🌅 下一时段（几小时后 / 今晚 / 次日清晨）",
      "⏳ 跨日休整（数日后 · 推演幕后势力与时钟进展）",
      "🗓 长线跃迁（半月 / 换季 / 进入新阶段 · 全量幕间推演）",
      "📍 纯切地点（不推进时间，只换当前场景）",
      "✏️ 自定义时间与去向",
      "✕ 取消",
    ]);
    if (!pick || pick.startsWith("✕")) return;

    if (pick.startsWith("📍")) {
      spanKind = "scene_only";
      const loc = (await ctx.ui.input("输入要切往的新地点", state.location || ""))?.trim();
      if (!loc) return;
      const npcsInput = await ctx.ui.input("新地点在场人物（逗号分隔，可留空）", "");
      if (npcsInput === undefined) return;
      const npcsRaw = npcsInput;
      const npcs = npcsRaw.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
      rt.commitTx({ kind: "location_set", location: loc, presentNpcs: npcs });
      rt.refreshHud(ctx);
      const busy = ctx.isIdle?.() === false;
      rt.pi.sendMessage(
        {
          customType: "rp:era",
          content: `[场景切换：${loc}] 自然切入新地点的当下氛围与在场人物动态，将行动权交给玩家。`,
          display: true,
          details: { fromEra: state.era, toEra: state.era, kind: "scene_shift" },
        },
        busy ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: true },
      );
      return;
    }

    if (pick.startsWith("🌅")) {
      spanKind = "hours";
      const sub = await ctx.ui.select("选择目标时段", ["次日清晨", "数小时后", "夜幕降临", "✏️ 自定义"]);
      if (!sub) return;
      desc = sub.startsWith("✏️") ? ((await ctx.ui.input("输入目标时段", "次日清晨"))?.trim() || "") : sub;
    } else if (pick.startsWith("⏳")) {
      spanKind = "days";
      const sub = await ctx.ui.select("选择跨日跨度", ["3天后", "7天后", "半月后", "✏️ 自定义"]);
      if (!sub) return;
      desc = sub.startsWith("✏️") ? ((await ctx.ui.input("输入时间跨度", "3天后"))?.trim() || "") : sub;
    } else if (pick.startsWith("🗓")) {
      spanKind = "long";
      desc = (await ctx.ui.input("输入长线时间或新阶段名称（如：入冬大雪、半年后、进入第二幕）", "一月后"))?.trim() || "";
    } else {
      desc = (await ctx.ui.input("输入时间推进或场景描述", "次日清晨"))?.trim() || "";
    }
    if (!desc) return;

    if (spanKind === "days" || spanKind === "long") {
      const planInput = await ctx.ui.input("这段时间主角主要做什么？（可留空自动推演）", "");
      if (planInput === undefined) return;
      playerPlan = planInput.trim();
    }
  }

  const parsedSpan = parseTimeSpan(desc);
  const dayDelta = parsedSpan.dayDelta;
  const isStageChange = /(?:第[一二三四五六七八九十0-9]+[幕章篇卷]|纪元|Act\s+[IVX0-9]+|Chapter)/i.test(desc);
  const nextEra = isStageChange ? desc : state.era;

  const worldSignalText = [
    card.identity.name,
    card.frozen.description,
    card.frozen.scenario,
    state.archetype,
  ].join("\n");
  const lifespanProfile = detectLifespanProfile(worldSignalText);
  const calendarAnchor = computeCalendarAnchor(state.worldTimeLabel, parsedSpan.years, dayDelta);

  let continuityMode: ContinuityMode =
    lifespanProfile === "long_lived"
      ? "immortal_span"
      : lifespanProfile === "scifi_stasis" && parsedSpan.years >= 30
        ? "stasis_or_portal"
        : "natural_aging";

  if (parsedSpan.years >= 30) {
    const yearNote = calendarAnchor?.targetEraLabel ? ` → 推算年份：${calendarAnchor.targetEraLabel}` : "";
    const mortalWarning =
      lifespanProfile === "mortal" && parsedSpan.years >= 60
        ? `⚠️ 跨度 ${parsedSpan.years} 年已超出凡人自然寿命${yearNote}，请选择延续方式：`
        : `⏳ 长跨度时间跃迁（${parsedSpan.years} 年${yearNote}），请选择世界延续方式：`;

    const modeOptions =
      lifespanProfile === "mortal" && parsedSpan.years >= 60
        ? [
            "🧬 世代更替（旧角色老去/作古，改以遗产、后人或新主角承接）",
            "❄️ 休眠 / 封印 / 穿越（主角肉身停滞，醒来故人多已不在）",
            "🕰️ 强行按长生/奇幻处理（主角存活，凡人世界沧海桑田）",
            "✏️ 取消并返回缩短时间跨度",
          ]
        : [
            "🕰️ 自然衰老 / 正常度过（按当前世界观寿命自然演进）",
            "🧬 世代更替（切换至下一代/继承者视角）",
            "❄️ 休眠 / 封印 / 穿越（主角停滞，外界沧海桑田）",
            "✏️ 取消并返回修改跨度",
          ];

    const pickedMode = await ctx.ui.select(mortalWarning, modeOptions);
    if (!pickedMode || pickedMode.startsWith("✏️")) {
      ctx.ui.notify("已取消本次超长跨度推进。", "info");
      return;
    }
    if (pickedMode.startsWith("🧬")) continuityMode = "generational_legacy";
    else if (pickedMode.startsWith("❄️")) continuityMode = "stasis_or_portal";
    else if (pickedMode.startsWith("🕰️")) {
      continuityMode = lifespanProfile === "long_lived" || parsedSpan.years >= 60 ? "immortal_span" : "natural_aging";
    }
  }

  interface DowntimeSimResult {
    worldTimeLabel?: string;
    location?: string;
    presentNpcs?: string[];
    clockDeltas?: Array<{ clockId: string; delta: number; reason?: string }>;
    factionDeltas?: Array<{ factionId: string; repDelta?: number; heatDelta?: number; reason?: string }>;
    offscreenEvents?: Array<{ statement: string; public?: boolean; entities?: string[] }>;
    openingBeat?: string;
  }

  let sim: DowntimeSimResult | null = null;
  let simTask: GuardedTaskHandle | null = null;
  if (canCompleteWithRegistry(ctx)) {
    const activeClocks = Object.values(state.clocks)
      .filter((c) => !c.completed)
      .map((c) => `${c.clockId} (${c.label}: ${c.value}/${c.max})`);
    const openHooks = Array.from(state.foresights.values())
      .filter((h) => h.status === "open")
      .slice(0, 4)
      .map((h) => h.summary);
    const activeAgendas = Object.values(state.npcAgendas)
      .slice(0, 4)
      .map((ag) => `${ag.actorId}: ${ag.goal}${ag.currentActivity ? ` (${ag.currentActivity})` : ""}`);
    const recentFacts = getActiveFacts(state)
      .slice(0, 8)
      .map((f) => f.statement);
    const factionEntries = Object.values(state.factions);
    const isDeepSkip = dayDelta >= 7 || parsedSpan.years >= 1 || factionEntries.length >= 2;
    const factionSummary = isDeepSkip
      ? factionEntries
          .slice(0, 6)
          .map((f) => `${f.name} (standing=${f.standing}, heat=${f.heat}/6, stance=${f.stance})`)
      : [];
    const activeCommitments = isDeepSkip
      ? Array.from(state.commitments.values())
          .filter((c) => c.status === "active")
          .slice(0, 5)
          .map((c) => `${c.actor}->${c.target}: ${c.promise}`)
      : [];
    const bondSummary = isDeepSkip
      ? Object.values(state.pairBonds)
          .slice(0, 5)
          .map((b) => `${b.actorA}<->${b.actorB}(${b.stance}, tension=${b.tension})`)
      : [];

    const continuityDirective = buildContinuityDirective(continuityMode, parsedSpan.years, lifespanProfile);

    const simPrompt =
      `You are an off-screen world simulator for "${card.identity.name}". ` +
      `Given a time jump ("${desc}") and the player's downtime intent, simulate what realistically happens off-screen across factions, clocks, NPC agendas, commitments, and open threads. ` +
      `${continuityDirective} ` +
      (calendarAnchor ? `${calendarAnchor.exactHint} ` : "") +
      `Return ONLY strict JSON:\n` +
      (isDeepSkip
        ? `{"worldTimeLabel":"new in-world time string","location":"new or same location","presentNpcs":["names"],"clockDeltas":[{"clockId":"existing_id","delta":1,"reason":"why"}],"factionDeltas":[{"factionId":"existing_id","repDelta":0,"heatDelta":1,"reason":"why"}],"offscreenEvents":[{"statement":"concise event","public":true,"entities":["name"]}],"openingBeat":"1-2 sentence concrete opening sensory hook for the new scene"}\n` +
          `Rules: Ground clockDeltas/factionDeltas strictly to existing IDs (0-3 entries). OffscreenEvents: 2-4 realistic causal developments across factions/agendas (mark secret moves public:false). Match the story's language.`
        : `{"worldTimeLabel":"new in-world time string","location":"new or same location","presentNpcs":["names"],"clockDeltas":[{"clockId":"existing_id","delta":1,"reason":"why"}],"offscreenEvents":[{"statement":"concise event","public":true,"entities":["name"]}],"openingBeat":"1-2 sentence concrete opening sensory hook for the new scene"}\n` +
          `Rules: Keep clockDeltas grounded to existing clockIds (0-2 entries, delta 1-2). OffscreenEvents: 1-2 realistic developments (mark secret faction moves public:false). Match the story's language.`);

    const simInput =
      `Current time: ${state.worldTimeLabel || "unset"} | Location: ${state.location || "unset"} | Present: ${state.presentNpcs.join(", ") || "none"}\n` +
      `World lifespan profile: ${lifespanProfile} | Time jump: ${desc} (≈${dayDelta} days / ${parsedSpan.years} years)\n` +
      (calendarAnchor ? `Authoritative target year: ${calendarAnchor.targetEraLabel ?? calendarAnchor.targetYear}\n` : "") +
      (playerPlan ? `Player downtime activity: ${playerPlan}\n` : "") +
      (activeClocks.length ? `Active clocks: ${activeClocks.join("; ")}\n` : "") +
      (factionSummary.length ? `Factions: ${factionSummary.join("; ")}\n` : "") +
      (activeAgendas.length ? `Active NPC agendas: ${activeAgendas.join("; ")}\n` : "") +
      (activeCommitments.length ? `Active commitments: ${activeCommitments.join("; ")}\n` : "") +
      (bondSummary.length ? `NPC pair bonds: ${bondSummary.join("; ")}\n` : "") +
      (openHooks.length ? `Open foresights: ${openHooks.join("; ")}\n` : "") +
      (recentFacts.length ? `Recent facts: ${recentFacts.join(" | ")}\n` : "");

    const task = beginGuardedLlmTask(rt, ctx, isDeepSkip ? `正在深度推演「${desc}」期间的各方势力与幕后变动…` : `正在推演「${desc}」期间的世界变化…`);
    simTask = task;
    let simFailed = false;
    try {
      const targetModel = resolveSidecarModel(ctx, state.sidecarModel) ?? ctx.model;
      const raw = await completeWithRegistry(ctx, targetModel, {
        systemPrompt: simPrompt,
        userPrompt: simInput,
        maxTokens: isDeepSkip ? 1600 : 600,
        signal: task.signal,
      });
      sim = extractJsonObject<DowntimeSimResult>(raw);
    } catch (err) {
      sim = null;
      simFailed = true;
      ctx.ui.notify(`幕间推演模型调用失败：${(err as Error).message}`, "warning");
    } finally {
      task.cleanup();
    }
    if (!task.isStillValid()) {
      ctx.ui.notify("会话或分支已变更，已放弃本次幕间推演结果。", "warning");
      return;
    }
    if (simFailed) {
      const proceedPlain = await ctx.ui.confirm("推演失败，是否仅推进时间并继续？", `目标跨度：${desc}`);
      if (!proceedPlain) return;
    }
  }

  if (sim) {
    // Hard-enforce mathematically computed calendar anchor if LLM hallucinated a conflicting reign/year!
    if (calendarAnchor?.targetEraLabel && sim.worldTimeLabel) {
      const hasExactYear =
        sim.worldTimeLabel.includes(calendarAnchor.targetEraLabel) ||
        sim.worldTimeLabel.includes(String(calendarAnchor.targetYear));
      if (!hasExactYear) {
        const seasonTail = /(?:春|夏|秋|冬|正月|腊月|冬月|初春|深秋|盛夏|隆冬|清晨|黄昏|夜)[^（(\s]{0,6}/.exec(sim.worldTimeLabel)?.[0];
        sim.worldTimeLabel = seasonTail
          ? `${calendarAnchor.targetEraLabel}·${seasonTail}`
          : calendarAnchor.targetEraLabel;
      }
    }
    const previewLines = [
      `🕒 新时间：${sim.worldTimeLabel || calendarAnchor?.targetEraLabel || desc}`,
      sim.location ? `📍 新地点：${sim.location}${sim.presentNpcs?.length ? `（在场：${sim.presentNpcs.join("、")}）` : ""}` : null,
      sim.clockDeltas?.length
        ? `⏳ 时钟推进：${sim.clockDeltas.map((c) => `${state.clocks[c.clockId]?.label ?? c.clockId} +${c.delta}${c.reason ? `（${c.reason}）` : ""}`).join("；")}`
        : null,
      sim.factionDeltas?.length
        ? `🏛 势力变动：${sim.factionDeltas.map((f) => {
            const fidLow = String(f.factionId ?? "").trim().toLowerCase();
            const matched = state.factions[f.factionId] ?? Object.values(state.factions).find((x) => x.name.toLowerCase() === fidLow);
            return `${matched?.name ?? f.factionId} ${[f.repDelta ? `声望${f.repDelta > 0 ? "+" : ""}${f.repDelta}` : "", f.heatDelta ? `警戒${f.heatDelta > 0 ? "+" : ""}${f.heatDelta}` : ""].filter(Boolean).join("/")}${f.reason ? `（${f.reason}）` : ""}`;
          }).join("；")}`
        : null,
      ...(sim.offscreenEvents ?? []).filter((e) => e.public !== false).map((e) => `📰 世界变动：${e.statement}`),
      (sim.offscreenEvents ?? []).some((e) => e.public === false)
        ? `🔒 幕后暗流：已暗中推演 ${(sim.offscreenEvents ?? []).filter((e) => e.public === false).length} 条（对玩家保密，待剧情探索触发）`
        : null,
      sim.openingBeat ? `🎬 切入镜头：${sim.openingBeat}` : null,
    ].filter(Boolean);

    const ok = await ctx.ui.confirm("确认应用幕间世界推演结果？", previewLines.join("\n"));
    if (!ok) {
      ctx.ui.notify("已取消本次时间推进。", "info");
      return;
    }
    if (simTask && !simTask.isStillValid()) {
      ctx.ui.notify("会话或分支已变更，已放弃应用幕间推演结果。", "warning");
      return;
    }
  }

  if (isStageChange && nextEra !== state.era) {
    rt.commitTx({
      kind: "era_advance",
      fromEra: state.era,
      toEra: nextEra,
      milestoneUnlocked: [],
      montageSummary: desc,
      turn: state.turn,
    });
  }

  const nextTimeLabel =
    sim?.worldTimeLabel?.trim() ||
    calendarAnchor?.targetEraLabel ||
    (dayDelta > 0 && !/第\s*\d+\s*天/.test(desc) ? `第 ${state.day + dayDelta} 天 · ${desc}` : desc);
  rt.commitTx({
    kind: "clock_tick",
    beatDelta: 0,
    dayDelta,
    worldTimeLabel: nextTimeLabel,
  });

  if (sim?.location && sim.location.trim()) {
    rt.commitTx({
      kind: "location_set",
      location: sim.location.trim(),
      presentNpcs: Array.isArray(sim.presentNpcs) ? sim.presentNpcs.filter(Boolean) : state.presentNpcs,
    });
  }

  if (sim?.clockDeltas) {
    for (const cd of sim.clockDeltas) {
      const existing = state.clocks[cd.clockId];
      if (!existing || !Number.isFinite(cd.delta) || cd.delta === 0) continue;
      rt.commitTx({
        kind: "progress_clock",
        clockId: existing.clockId,
        label: existing.label,
        delta: Math.max(-2, Math.min(3, Math.round(cd.delta))),
        max: existing.max,
      });
    }
  }

  if (sim?.factionDeltas) {
    for (const fd of sim.factionDeltas.slice(0, 4)) {
      const fidLow = String(fd.factionId ?? "").trim().toLowerCase();
      const existing =
        state.factions[fd.factionId] ??
        Object.values(state.factions).find((x) => x.name.toLowerCase() === fidLow);
      if (!existing) continue;
      const repDelta = typeof fd.repDelta === "number" && Number.isFinite(fd.repDelta) ? Math.max(-30, Math.min(30, Math.round(fd.repDelta))) : 0;
      const heatDelta = typeof fd.heatDelta === "number" && Number.isFinite(fd.heatDelta) ? Math.max(-2, Math.min(3, Math.round(fd.heatDelta))) : 0;
      if (repDelta === 0 && heatDelta === 0) continue;
      rt.commitTx({
        kind: "faction_upsert",
        faction: {
          ...existing,
          standing: Math.max(-100, Math.min(100, existing.standing + repDelta)),
          heat: Math.max(0, Math.min(6, existing.heat + heatDelta)),
          note: fd.reason ? fd.reason.slice(0, 80) : existing.note,
          updatedTurn: state.turn,
        },
      });
    }
  }

  if (sim?.offscreenEvents) {
    for (const ev of sim.offscreenEvents.slice(0, 4)) {
      if (!ev?.statement?.trim()) continue;
      rt.commitTx({
        kind: "fact_add",
        fact: {
          id: `downtime_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          statement: ev.statement.trim(),
          entities: Array.isArray(ev.entities) ? ev.entities.filter(Boolean) : [],
          validFromTurn: state.turn,
          validUntilTurn: null,
          witnessIds: ev.public === false ? ["narrator"] : "public",
        },
      });
    }
  }

  rt.refreshHud(ctx);

  const publicNotes = (sim?.offscreenEvents ?? [])
    .filter((e) => e.public !== false && e.statement)
    .map((e) => `- ${e.statement}`)
    .join("\n");
  const transitionContent = [
    `[时间推进：${nextTimeLabel}${sim?.location ? ` · ${sim.location}` : ""}]`,
    playerPlan ? `期间主角去向：${playerPlan}` : null,
    publicNotes ? `期间外界已知变化：\n${publicNotes}` : null,
    sim?.openingBeat ? `开场切入点：${sim.openingBeat}` : null,
    `请用克制具体的细节自然切入新时间点后的第一场戏（不要泄露标记为盲区的幕后暗流），将主动权交给玩家。`,
  ]
    .filter(Boolean)
    .join("\n");

  const busy = ctx.isIdle?.() === false;
  rt.pi.sendMessage(
    {
      customType: "rp:era",
      content: transitionContent,
      display: true,
      details: { fromEra: state.era, toEra: nextEra, kind: "downtime" },
    },
    busy ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: true },
  );
}

/** Humanized multi-character co-cast manager (interactive checklist + CLI subcommands). */
export async function actionManageCast(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  const [sub, slug] = argsText.trim().split(/\s+/);
  if (sub === "add" && slug) {
    const resolved = resolveCardBySlug(ctx.cwd, slug);
    if (!resolved) {
      ctx.ui.notify(`未找到角色卡：${slug}`, "error");
      return;
    }
    const next = Array.from(new Set([...state.activeCharacters, slug]));
    rt.commitTx({ kind: "cast_set", slugs: next });
    rt.reloadRuntime(ctx);
    rt.refreshHud(ctx);
    ctx.ui.notify(`已将「${resolved.card.identity.name}」加入同场共演。`, "info");
    return;
  }
  if (sub === "remove" && slug) {
    if (slug === state.cardSlug) {
      ctx.ui.notify("无法移除主角色卡，请使用 /rp load 切换主角色。", "warning");
      return;
    }
    const next = state.activeCharacters.filter((s) => s !== slug);
    rt.commitTx({ kind: "cast_set", slugs: next });
    rt.reloadRuntime(ctx);
    rt.refreshHud(ctx);
    ctx.ui.notify(`已将 ${slug} 移出同场共演。`, "info");
    return;
  }

  // Interactive checklist of all cards in library
  const allCards = listAllCardSummaries(ctx.cwd);
  while (true) {
    const curr = new Set(rt.getState().activeCharacters);
    const opts = allCards.map((c) => {
      const isPrimary = c.slug === rt.getState().cardSlug;
      const inCast = curr.has(c.slug);
      const badge = isPrimary ? "★主卡" : inCast ? "✅共演中" : "⬜未上场";
      return `${badge}  ${c.name} (${c.slug})`;
    });
    const pick = await ctx.ui.select(
      `👥 同场共演管理（当前 ${rt.getState().activeCharacters.length} 张卡，点击切换上场/退场）`,
      [...opts, "✕ 完成"],
    );
    if (!pick || pick.startsWith("✕")) return;
    const idx = opts.indexOf(pick);
    const chosen = allCards[idx];
    if (!chosen) continue;
    if (chosen.slug === rt.getState().cardSlug) {
      ctx.ui.notify("主角色卡始终在场；如需更换主角色请使用 /rp load。", "info");
      continue;
    }
    const next = curr.has(chosen.slug)
      ? rt.getState().activeCharacters.filter((s) => s !== chosen.slug)
      : [...rt.getState().activeCharacters, chosen.slug];
    rt.commitTx({ kind: "cast_set", slugs: next });
    rt.reloadRuntime(ctx);
    rt.refreshHud(ctx);
    ctx.ui.notify(
      curr.has(chosen.slug) ? `「${chosen.name}」已退场` : `「${chosen.name}」已加入同场共演（含世界书联动）`,
      "info",
    );
  }
}

export async function actionSelectPacing(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  const arg = argsText.trim().toLowerCase();
  let mode: PacingMode | undefined;
  const pacingZh: Record<PacingMode, string> = { relaxed: "舒缓", balanced: "均衡", dramatic: "紧张" };
  if (arg === "relaxed" || arg === "balanced" || arg === "dramatic") {
    mode = arg;
  } else {
    const pick = await ctx.ui.select(`🎚 选择叙事节奏（当前：${pacingZh[state.pacingMode]}）`, [
      "舒缓 — 细腻氛围与日常互动",
      "均衡 — 自然推进（默认）",
      "紧张 — 强冲突与悬念推进",
    ]);
    if (!pick) return;
    mode = pick.startsWith("舒缓") ? "relaxed" : pick.startsWith("紧张") ? "dramatic" : "balanced";
  }
  rt.commitTx({ kind: "config_patch", pacingMode: mode });
  rt.refreshHud(ctx);
  ctx.ui.notify(`叙事节奏已切换为：${pacingZh[mode]}`, "info");
}

export async function actionSetHud(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  const arg = argsText.trim() as HudMode;
  let next: HudMode;
  if (arg === "minimal" || arg === "full" || arg === "off") {
    next = arg;
  } else {
    next = state.hudMode === "minimal" ? "full" : state.hudMode === "full" ? "off" : "minimal";
  }
  rt.commitTx({ kind: "config_patch", hudMode: next });
  rt.refreshHud(ctx);
  const zh: Record<HudMode, string> = { minimal: "极简状态栏", full: "完整世界面板条", off: "隐藏" };
  ctx.ui.notify(`HUD 模式：${zh[next]}`, "info");
}

export async function actionSetSettlementMode(
  rt: RpRuntimeHandle,
  ctx: PiExtensionContext,
  argsText: string,
): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  const arg = argsText.trim() as SettlementMode;
  let next: SettlementMode | undefined;
  if (arg === "off" || arg === "tool-assisted" || arg === "full-tools" || arg === "sidecar-light") {
    next = arg;
  } else {
    const pick = await ctx.ui.select(`⚙ 引擎运行模式（当前：${state.settlementMode === "tool-assisted" ? "全能模式" : state.settlementMode === "sidecar-light" ? "纯文学后台" : "纯聊天"}）`, [
      "tool-assisted — 全能模式（默认 · 单模型随行 [[RP_DELTA]] + 漂移自愈 + 视角隔离）",
      "full-tools — 全工具直控模式（暴露全部 7 个 RP 工具，免 [[RP_DELTA]] 文本语法）",
      "sidecar-light — 纯文学后台（独立小模型静默记账，仍保留掷骰）",
      "off — 纯聊天（关闭自动工具与记账）",
    ]);
    if (!pick) return;
    next = pick.split(" ")[0] as SettlementMode;
  }
  rt.commitTx({ kind: "config_patch", settlementMode: next });
  rt.activateRpTools();
  rt.refreshHud(ctx);
  ctx.ui.notify(`结算模式已切换为：${next}`, "info");
}

export async function actionToggleRawPassthrough(
  rt: RpRuntimeHandle,
  ctx: PiExtensionContext,
  argsText: string,
): Promise<void> {
  const state = rt.getState();
  if (!state.active || !state.cardSlug || !state.worldDir) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  const arg = argsText.trim().toLowerCase();
  const next = arg === "on" ? true : arg === "off" ? false : !state.rawPassthrough;
  const rawJson = loadRawCardJson(state.worldDir, state.cardSlug);
  const currentCard = rt.getCard();
  if (rawJson && currentCard) {
    const recompiled = compileCharacterCard(rawJson, currentCard.specOrigin, {
      rawPassthrough: next,
    });
    if (currentCard.worldProfile?.source === "llm-analyzed") {
      applyAnalyzedProfileToCard(recompiled, currentCard.worldProfile, true);
    }
    saveCompiledCard({ baseDir: state.worldDir, card: recompiled, rawJson });
  }
  rt.commitTx({ kind: "config_patch", rawPassthrough: next });
  rt.reloadRuntime(ctx);
  rt.refreshHud(ctx);
  ctx.ui.notify(
    `原味直通模式：${next ? "已开启（完全跳过前端壳剥离）" : "已关闭（智能剥离酒馆前端壳，保留 100% 灵魂设定）"}`,
    "info",
  );
}

export async function actionShowShortcuts(ctx: PiExtensionContext): Promise<void> {
  await ctx.ui.select(
    `⌨️ RP 核心快捷键（共 ${RP_SHORTCUT_LIST.length} 项）`,
    [...RP_SHORTCUT_LIST.map((s) => `${s.key.padEnd(8)}  ${s.label} — ${s.description}`), "✕ 关闭"],
  );
}

/** L1 One-Click AI 7-Dimension Deep Card Analyzer (`/rp analyze`): extracts full structured narrative world and caches it permanently to card.compiled.json. */
export async function actionAnalyzeCard(rt: RpRuntimeHandle, ctx: PiExtensionContext): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active || !card) {
    ctx.ui.notify("请先加载一张角色卡再执行 /rp analyze 智能建档。", "warning");
    return;
  }
  if (!canCompleteWithRegistry(ctx)) {
    ctx.ui.notify("当前环境不支持模型调用，无法执行智能建档。", "warning");
    return;
  }

  const isGiantCard = (card.frozen.description || "").length > 60_000;
  if (isGiantCard) {
    const modePick = await ctx.ui.select(
      `✨ 检测到长篇巨卡（${Math.round((card.frozen.description || "").length / 1000)}K 字），将启用多卷并发深度建档`,
      [
        "⚡ 后台异步建档（立即继续游玩，完成后自动落盘并提示）",
        "🔍 前台等待建档（完成后预览并手动确认）",
      ],
    );
    if (!modePick) return;
    if (modePick.startsWith("⚡")) {
      const startSlug = state.cardSlug;
      const startWorldDir = state.worldDir;
      const sidecarKey = state.sidecarModel;
      const startSessionId = ctx.sessionManager.getSessionId?.();
      const startLeafId = ctx.sessionManager.getLeafId();
      ctx.ui.notify("⚡ 已在后台启动多卷并发深度建档，你可以直接继续游玩，完成后会自动通知。", "info");
      void analyzeGiantCardMultiPass(ctx, card, sidecarKey)
        .then((bgRes) => {
          if (!bgRes) {
            ctx.ui.notify("后台多卷建档未能解析结构化结果，可稍后重试。", "warning");
            return;
          }
          const { profile: bgProfile, initialStats: bgStats } = bgRes;
          applyAnalyzedProfileToCard(card, bgProfile, true, bgStats);
          if (startWorldDir) {
            try {
              saveUpdatedCard(startWorldDir, card);
            } catch {
              // ignore disk write failure in background
            }
          }
          const cur = rt.getState();
          const curSessionId = ctx.sessionManager.getSessionId?.();
          const sameSession = !startSessionId || !curSessionId || curSessionId === startSessionId;
          const curBranch = ctx.sessionManager.getBranch?.() ?? [];
          const onSameLineage = !startLeafId || curBranch.some((e) => e.id === startLeafId);
          if (sameSession && onSameLineage && cur.active && cur.cardSlug === startSlug) {
            hydrateWorldProfileAndVariables(rt, card, "llm_analyze");
            rt.reloadRuntime(ctx);
            rt.refreshHud(ctx);
          }
          ctx.ui.notify(
            `✅ 后台多卷建档已完成并永久缓存（${bgStats.length} 项变量 · ${bgProfile.suggestedCfsmAxes.length} 条心态轴 · ${bgProfile.initialFacts?.length ?? 0} 条事实）。`,
            "info",
          );
        })
        .catch((err) => {
          ctx.ui.notify(`后台多卷建档失败：${(err as Error).message}`, "warning");
        });
      return;
    }
  }

  const task = beginGuardedLlmTask(
    rt,
    ctx,
    isGiantCard ? "正在执行多卷并发 7 维深度建档…" : "正在执行 7 维深度建档…",
  );
  let res;
  try {
    res = isGiantCard
      ? await analyzeGiantCardMultiPass(task.guardedCtx, card, state.sidecarModel)
      : await analyzeCardWithModel(task.guardedCtx, card, state.sidecarModel);
  } catch (err) {
    ctx.ui.notify(`智能建档失败：${(err as Error).message}`, "error");
    return;
  } finally {
    task.cleanup();
  }
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或角色卡已切换，已放弃过期建档结果。", "warning");
    return;
  }
  if (!res) {
    ctx.ui.notify("未能解析模型返回的结构化画像，请稍后重试。", "warning");
    return;
  }

  const { profile, initialStats } = res;
  const enabledMods = Object.entries(profile.modules)
    .filter(([, on]) => on)
    .map(([k]) => k)
    .join(", ") || "仅基础叙事";
  const secretCount = (profile.initialFacts ?? []).filter((f) => f.witnessIds !== "public").length;
  const preview = [
    `1. 卡型与时空：${profile.archetype}（模块：${enabledMods}） · ${[profile.initialStage, profile.initialTime, profile.initialLocation].filter(Boolean).join(" · ") || "无显式初态"}`,
    profile.initialObjective ? `   开局目标：${profile.initialObjective}` : null,
    profile.initialPresentNpcs.length ? `   在场人物：${profile.initialPresentNpcs.join("、")}` : null,
    initialStats.length ? `2. 数值变量 (${initialStats.length})：${initialStats.slice(0, 6).map((s) => `${s.actorId ?? card.identity.name}.${s.key}=${s.initialValue}`).join("、")}` : null,
    profile.initialInventory.length ? `   初始物品 (${profile.initialInventory.length})：${profile.initialInventory.map((i) => `${i.actorId ?? "player"}:${i.item}×${i.count}`).join("、")}` : null,
    profile.suggestedCfsmAxes.length ? `3. 角色心态轴 (${profile.suggestedCfsmAxes.length})：${profile.suggestedCfsmAxes.map((a) => `${a.actorId ?? card.identity.name}.${a.axis}(${a.states.join("→")})`).join("；")}` : null,
    profile.initialBeliefs?.length ? `4. 初始人物信念：${profile.initialBeliefs.length} 条人物潜台词` : null,
    profile.initialFacts?.length ? `5. 初始事实与秘密：${profile.initialFacts.length} 条（含 ${secretCount} 条隐藏秘密/盲区）` : null,
    profile.initialForesights?.length ? `6. 初始伏笔与悬念：${profile.initialForesights.length} 条` : null,
    profile.initialStorylets?.length || profile.initialClocks?.length
      ? `7. 动态剧情卡与时钟：Storylets ${profile.initialStorylets?.length ?? 0} 张 · 时钟 ${profile.initialClocks?.length ?? 0} 个`
      : null,
    Object.keys(profile.entityAliases).length || profile.suggestedLoreGates.length
      ? `   实体别名 ${Object.keys(profile.entityAliases).length} 组 · 防剧透门禁 ${profile.suggestedLoreGates.length} 条`
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  const ok = await ctx.ui.confirm("应用并永久缓存 7 维深度建档结果？", preview);
  if (!ok) {
    ctx.ui.notify("已取消应用建档结果。", "info");
    return;
  }

  if (!task.isStillValid()) {
    ctx.ui.notify("会话或角色卡已切换，已取消写入建档结果。", "warning");
    return;
  }
  applyAnalyzedProfileToCard(card, profile, true, initialStats);
  if (state.worldDir) {
    try {
      saveUpdatedCard(state.worldDir, card);
    } catch (err) {
      ctx.ui.notify(`建档结果写入磁盘失败：${(err as Error).message}`, "error");
    }
  }

  hydrateWorldProfileAndVariables(rt, card, "llm_analyze");
  rt.reloadRuntime(ctx);
  rt.refreshHud(ctx);
  ctx.ui.notify(`✅ 已完成「${card.identity.name}」7 维深度建档并永久缓存，后续开局 <2ms 复用！`, "info");
}

/** Sleep-time Memory Consolidator & Contradiction Auditor (`/rp consolidate` & 🧠 记忆设定). */
export async function actionConsolidateMemory(rt: RpRuntimeHandle, ctx: PiExtensionContext): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启角色扮演模式。", "info");
    return;
  }
  const activeFacts = getActiveFacts(state);
  const openHooks = Array.from(state.foresights.values()).filter((h) => h.status === "open");
  if (activeFacts.length + openHooks.length < 2) {
    ctx.ui.notify("当前活跃事实与未回收伏笔少于 2 条，暂不需要整理。", "info");
    return;
  }
  if (!canCompleteWithRegistry(ctx)) {
    ctx.ui.notify("当前环境不支持模型调用，无法执行记忆整理。", "warning");
    return;
  }

  const task = beginGuardedLlmTask(rt, ctx, "正在审计长期事实、伏笔与记忆书一致性…");
  let plan;
  try {
    plan = await runMemoryConsolidator(task.guardedCtx, state, state.sidecarModel);
  } catch (err) {
    ctx.ui.notify(`记忆整理失败：${(err as Error).message}`, "warning");
    return;
  } finally {
    task.cleanup();
  }
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已放弃过期整理结果。", "warning");
    return;
  }

  if (plan.supersededFacts.length === 0 && plan.paidOffHooks.length === 0 && plan.contradictions.length === 0) {
    ctx.ui.notify("✅ 账本状态很干净，未发现过期事实、漏标伏笔或明显矛盾。", "info");
    return;
  }

  const lines: string[] = [];
  if (plan.supersededFacts.length > 0) {
    lines.push(`🧹 可标记失效的旧事实 (${plan.supersededFacts.length})：`);
    for (const f of plan.supersededFacts.slice(0, 6)) {
      const orig = state.facts.get(f.factId)?.statement ?? f.factId;
      lines.push(`  • ${orig.slice(0, 32)} → ${f.reason}`);
    }
  }
  if (plan.paidOffHooks.length > 0) {
    lines.push(`✅ 可勾销的已回收伏笔 (${plan.paidOffHooks.length})：`);
    for (const h of plan.paidOffHooks.slice(0, 6)) {
      const orig = state.foresights.get(h.hookId)?.summary ?? h.hookId;
      lines.push(`  • ${orig.slice(0, 32)} → ${h.reason}`);
    }
  }
  if (plan.contradictions.length > 0) {
    lines.push(`⚠ 发现疑似设定/事实矛盾 (${plan.contradictions.length}，供人工核对)：`);
    for (const c of plan.contradictions) {
      lines.push(`  • ${c.summary}`);
    }
  }

  if (plan.supersededFacts.length === 0 && plan.paidOffHooks.length === 0) {
    await ctx.ui.select("⚠ 记忆审计发现潜在矛盾", [...lines, "← 关闭"]);
    return;
  }

  const ok = await ctx.ui.confirm("确认应用本次记忆整理？（全部支持一键撤销）", lines.join("\n"));
  if (!ok) {
    ctx.ui.notify("已取消应用记忆整理。", "info");
    return;
  }
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已取消写入整理结果。", "warning");
    return;
  }
  const applied = applyConsolidationPlan(plan, rt.getState(), (tx) => rt.commitTx(tx));
  rt.refreshHud(ctx);
  ctx.ui.notify(
    `✅ 记忆整理完成：已失效旧事实 ${applied.invalidatedFacts} 条 · 勾销伏笔 ${applied.resolvedHooks} 条。`,
    "info",
  );
}


/** True SillyTavern-style Swipe / Guided Reroll (`/rp reroll` & `Alt+W`):
 *  - Guards against mid-stream calls (`ctx.isIdle() === false`)
 *  - Detects BOTH user turns AND custom continue/montage/reroll triggers so rerolling after `/rp continue`
 *    never rewinds across multiple turns!
 *  - Includes 1-click Guided Reroll presets. */
export async function actionReroll(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  if (ctx.isIdle?.() === false) {
    ctx.ui.notify("当前正在生成回复，请等待本轮输出结束后再重摇。", "warning");
    return;
  }

  const startLeafId = ctx.sessionManager.getLeafId();
  const branch = ctx.sessionManager.getBranch();
  let lastAssistantIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    const normMsg = normalizeBranchMessage(e);
    if (!normMsg) continue;
    const isStoryReply =
      (e.type === "message" && normMsg.role === "assistant") ||
      normMsg.customType === "rp:rewrite";
    if (!isStoryReply) continue;
    const fp = computeMessageFingerprint(normMsg);
    if (state.hiddenEntryIds.has(e.id) || state.hiddenFingerprints.has(fp)) continue;
    lastAssistantIdx = i;
    break;
  }
  if (lastAssistantIdx < 0) {
    ctx.ui.notify("当前分支还没有可重摇的回复。", "info");
    return;
  }

  // Locate the exact trigger message right before the last assistant reply (user OR custom continue/montage/reroll)
  let triggerIdx = -1;
  let triggerKind: "user" | "custom" = "user";
  for (let i = lastAssistantIdx - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (e.type === "message" && e.message?.role === "user") {
      triggerIdx = i;
      triggerKind = "user";
      break;
    }
    if (
      (e.type === "custom_message" || e.type === "message") &&
      (e.customType === "rp:event" || e.customType === "rp:era" || e.message?.customType === "rp:event" || e.message?.customType === "rp:era")
    ) {
      const details = ((e.message?.details ?? (e as { details?: unknown }).details ?? e.data) ?? {}) as { kind?: string };
      if (
        details.kind === "continue" ||
        details.kind === "montage" ||
        details.kind === "downtime" ||
        details.kind === "scene_shift" ||
        details.kind === "reroll"
      ) {
        triggerIdx = i;
        triggerKind = "custom";
        break;
      }
    }
  }

  let steerHint = argsText.trim();
  if (!steerHint) {
    const pick = await ctx.ui.select("🎲 重摇上一条回复 (Guided Swipe / Reroll)", [
      "🎲 直接重摇（换一种演绎，原分支保留在 /tree 中）",
      "🌙 定向重摇：更细腻的感官细节、微表情与潜台词",
      "⚡ 定向重摇：更紧凑的节奏与更高的戏剧张力",
      "🎭 定向重摇：更贴合原卡性格口吻，减少套话",
      "✂️ 定向重摇：篇幅更精炼（200-350 字）并留出互动钩子",
      "✏️ 输入自定义微调方向（仅生效 1 轮）",
      "✕ 取消",
    ]);
    if (!pick || pick.startsWith("✕")) return;
    if (pick.startsWith("🌙")) steerHint = "放慢镜头，强化环境感官细节、微表情与人物内心潜台词。";
    else if (pick.startsWith("⚡")) steerHint = "收紧节奏，提高戏剧张力并让潜在冲突或悬念显露出来。";
    else if (pick.startsWith("🎭")) steerHint = "严格贴合角色原始性格、说话习惯与当下给定情境，去除通用套话。";
    else if (pick.startsWith("✂️")) steerHint = "保持精炼紧凑（约 200-350 字），结尾自然抛出留给玩家的互动钩子。";
    else if (pick.startsWith("✏️")) {
      const entered = (await ctx.ui.input("输入本次重摇的微调提示（仅生效 1 轮）", "语气更克制，增加环境细节"))?.trim();
      if (!entered) return;
      steerHint = entered;
    }
  }

  if (ctx.isIdle?.() === false) {
    ctx.ui.notify("当前正在生成回复，已取消本次重摇。", "warning");
    return;
  }
  const latestLeafId = ctx.sessionManager.getLeafId();
  if (startLeafId && latestLeafId && latestLeafId !== startLeafId) {
    ctx.ui.notify("分支状态已变化，请重新执行重摇。", "warning");
    return;
  }

  const assistantEntry = branch[lastAssistantIdx]!;
  const triggerEntry = triggerIdx >= 0 ? branch[triggerIdx]! : undefined;
  const normalizedTrigger = triggerEntry ? normalizeBranchMessage(triggerEntry) : null;
  const triggerText = normalizedTrigger ? extractMsgPlain(normalizedTrigger) : "";
  const triggerCustomType = normalizedTrigger?.customType === "rp:era" ? "rp:era" : "rp:event";
  const rewindParentId = triggerEntry?.parentId ?? (triggerIdx > 0 ? branch[triggerIdx - 1]?.id : undefined);

  // Preferred path: true tree-branching Swipe via navigateTree so old swipe stays intact in Pi /tree!
  if (typeof ctx.navigateTree === "function" && triggerEntry && rewindParentId) {
    let nav: { cancelled?: boolean } | void;
    try {
      nav = await ctx.navigateTree(rewindParentId);
    } catch (err) {
      ctx.ui.notify(`重摇回溯失败：${err instanceof Error ? err.message : String(err)}`, "warning");
      return;
    }
    if (nav?.cancelled) return;
    rt.reloadRuntime(ctx);
    if (steerHint) {
      rt.commitTx({
        kind: "note_set",
        note: { id: `reroll_${Date.now().toString(36)}`, text: `[重摇微调] ${steerHint}`, remainingTurns: 1 },
      });
    }
    rt.refreshHud(ctx);
    if (triggerKind === "user" && triggerText && typeof rt.pi.sendUserMessage === "function") {
      rt.pi.sendUserMessage(triggerText);
    } else {
      rt.pi.sendMessage(
        {
          customType: triggerCustomType,
          content:
            triggerText ||
            "[Continue and regenerate the response with a fresh narrative angle while staying faithful to the current scene.]",
          display: triggerCustomType === "rp:era",
          details: { kind: triggerCustomType === "rp:era" ? "montage" : "reroll" },
        },
        { triggerTurn: true },
      );
    }
    ctx.ui.notify("🎲 已分叉重摇上一条回复（旧版本仍可在 /tree 中随时切回）。", "info");
    return;
  }

  // Fallback path: non-destructively hide the rejected story floor & trigger a fresh generation
  const normalizedAssistant = normalizeBranchMessage(assistantEntry);
  if (!normalizedAssistant) return;
  const fp = computeMessageFingerprint(normalizedAssistant);
  rt.commitTx({ kind: "hide_toggle", entryIds: [assistantEntry.id], fingerprints: [fp], hidden: true, reason: "reroll" });
  if (steerHint) {
    rt.commitTx({
      kind: "note_set",
      note: { id: `reroll_${Date.now().toString(36)}`, text: `[重摇微调] ${steerHint}`, remainingTurns: 1 },
    });
  }
  rt.refreshHud(ctx);
  rt.pi.sendMessage(
    {
      customType: "rp:event",
      content:
        "[Regenerate the previous assistant response with a fresh, distinct narrative angle while staying faithful to the current scene and established facts.]",
      display: false,
      details: { kind: "reroll" },
    },
    { triggerTurn: true },
  );
  ctx.ui.notify("🎲 已隐藏旧回复并重新生成（非破坏性，随时可在 /rp unhide 恢复）。", "info");
}

/** 1-keypress pacing cycle (`Alt+P`): relaxed → balanced → dramatic. */
export async function actionCyclePacing(rt: RpRuntimeHandle, ctx: PiExtensionContext): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  const order: PacingMode[] = ["relaxed", "balanced", "dramatic"];
  const next = order[(order.indexOf(state.pacingMode) + 1) % order.length]!;
  const zh: Record<PacingMode, string> = {
    relaxed: "舒缓细腻（侧重氛围与日常互动）",
    balanced: "均衡自然（默认）",
    dramatic: "紧张强冲突（积极推进时钟与悬念）",
  };
  rt.commitTx({ kind: "config_patch", pacingMode: next });
  rt.refreshHud(ctx);
  ctx.ui.notify(`🎚 叙事节奏已切换：${zh[next]}`, "info");
}

/** 0-Token Instant Story Recap (`/rp recap`): synthesizes current state, facts, beliefs, clocks & foresights into an editorial card. */
export async function actionRecap(rt: RpRuntimeHandle, ctx: PiExtensionContext): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  const lines: string[] = [];
  const header = [card.identity.name, state.era, state.worldTimeLabel, `第 ${state.turn} 轮`].filter(Boolean).join(" · ");
  lines.push(`当前进度：${header}`);
  if (state.location || state.presentNpcs.length > 0) {
    lines.push(
      `当前场景：${state.location || "(未设定)"}${state.presentNpcs.length ? `  │  在场：${state.presentNpcs.join("、")}` : ""}`,
    );
  }

  const cfsmPairs: string[] = [];
  for (const [actor, axes] of Object.entries(state.cfsmStates)) {
    for (const [axis, rec] of Object.entries(axes)) {
      cfsmPairs.push(`${actor}.${axis}=${rec.state}`);
    }
  }
  if (cfsmPairs.length > 0) {
    lines.push(`角色心态：${cfsmPairs.slice(0, 4).join(" · ")}`);
  }

  const activeClocks = Object.values(state.clocks).filter((c) => !c.completed);
  if (activeClocks.length > 0) {
    lines.push(`进行时钟：${activeClocks.map((c) => `${c.label} (${c.value}/${c.max})`).join(" · ")}`);
  }

  const recapCard = rt.getCard();
  const recapRegistry = recapCard
    ? buildEntityRegistry({ card: recapCard, extraCastCards: rt.getExtraCastCards(), state })
    : undefined;
  const facts = recapCard
    ? buildEpistemicProjection({ state, card: recapCard, mode: "pc", registry: recapRegistry }).pcKnownFacts.slice(0, 5)
    : getActiveFacts(state).filter((f) => f.witnessIds === "public").slice(0, 5);
  if (facts.length > 0) {
    lines.push("", "【已知近期事实】");
    for (const f of facts) {
      lines.push(`· [T${f.validFromTurn}] ${f.statement}`);
    }
  }

  rt.pi.sendMessage(
    {
      customType: "rp:event",
      content: lines.join("\n"),
      display: true,
      details: {
        kind: "recap",
        title: "📜 前情提要",
        subtitle: `T${state.turn} · 玩家视角摘要`,
        readerOnly: true,
      },
    },
    { triggerTurn: false },
  );

  const savePick = await ctx.ui.select("📜 前情提要已生成", [
    "📚 存为一条记忆书章节（长程自动召回）",
    "✕ 仅查看，不存档",
  ]);
  if (savePick?.startsWith("📚")) {
    const titleInput = (await ctx.ui.input("记忆书章节标题", `前情提要 · T${state.turn}`))?.trim();
    if (titleInput) {
      const id = `mb_recap_${Date.now().toString(36)}`;
      rt.commitTx({
        kind: "memory_book_upsert",
        entry: {
          id,
          title: titleInput,
          summary: lines.join(" | ").slice(0, 480),
          entities: [...state.presentNpcs.slice(0, 6)],
          keywords: [state.location, state.era, ...state.presentNpcs].filter(Boolean).slice(0, 8),
          turnRange: [Math.max(0, state.turn - 10), state.turn],
          enabled: true,
          createdTurn: state.turn,
        },
      });
      rt.refreshHud(ctx);
      ctx.ui.notify(`📚 已将前情提要存入记忆书：「${titleInput}」。`, "info");
    }
  }
}

/** Helper: extract recent visible dialogue transcript lines from the current branch. */
function collectRecentDialogueLines(ctx: PiExtensionContext, state: SessionRpState, limit = 8): string[] {
  const branch = ctx.sessionManager.getBranch();
  const out: string[] = [];
  for (const e of branch) {
    const m = normalizeBranchMessage(e);
    if (!m) continue;
    const isNarrative =
      m.role === "user" ||
      m.role === "assistant" ||
      m.customType === "rp:greeting" ||
      m.customType === "rp:rewrite";
    if (!isNarrative) continue;
    const fp = computeMessageFingerprint(m);
    if (state.hiddenEntryIds.has(e.id) || state.hiddenFingerprints.has(fp)) continue;
    const txt = extractMsgPlain(m).trim();
    if (!txt) continue;
    const speaker = m.role === "user" ? state.currentPersona.name : "叙事";
    out.push(`[${speaker}] ${txt.slice(0, 2000)}`);
  }
  return out.slice(-limit);
}

/**
 * Guided Impersonate (`/rp imp` & `Alt+I`):
 * Drafts an in-character player reply from the user's persona perspective and prefills Pi's editor
 * via official `ctx.ui.setEditorText()` — zero chat pollution until the user edits and presses Enter!
 */
export async function actionImpersonate(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  if (!canCompleteWithRegistry(ctx)) {
    ctx.ui.notify("当前环境不支持模型调用，无法代写主角回复。", "warning");
    return;
  }

  let hint = argsText.trim();
  if (!hint) {
    const entered = await ctx.ui.input(
      "✍️ 帮我代写主角回复（可输入简短意图，留空则按当前情境自然接话）",
      "",
    );
    if (entered === undefined) return;
    hint = entered.trim();
  }

  const recent = collectRecentDialogueLines(ctx, state, 6);
  const registry = buildEntityRegistry({ card, extraCastCards: rt.getExtraCastCards(), state });
  const pcView = buildEpistemicProjection({
    state,
    card,
    mode: "pc",
    registry,
    recentText: recent.join("\n"),
  });
  const presetImpRaw = rt.getPreset()?.utilityPrompts.impersonation?.trim();
  const presetImp = presetImpRaw
    ? evaluateMacros(presetImpRaw, {
        charName: card.identity.nickname || card.identity.name,
        userName: state.currentPersona.name,
        personaDescription: state.currentPersona.description,
      }).trim()
    : "";
  const povRule =
    state.narrativePov === "third"
      ? `Write in third person for "${state.currentPersona.name}".`
      : `Write strictly from "${state.currentPersona.name}"'s perspective.`;
  const lenRule =
    state.responseLength === "concise"
      ? "Keep it concise (1-2 crisp sentences)."
      : state.responseLength === "novel"
        ? "Write a rich, grounded reply (3-6 sentences with concrete sensory action and subtext)."
        : "Write 2-4 natural sentences.";
  const systemPrompt =
    `You are drafting the player's next in-character reply for an interactive roleplay. ` +
    `${povRule} ${lenRule} ` +
    (state.currentPersona.voiceStyle ? `Player voice style: ${state.currentPersona.voiceStyle}. ` : "") +
    (state.currentPersona.disguise?.active
      ? `The player is currently maintaining disguise "${state.currentPersona.disguise.coverName}" (${state.currentPersona.disguise.coverIdentity}); stay in-cover unless intent says otherwise. `
      : "") +
    `Respect the player's actual physical state, inventory, skills, and PC-known facts only (zero unwitnessed spoilers). ` +
    `STRICT ANTI-GODMODING: NEVER write dialogue, thoughts, or reactions for any NPC — output ONLY the player character's own words, actions, and immediate perception. ` +
    (presetImp ? `Preset guidance: ${presetImp} ` : "") +
    `Match the story's language and tone. Output ONLY the player's reply text (no meta commentary, no outer quotes).`;

  const userPrompt =
    `Primary character: ${card.identity.name}\n` +
    `${formatEpistemicProjection(pcView)}\n\n` +
    (recent.length ? `Recent dialogue:\n${recent.join("\n")}\n\n` : "") +
    (hint ? `Player intent hint: ${hint}\n` : "") +
    `Draft the player's next reply now:`;

  const task = beginGuardedLlmTask(rt, ctx, "正在以你的视角起草回复…");
  let draft = "";
  try {
    const impMaxTokens = state.responseLength === "novel" ? 600 : 420;
    draft = (await completeWithRegistry(ctx, ctx.model, { systemPrompt, userPrompt, maxTokens: impMaxTokens, signal: task.signal })).trim();
  } catch (err) {
    ctx.ui.notify(`代写失败：${(err as Error).message}`, "error");
    return;
  } finally {
    task.cleanup();
  }
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已放弃填入代写草稿。", "warning");
    return;
  }

  if (!draft) {
    ctx.ui.notify("未生成有效草稿，请重试。", "warning");
    return;
  }

  ctx.ui.setEditorText(draft);
  ctx.ui.notify("✍️ 已将代写草稿填入输入框，可直接修改后按回车发送。", "info");
}

/**
 * Zero-Pollution Side Prompt (`/rp ask` & `Alt+Q`):
 * Asks the LLM an out-of-character question (character psychology, clue check, plot brainstorm)
 * using current world state & recent chat WITHOUT adding anything to conversation history or advancing turns.
 */
export async function actionSidePrompt(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  if (!canCompleteWithRegistry(ctx)) {
    ctx.ui.notify("当前环境不支持模型调用，无法发起场外提问。", "warning");
    return;
  }

  let question = argsText.trim();
  let mode: "pc" | "director" = "pc";
  const directorPrefixRe = /^(?:导演|剧透|上帝视角|director|spoiler)\s*[:：]\s*/i;
  if (directorPrefixRe.test(question)) {
    mode = "director";
    question = question.replace(directorPrefixRe, "").trim();
  }

  if (!question) {
    const quick = await ctx.ui.select("💭 零污染场外提问（默认无剧透 PCView；带「导演:」看全知视角）", [
      "✏️ 输入自定义问题（无剧透视角 · 默认）",
      "🎬 输入导演全知问题（含隐藏伏笔/NPC暗线/盲区）",
      "🧩 梳理主角目前已知线索与承诺（无剧透）",
      "🔍 [导演视角] 透视角色此刻的真实心理与潜台词",
      "💡 [导演视角] 给接下来的剧情构思 3 个不同走向",
      "✕ 取消",
    ]);
    if (!quick || quick.startsWith("✕")) return;
    if (quick.startsWith("✏️")) {
      const entered = (await ctx.ui.input("输入你想问 AI 的场外问题（无剧透）", ""))?.trim();
      if (!entered) return;
      if (directorPrefixRe.test(entered)) {
        mode = "director";
        question = entered.replace(directorPrefixRe, "").trim();
      } else {
        question = entered;
      }
    } else if (quick.startsWith("🎬")) {
      mode = "director";
      const entered = (await ctx.ui.input("输入导演/上帝视角问题（可查看隐藏秘密与暗线）", ""))?.trim();
      if (!entered) return;
      question = entered;
    } else {
      if (quick.includes("[导演视角]")) mode = "director";
      question = quick.replace(/^[^\s]+\s+(?:\[导演视角\]\s*)?/, "");
    }
  }

  const recent = collectRecentDialogueLines(ctx, state, 10);
  const registry = buildEntityRegistry({ card, extraCastCards: rt.getExtraCastCards(), state });
  const projection = buildEpistemicProjection({
    state,
    card,
    mode,
    registry,
    recentText: recent.join("\n"),
  });
  const memBookList = Array.from(state.memoryBooks.values())
    .filter((b) => b.enabled && (mode === "director" || !/(?:幕后|秘密|导演|director|secret)/i.test(b.title)))
    .slice(-5)
    .map((b) => `- [${b.title} T${b.turnRange[0]}-${b.turnRange[1]}] ${b.summary.slice(0, 180)}`);

  const uiMap =
    `Extension UI map (if the user asks how to manage or edit anything): ` +
    `世界面板(/rp panel) has 5 sections + 14快捷胶囊(顶栏快捷操作，含行动建议/掷骰推演/记忆设定/世界面板/换卡书签): ` +
    `1.任务与剧情(当前目标/地点/时间/路线/时钟/剧情卡Storylets/因果回响/势力声望与热度/遭遇战/幕间推演/镜头聚焦/幕后插叙), ` +
    `2.人物与背包(玩家马甲中心含伪装与技能/在场与共演人物档案:心态CFSM/数值/物理外貌站位/口癖底线/背包/日程/契约承诺/关系网), ` +
    `3.记忆与设定(世界书/卡体知识库/记忆书章节/双时态事实与盲区/信念/伏笔/上下文置顶与静音/前情提要/隐藏恢复楼层/导出小说至rp-exports), ` +
    `4.导演与文风(节奏/篇幅与视角/CYOA选项开关/反套话禁词表/防抢戏守卫/内心独白/局部改写/导演指令/快捷回复), ` +
    `5.会话、存档与系统(AI深度建档/便携世界存档导入导出/世界书Token预算/酒馆预设/Sidecar与语义向量Embedding/X-Ray透视/撤销变更).`;

  const systemPrompt =
    mode === "director"
      ? `You are an omniscient out-of-character (OOC) Director & engine copilot for the user playing "${card.identity.name}" inside tavern-next (Pi RP extension). ` +
        `You have the COMPLETE DirectorView live world state (including hidden facts, blind spots, agendas, pair bonds, factions, CFSM ladders, voice anchors, foresights, consequences, working context pins/mutes). ` +
        `Answer directly, accurately, and concisely in the user's language. Do NOT write roleplay prose. ${uiMap}`
      : `You are a ZERO-SPOILER out-of-character (OOC) story & engine copilot for the user playing "${card.identity.name}" inside tavern-next (Pi RP extension). ` +
        `You are operating in strict PCView mode: answer ONLY using facts, items, commitments, and observations known to the player character below. NEVER spoil hidden GM secrets, off-screen NPC agendas, or unwitnessed plot twists (if the user wants spoilers, tell them they can prefix their question with "导演:"). ` +
        `Answer directly, accurately, and concisely in the user's language. Do NOT write roleplay prose. ${uiMap}`;

  const userPrompt = [
    mode === "director"
      ? `Character core: ${card.identity.name} — ${card.frozen.description.slice(0, 1000)}${card.frozen.personality ? `\nPersonality: ${card.frozen.personality.slice(0, 400)}` : ""}`
      : `Current story card: ${card.identity.name}`,
    formatEpistemicProjection(projection),
    memBookList.length ? `Archived Memory Books:\n${memBookList.join("\n")}` : null,
    recent.length ? `Recent dialogue:\n${recent.join("\n")}` : null,
    `User's OOC question (${mode === "director" ? "DirectorView" : "Zero-Spoiler PCView"}): ${question}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const task = beginGuardedLlmTask(rt, ctx, "场外分析思考中（不写入历史）…");
  let answer = "";
  try {
    answer = (await completeWithRegistry(ctx, ctx.model, { systemPrompt, userPrompt, maxTokens: 700, signal: task.signal })).trim();
  } catch (err) {
    ctx.ui.notify(`场外提问失败：${(err as Error).message}`, "error");
    return;
  } finally {
    task.cleanup();
  }
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已放弃显示场外回答。", "warning");
    return;
  }

  if (!answer) {
    ctx.ui.notify("模型未返回内容。", "warning");
    return;
  }

  if (typeof ctx.ui.editor === "function") {
    await ctx.ui.editor(`💭 场外回答（关闭即清除，不占上下文）· ${question.slice(0, 28)}`, answer);
  } else {
    const lines = answer.split(/\r?\n/).filter((l) => l.trim()).slice(0, 24);
    await ctx.ui.select(`💭 场外回答：${question.slice(0, 32)}`, [...lines, "✕ 关闭"]);
  }

  // Optional 1-tap promotion loop (strictly cancel-safe; default keeps zero pollution)
  const promo = await ctx.ui.select("💭 要把刚才的场外灵感写入本局吗？（默认零污染）", [
    "✕ 仅查看，不写入（保持零污染）",
    "🎬 转为导演指令（下 3 轮引导剧情）",
    "📌 临时置顶进工作上下文（下 3 轮牢记）",
    "🔒 记为一条世界事实 / 秘密",
  ]);
  if (!promo || promo.startsWith("✕")) return;
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已放弃写入场外灵感。", "warning");
    return;
  }
  const defaultSnippet = answer.replace(/\s+/g, " ").trim().slice(0, 160);
  if (promo.startsWith("🎬")) {
    const noteText = (await ctx.ui.input("确认导演指令内容（将生效 3 轮）", defaultSnippet))?.trim();
    if (noteText && task.isStillValid()) {
      rt.commitTx({
        kind: "note_set",
        note: {
          id: `note_ooc_${Date.now().toString(36)}`,
          text: noteText,
          remainingTurns: 3,
        },
      });
      rt.refreshHud(ctx);
      ctx.ui.notify("🎬 已转为导演指令（生效 3 轮）。", "info");
    }
  } else if (promo.startsWith("📌")) {
    const pinText = (await ctx.ui.input("确认置顶进工作上下文的内容（生效 3 轮）", defaultSnippet))?.trim();
    if (pinText && task.isStillValid()) {
      rt.commitTx({
        kind: "working_context_pin",
        pin: {
          id: `pin_ooc_${Date.now().toString(36)}`,
          title: `场外设定 · ${question.slice(0, 14)}`,
          text: pinText,
          source: "custom",
          remainingTurns: 3,
        },
      });
      rt.refreshHud(ctx);
      ctx.ui.notify("📌 已置顶进工作上下文（生效 3 轮）。", "info");
    }
  } else if (promo.startsWith("🔒")) {
    const factText = (await ctx.ui.input("确认要记录的事实或秘密", defaultSnippet))?.trim();
    if (factText) {
      const visPick = await ctx.ui.select("谁知道这条事实 / 秘密？", [
        "🌍 公开事实（所有角色均可知情）",
        "🔒 仅玩家知情（其他 NPC 处于认知盲区）",
        "✏️ 指定知情角色名单（逗号分隔）",
      ]);
      if (!visPick) return;
      let witnessIds: string[] | "public" = "public";
      if (visPick.startsWith("🔒")) {
        witnessIds = ["player"];
      } else if (visPick.startsWith("✏️")) {
        const wRaw = await ctx.ui.input(
          "输入知情角色名单（逗号分隔，填 player 表示玩家知情）",
          rt.getState().presentNpcs.join(", ") || "player",
        );
        if (wRaw === undefined) return;
        const parsedW = wRaw.split(/[,，、]+/).map((x) => x.trim()).filter(Boolean);
        witnessIds = parsedW.length > 0 ? parsedW : ["player"];
      }
      if (!task.isStillValid()) {
        ctx.ui.notify("会话或分支已变更，已放弃写入事实。", "warning");
        return;
      }
      rt.commitTx({
        kind: "fact_add",
        fact: {
          id: `fact_ooc_${Date.now().toString(36)}`,
          statement: factText,
          entities: [...rt.getState().presentNpcs.slice(0, 5)],
          validFromTurn: rt.getState().turn,
          validUntilTurn: null,
          ingestedAtTurn: rt.getState().turn,
          witnessIds,
        },
      });
      rt.refreshHud(ctx);
      ctx.ui.notify(
        witnessIds === "public"
          ? "🌍 已写入长期公开事实账本。"
          : `🔒 已写入秘密事实（仅 ${witnessIds.join("、")} 知情）。`,
        "info",
      );
    }
  }
}

/**
 * Memory-Books Archive & Hide Old Floors (`/rp summarize`):
 * Summarizes the earliest visible N dialogue floors into a structured, keyword/entity-recalled
 * Memory Book chapter (`memory_book_upsert`) and hides them non-destructively!
 */
export async function actionSummarizeOldFloors(
  rt: RpRuntimeHandle,
  ctx: PiExtensionContext,
  argsText: string,
): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  if (!canCompleteWithRegistry(ctx)) {
    ctx.ui.notify("当前环境不支持模型调用，无法自动总结旧楼层。", "warning");
    return;
  }

  const branch = ctx.sessionManager.getBranch();
  const visibleMsgs = branch.filter((e) => {
    const m = normalizeBranchMessage(e);
    if (!m) return false;
    const isStoryFloor =
      m.role === "user" ||
      m.role === "assistant" ||
      m.customType === "rp:rewrite" ||
      m.customType === "rp:greeting";
    if (!isStoryFloor) return false;
    const fp = computeMessageFingerprint(m);
    return !state.hiddenEntryIds.has(e.id) && !state.hiddenFingerprints.has(fp);
  });

  if (visibleMsgs.length < 4) {
    ctx.ui.notify("当前可见对话楼层少于 4 条，暂不需要归档总结。", "info");
    return;
  }

  let count = Number(argsText.trim());
  if (!Number.isFinite(count) || count <= 0) {
    const opt10 = Math.min(10, visibleMsgs.length - 2);
    const opt20 = Math.min(20, visibleMsgs.length - 2);
    const optKeep6 = Math.max(0, visibleMsgs.length - 6);
    const choices: Array<{ label: string; count: number }> = [
      { label: `总结最早的 ${opt10} 条并归档为记忆书章节（推荐）`, count: opt10 },
    ];
    if (opt20 > opt10) {
      choices.push({ label: `总结最早的 ${opt20} 条并归档为记忆书章节`, count: opt20 });
    }
    if (optKeep6 > 0 && optKeep6 !== opt10 && optKeep6 !== opt20) {
      choices.push({ label: `仅保留最近 6 条原文，其余 ${optKeep6} 条全部归档隐藏`, count: optKeep6 });
    }
    const labels = [...choices.map((c) => c.label), "✕ 取消"];
    const pick = await ctx.ui.select(
      `📦 归档较早的对话楼层 → 记忆书章节（当前可见 ${visibleMsgs.length} 条）`,
      labels,
    );
    if (!pick || pick.startsWith("✕")) return;
    const chosenIdx = labels.indexOf(pick);
    count = chosenIdx >= 0 && choices[chosenIdx] ? choices[chosenIdx]!.count : 0;
  }

  count = Math.min(Math.max(0, Math.floor(count)), visibleMsgs.length - 2);
  if (count <= 0) {
    ctx.ui.notify("没有可归档的旧楼层。", "info");
    return;
  }

  const targets = visibleMsgs.slice(0, count);
  const transcript = targets
    .map((e) => {
      const m = normalizeBranchMessage(e)!;
      const role = m.role === "user" ? state.currentPersona.name : card.identity.name;
      return `[${role}] ${extractMsgPlain(m).slice(0, 500)}`;
    })
    .join("\n");

  const model = resolveSidecarModel(ctx, state.sidecarModel);
  const task = beginGuardedLlmTask(rt, ctx, `正在将最早 ${count} 条对话凝练为记忆书章节…`);
  let raw = "";
  try {
    raw = await completeWithRegistry(ctx, model, {
      systemPrompt:
        'Summarize the roleplay excerpt into a structured Memory Book chapter. Return ONLY strict JSON: {"title": string, "summary": string, "keywords": string[], "entities": string[]}. Keep summary dense, factual, and under 220 Chinese chars or 110 English words, preserving promises, clues, relationship changes, and emotional turning points.',
      userPrompt: transcript,
      maxTokens: 480,
      signal: task.signal,
    });
  } catch (err) {
    ctx.ui.notify(`总结失败：${(err as Error).message}`, "error");
    return;
  } finally {
    task.cleanup();
  }
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已放弃归档旧楼层。", "warning");
    return;
  }

  const parsed = extractJsonObject<{
    title?: string;
    summary?: string;
    keywords?: string[];
    entities?: string[];
  }>(raw);

  const chapterNum = state.memoryBooks.size + 1;
  const title = parsed?.title?.trim() || `第 ${chapterNum} 章 · ${state.location || state.era || "往事归档"}`;
  const summary = (parsed?.summary ?? stripThinkingBlocks(raw)).trim();
  const entities = Array.isArray(parsed?.entities)
    ? parsed.entities.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : [card.identity.name, ...(state.location ? [state.location] : [])];
  const keywords = Array.isArray(parsed?.keywords)
    ? parsed.keywords.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : entities;

  if (!summary) {
    ctx.ui.notify("未能生成有效摘要。", "warning");
    return;
  }

  const ok = await ctx.ui.confirm(
    `写入记忆书「${title}」并隐藏这 ${count} 条旧楼层？`,
    `触发词：${keywords.join("、") || "自动实体"}\n\n${summary}\n\n（旧楼层仅对模型隐藏，随时可恢复）`,
  );
  if (!ok) return;
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已放弃写入记忆书。", "warning");
    return;
  }

  const startTurn = Math.max(1, state.turn - Math.ceil(visibleMsgs.length / 2));
  const endTurn = Math.max(startTurn, startTurn + Math.max(1, Math.floor(count / 2)));
  const book: MemoryBookEntry = {
    id: `book_${Date.now().toString(36)}`,
    title,
    summary,
    entities: Array.from(new Set(entities)),
    keywords: Array.from(new Set(keywords)),
    turnRange: [startTurn, endTurn],
    enabled: true,
    pinned: false,
    createdTurn: state.turn,
  };

  rt.commitTx({ kind: "memory_book_upsert", entry: book });
  rt.commitTx({
    kind: "hide_toggle",
    entryIds: targets.map((e) => e.id),
    fingerprints: targets.map((e) => computeMessageFingerprint(normalizeBranchMessage(e)!)),
    hidden: true,
  });
  rt.refreshHud(ctx);
  ctx.ui.notify(`✅ 已归档为记忆书章节「${title}」并隐藏 ${count} 条旧楼层（将随关键词/实体自动召回）。`, "info");
}

/**
 * Dynamic World Info Entry Generator (`/rp loregen`):
 * Extracts a new structured Lorebook entry for an emergent NPC, location, or organization
 * from the recent dialogue and saves it cleanly via `saveUpdatedCard`.
 */
export async function actionGenerateLoreEntry(
  rt: RpRuntimeHandle,
  ctx: PiExtensionContext,
  argsText: string,
): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  if (!canCompleteWithRegistry(ctx)) {
    ctx.ui.notify("当前环境不支持模型调用，无法生成世界书条目。", "warning");
    return;
  }

  let subject = argsText.trim();
  if (!subject) {
    const entered = (await ctx.ui.input("📚 输入要收录进世界书的新人物 / 地点 / 组织名称", ""))?.trim();
    if (!entered) return;
    subject = entered;
  }

  const subjLower = subject.toLowerCase();
  const existingEntry = card.loreBook.entries.find(
    (e) =>
      e.title.trim().toLowerCase() === subjLower ||
      e.keys.some((k) => k.trim().toLowerCase() === subjLower),
  );
  let replaceExisting = false;
  if (existingEntry) {
    const dupChoice = await ctx.ui.select(
      `⚠️ 世界书中已存在「${existingEntry.title}」`,
      [
        "🔄 结合最新剧情更新该现有条目",
        "➕ 仍作为独立新条目收录",
        "✕ 取消",
      ],
    );
    if (!dupChoice || dupChoice.startsWith("✕")) return;
    replaceExisting = dupChoice.startsWith("🔄");
  }

  const recent = collectRecentDialogueLines(ctx, state, 10);
  const relevantFacts = getActiveFacts(state)
    .filter((f) => f.statement.toLowerCase().includes(subjLower) || f.entities.some((e) => e.toLowerCase().includes(subjLower)))
    .slice(0, 6);
  const newestFacts = relevantFacts.length > 0 ? relevantFacts : getActiveFacts(state).slice(0, 6);
  const factsBlock = newestFacts.map((f) => `- [T${f.validFromTurn}] ${f.statement}`).join("\n");
  const model = resolveSidecarModel(ctx, state.sidecarModel);
  const task = beginGuardedLlmTask(rt, ctx, `正在为「${subject}」生成世界书条目…`);
  let raw = "";
  try {
    raw = await completeWithRegistry(ctx, model, {
      systemPrompt:
        'Extract or update a concise World Info (Lorebook) entry for the requested subject based on the recent roleplay dialogue and established facts. Return ONLY strict JSON: {"title": string, "keys": string[], "content": string}. Keep content factual and under 260 chars.',
      userPrompt:
        `Subject: ${subject}\n` +
        (existingEntry ? `Existing lore entry (${existingEntry.title}): ${existingEntry.content.slice(0, 320)}\n` : "") +
        (factsBlock ? `Relevant established facts (newest first):\n${factsBlock}\n` : "") +
        `Recent dialogue:\n${recent.join("\n")}`,
      maxTokens: 480,
      signal: task.signal,
    });
  } catch (err) {
    ctx.ui.notify(`生成失败：${(err as Error).message}`, "error");
    return;
  } finally {
    task.cleanup();
  }
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已放弃收录世界书条目。", "warning");
    return;
  }

  const parsed = extractJsonObject<{ title?: string; keys?: string[]; content?: string }>(raw);
  if (!parsed) {
    ctx.ui.notify("未能解析生成的世界书 JSON，请重试。", "warning");
    return;
  }

  const title = (parsed.title || subject).trim();
  const keys = Array.isArray(parsed.keys)
    ? parsed.keys.filter((k): k is string => typeof k === "string" && k.trim().length > 0).map((k) => k.trim())
    : [subject];
  if (!keys.includes(subject)) keys.unshift(subject);
  const content = (parsed.content || "").trim();
  if (!content) {
    ctx.ui.notify("生成的条目正文为空。", "warning");
    return;
  }

  const ok = await ctx.ui.confirm(
    `收录世界书条目「${title}」？`,
    `触发词：${keys.join("、")}\n\n${content}`,
  );
  if (!ok) return;
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已放弃收录世界书条目。", "warning");
    return;
  }

  const compiledBook = compileLoreBook({
    entries: [
      {
        id: `lore_gen_${Date.now().toString(36)}`,
        comment: title,
        keys,
        content,
        enabled: true,
        constant: false,
        insertion_order: 100,
      },
    ],
  });
  const newEntry: CompiledLoreEntry | undefined = compiledBook.entries[0];
  if (!newEntry) return;

  if (replaceExisting && existingEntry) {
    existingEntry.title = newEntry.title;
    existingEntry.keys = Array.from(new Set([...existingEntry.keys, ...newEntry.keys]));
    existingEntry.content = newEntry.content;
    existingEntry.entities = extractEntryEntities(existingEntry.title, existingEntry.keys);
  } else {
    card.loreBook.entries.push(newEntry);
  }
  if (state.worldDir) {
    try {
      saveUpdatedCard(state.worldDir, card);
    } catch (err) {
      ctx.ui.notify(`保存世界书失败（本次会话仍生效）：${(err as Error).message}`, "warning");
    }
  } else {
    ctx.ui.notify("当前角色卡缺少持久化目录，新条目仅在本次会话内存中生效。", "warning");
  }
  rt.reloadRuntime(ctx);
  rt.refreshHud(ctx);
  ctx.ui.notify(`✅ 已将「${title}」收录进当前角色卡世界书（触发词：${keys.join("、")}）。`, "info");
}

// ---------------------------------------------------------------------------
// v3 New Actions: Quick Replies, Context X-Ray, Reversible Undo, Sidecar Model Picker, Asset Library CRUD
// ---------------------------------------------------------------------------

/** 1-tap Quick Replies & Action Macros (`/rp qr` & `Alt+E`), persisted in global `ui-prefs.json`. */
export async function actionQuickReplies(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  let items = loadQuickReplies();
  const arg = argsText.trim();
  if (arg) {
    const byIdx = /^\d+$/.test(arg) ? items[Number(arg) - 1] : undefined;
    const matched = byIdx ?? items.find((i) => i.id === arg || i.label.includes(arg));
    if (matched) {
      executeQuickReply(rt, ctx, matched);
      return;
    }
  }

  while (true) {
    items = loadQuickReplies();
    const modeTag = (m: QuickReplyItem["mode"]) => (m === "send" ? "发送" : m === "editor" ? "预填" : "导演");
    const opts = [
      ...items.map((it, idx) => `${idx + 1}. [${modeTag(it.mode)}] ${it.label} — ${previewText(it.text, 34)}`),
      "+ 新建快捷回复 / 动作宏",
      "🗑 删除一条快捷回复",
      "↺ 恢复默认快捷回复",
      "✕ 关闭",
    ];
    const pick = await ctx.ui.select("⚡ 快捷回复与常用动作宏", opts);
    if (!pick || pick.startsWith("✕")) return;

    if (pick.startsWith("+")) {
      const label = (await ctx.ui.input("按钮名称（如：🔍 搜查房间）", ""))?.trim();
      if (!label) continue;
      const text = (await ctx.ui.input("触发内容文本", ""))?.trim();
      if (!text) continue;
      const mPick = await ctx.ui.select("触发方式", [
        "send — 立即作为玩家消息发送",
        "editor — 填入输入框等待修改后发送",
        "steer — 注入 1 轮临时导演指令",
      ]);
      if (!mPick) continue;
      const mode = mPick.split(" ")[0] as QuickReplyItem["mode"];
      items.push({ id: `qr_${Date.now().toString(36)}`, label, text, mode });
      saveQuickReplies(items);
      ctx.ui.notify(`已添加快捷回复：${label}`, "info");
      continue;
    }

    if (pick.startsWith("🗑")) {
      const delOpts = [...items.map((it, i) => `${i + 1}. ${it.label}`), "← 返回"];
      const delPick = await ctx.ui.select("选择要删除的快捷回复", delOpts);
      if (!delPick || delPick.startsWith("←")) continue;
      const delIdx = delOpts.indexOf(delPick);
      if (delIdx >= 0 && items[delIdx]) {
        const removed = items.splice(delIdx, 1)[0]!;
        saveQuickReplies(items);
        ctx.ui.notify(`已删除快捷回复：${removed.label}`, "info");
      }
      continue;
    }

    if (pick.startsWith("↺")) {
      saveQuickReplies(DEFAULT_QUICK_REPLIES.map((d) => ({ ...d })));
      ctx.ui.notify("已恢复默认快捷回复列表。", "info");
      continue;
    }

    const idx = opts.indexOf(pick);
    const chosen = items[idx];
    if (chosen) {
      executeQuickReply(rt, ctx, chosen);
      return;
    }
  }
}

function executeQuickReply(rt: RpRuntimeHandle, ctx: PiExtensionContext, item: QuickReplyItem): void {
  const state = rt.getState();
  const card = rt.getCard();
  const renderedText = evaluateMacros(item.text, {
    charName: card ? card.identity.nickname || card.identity.name : "",
    userName: state.currentPersona.name,
    personaDescription: state.currentPersona.description,
    worldTime: state.worldTimeLabel,
    worldDate: `Day ${state.day}`,
  });
  if (item.mode === "editor") {
    ctx.ui.setEditorText(renderedText);
    ctx.ui.notify(`已预填至输入框：${item.label}`, "info");
    return;
  }
  if (item.mode === "steer") {
    rt.commitTx({
      kind: "note_set",
      note: { id: `qr_note_${Date.now().toString(36)}`, text: renderedText, remainingTurns: 1 },
    });
    rt.refreshHud(ctx);
    ctx.ui.notify(`已注入 1 轮导演微调：${item.label}`, "info");
    return;
  }
  if (typeof rt.pi.sendUserMessage === "function") {
    const busy = ctx.isIdle?.() === false;
    rt.pi.sendUserMessage(renderedText, busy ? { deliverAs: "followUp" } : undefined);
  } else {
    rt.pi.sendMessage(
      { customType: "rp:event", content: renderedText, display: true, details: { kind: "quick_reply" } },
      { triggerTurn: true },
    );
  }
}

/** Live Context X-Ray & Steerable Working Context (`/rp xray` & `Alt+X`): inspect recall traces, mute noisy hits, or temp-pin lore/chapters (1–3 turns) without breaking Zone 1 KV-Cache. */
export async function actionXRay(rt: RpRuntimeHandle, ctx: PiExtensionContext): Promise<void> {
  const card = rt.getCard();
  if (!rt.getState().active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  const allLore = [
    ...card.loreBook.entries,
    ...rt.getExtraCastCards().flatMap((c) => c.loreBook.entries),
  ];
  const loreById = new Map(allLore.map((e) => [e.id, e]));
  const passagesById = new Map((card.knowledgeIndex?.passages ?? []).map((p) => [p.id, p]));

  const emitXRayCard = (): void => {
    const xray = rt.getLastXRay();
    const state = rt.getState();
    if (!xray) {
      ctx.ui.notify("尚未捕获上下文快照，发送一轮对话后即可查看完整 X-Ray 透视。", "info");
      return;
    }
    const totalTokens = xray.zone1Tokens + xray.zone2Tokens + xray.zone3Tokens;
    const kvReasonMap: Record<string, string> = {
      prefix_hit: "✅ 前缀缓存命中",
      first_turn: "🆕 首轮建立缓存",
      tools_changed: "⚠ 工具列表变更导致刷新",
      zone1_changed: "⚠ 常驻设定变更导致刷新",
      history_mutated: "⚠ 对话历史变更（隐藏/压缩/回溯）",
    };
    const kvReason = kvReasonMap[xray.cacheInvalidationReason ?? ""] ?? "已监控";
    const repPct = Math.round((xray.repetitionScore ?? 0) * 100);
    const stagTurns = xray.stagnantTurns ?? 0;

    const lines: string[] = [
      `缓存状态: ${kvReason}  │  连续命中 ×${xray.cacheHitStreak}`,
      `Token 分布: 常驻设定 ~${xray.zone1Tokens}t · 对话历史 ~${xray.zone2Tokens}t · 动态上下文 ~${xray.zone3Tokens}t · 总计 ~${totalTokens}t`,
      `世界书预算: ${xray.loreTokens}/${xray.loreBudget}t  │  已隐藏楼层: ${xray.hiddenFloorCount} 楼`,
      `叙事健康度: 复读重叠率 ${repPct}%${repPct >= 42 ? " (⚠触发去重)" : " (正常)"}  │  距上次世界推进 ${stagTurns} 轮${stagTurns >= 4 ? " (⚠停滞)" : ""}`,
      `记忆与隔离: 有效事实 ${xray.activeFactCount} 条 · 认知盲区保护 ${xray.blindSpotCount} 处 · 激活剧情卡 ${xray.activeStoryletTitles.length} 张`,
    ];

    const pins = state.workingContextPins ?? [];
    const mutes = Object.entries(state.workingContextMutes ?? {}).filter(([, t]) => t > 0);
    if (pins.length > 0 || mutes.length > 0) {
      lines.push(`工作上下文调控: 临时置顶 ${pins.length} 条 · 静音屏蔽 ${mutes.length} 条`);
    }
    if (xray.aliasExpansions && xray.aliasExpansions.length > 0) {
      lines.push(`别名与指代展开: ${xray.aliasExpansions.slice(0, 8).join(" · ")}`);
    }
    if (xray.activeStoryletTitles.length > 0) {
      lines.push(`触发剧情卡: ${xray.activeStoryletTitles.join("、")}`);
    }

    if (xray.recalled.length > 0) {
      lines.push("", `【本轮召回条目 (${xray.recalled.length})】`);
      for (const r of xray.recalled) {
        const src = r.source === "memory_book" ? "记忆书" : r.source === "card_knowledge" ? "卡体知识" : "世界书";
        const key = r.matchedKey ? ` 命中="${r.matchedKey}"` : "";
        lines.push(`· [${src}/${r.reason}] ${r.title}${key} (分:${r.score} · ~${r.tokens}t)`);
      }
    } else {
      lines.push("", "【本轮召回条目】无动态召回（仅常驻设定生效）");
    }

    if (xray.gatedOut.length > 0) {
      lines.push("", `【防剧透门禁拦截 (${xray.gatedOut.length})】${xray.gatedOut.slice(0, 6).map((g) => g.title).join("、")}`);
    }
    if (xray.budgetDropped.length > 0) {
      lines.push(
        "",
        `【超出预算裁切 (${xray.budgetDropped.length})】${xray.budgetDropped
          .slice(0, 5)
          .map((d) => `${d.title}(${d.tokens}t)`)
          .join("、")}`,
      );
    }

    rt.pi.sendMessage(
      {
        customType: "rp:event",
        content: lines.join("\n"),
        display: true,
        details: {
          kind: "xray",
          title: "🔍 工作上下文透视",
          subtitle: `T${xray.turn} · ~${totalTokens}t`,
          readerOnly: true,
        },
      },
      { triggerTurn: false },
    );
  };

  while (true) {
    const state = rt.getState();
    const xray = rt.getLastXRay();
    const pins = state.workingContextPins ?? [];
    const mutes = Object.entries(state.workingContextMutes ?? {}).filter(([, t]) => t > 0);
    const totalTokens = xray ? xray.zone1Tokens + xray.zone2Tokens + xray.zone3Tokens : 0;
    const header = xray
      ? `🔍 工作上下文透视 · T${xray.turn} (~${totalTokens}t · 置顶 ${pins.length} · 屏蔽 ${mutes.length})`
      : `🔍 工作上下文调控（置顶 ${pins.length} · 屏蔽 ${mutes.length}）`;

    const options: string[] = [
      ...(xray ? ["📋 输出完整 X-Ray 透视卡片到对话流"] : []),
      "+ 📌 临时置顶一条设定/章节（1–3 轮生效，不破坏缓存）",
      ...pins.map((p, i) => `📌 #${i + 1} [剩${p.remainingTurns}轮] ${p.title}`),
      ...(xray
        ? xray.recalled
            .filter((r) => r.source === "lore" || r.source === "card_knowledge")
            .slice(0, 12)
            .map((r, i) => {
              const src = r.source === "card_knowledge" ? "卡体" : "世界书";
              return `🔎 #${i + 1} [${src}] ${r.title} (~${r.tokens}t)`;
            })
        : []),
      ...mutes.map(([id, rem], i) => {
        const label = loreById.get(id)?.title ?? passagesById.get(id)?.chapterPath ?? id;
        const dur = rem >= 999_000 ? "本局" : `剩${rem}轮`;
        return `🔇 #${i + 1} [已屏蔽·${dur}] ${label}`;
      }),
      ...(pins.length > 0 || mutes.length > 0 ? ["🧹 清除全部临时置顶与屏蔽"] : []),
      "← 关闭",
    ];

    const pick = await ctx.ui.select(header, options);
    if (!pick || pick.startsWith("←")) return;

    if (pick.startsWith("📋")) {
      emitXRayCard();
      return;
    }

    if (pick.startsWith("+ 📌")) {
      const srcPick = await ctx.ui.select("选择要临时置顶的来源（下一轮必进动态上下文）", [
        `📚 世界书条目（${allLore.length} 条）`,
        ...(card.knowledgeIndex && card.knowledgeIndex.chapters.length > 0
          ? [`📖 卡体知识章节（${card.knowledgeIndex.chapters.length} 章）`]
          : []),
        "✏️ 手写临时焦点备忘（1–3 轮）",
        "← 返回",
      ]);
      if (!srcPick || srcPick.startsWith("←")) continue;

      let pinId = "";
      let pinTitle = "";
      let pinText = "";
      let pinSource: "lore" | "card_knowledge" | "custom" = "custom";

      if (srcPick.startsWith("📚")) {
        if (allLore.length === 0) {
          ctx.ui.notify("当前角色卡没有世界书条目。", "info");
          continue;
        }
        const kw = (await ctx.ui.input("筛选世界书标题关键词（留空显示前 20 条）", ""))?.trim().toLowerCase();
        if (kw === undefined) continue;
        const matched = allLore
          .filter((e) => !kw || e.title.toLowerCase().includes(kw) || e.keys.some((k) => k.toLowerCase().includes(kw)))
          .slice(0, 20);
        if (matched.length === 0) {
          ctx.ui.notify("未匹配到世界书条目。", "info");
          continue;
        }
        const epick = await ctx.ui.select(
          "选择要临时置顶的世界书条目",
          [...matched.map((e, i) => `#${i + 1} ${e.title}`), "← 返回"],
        );
        if (!epick || epick.startsWith("←")) continue;
        const idx = Number(/^#(\d+)/.exec(epick)?.[1]) - 1;
        const entry = matched[idx];
        if (!entry) continue;
        pinId = entry.id;
        pinTitle = entry.title;
        pinText = entry.content;
        pinSource = "lore";
      } else if (srcPick.startsWith("📖") && card.knowledgeIndex) {
        const chapters = card.knowledgeIndex.chapters.slice(0, 30);
        const cpick = await ctx.ui.select(
          "选择要临时置顶的卡体章节",
          [...chapters.map((c, i) => `#${i + 1} ${c.path} (~${c.tokens}t)`), "← 返回"],
        );
        if (!cpick || cpick.startsWith("←")) continue;
        const idx = Number(/^#(\d+)/.exec(cpick)?.[1]) - 1;
        const ch = chapters[idx];
        if (!ch) continue;
        const chPassages = card.knowledgeIndex.passages.filter((p) => p.chapterId === ch.id);
        const combined = chPassages.map((p) => p.text).join("\n").slice(0, 2200);
        pinId = chPassages[0]?.id ?? ch.id;
        pinTitle = ch.path;
        pinText = combined || ch.excerpt;
        pinSource = "card_knowledge";
      } else {
        const title = (await ctx.ui.input("临时焦点标题（如：密室机关细节）", ""))?.trim();
        if (!title) continue;
        const text = (await ctx.ui.input("希望 AI 接下来务必牢记的内容", ""))?.trim();
        if (!text) continue;
        pinId = `pin_${Date.now().toString(36)}`;
        pinTitle = title;
        pinText = text;
        pinSource = "custom";
      }

      const ttlPick = await ctx.ui.select(`置顶「${pinTitle}」生效几轮？（到期自动卸载，防膨胀）`, [
        "1 轮（仅下一轮）",
        "2 轮",
        "3 轮（推荐）",
        "← 取消",
      ]);
      if (!ttlPick || ttlPick.startsWith("←")) continue;
      const turns = ttlPick.startsWith("1") ? 1 : ttlPick.startsWith("2") ? 2 : 3;
      rt.commitTx({
        kind: "working_context_pin",
        pin: { id: pinId, source: pinSource, title: pinTitle, text: pinText, remainingTurns: turns },
      });
      ctx.ui.notify(`📌 已临时置顶「${pinTitle}」（生效 ${turns} 轮，到期自动撤出）。`, "info");
      continue;
    }

    if (pick.startsWith("🧹")) {
      rt.commitTx({ kind: "working_context_clear" });
      ctx.ui.notify("已清除全部临时置顶与屏蔽。", "info");
      continue;
    }

    if (pick.startsWith("📌 #")) {
      const idx = Number(/^📌 #(\d+)/.exec(pick)?.[1]) - 1;
      const pin = pins[idx];
      if (!pin) continue;
      const unpin = await ctx.ui.confirm("取消置顶", `取消临时置顶「${pin.title}」？`);
      if (unpin) {
        rt.commitTx({ kind: "working_context_unpin", id: pin.id });
        ctx.ui.notify(`已取消置顶「${pin.title}」。`, "info");
      }
      continue;
    }

    if (pick.startsWith("🔎 #") && xray) {
      const idx = Number(/^🔎 #(\d+)/.exec(pick)?.[1]) - 1;
      const recallItems = xray.recalled.filter((r) => r.source === "lore" || r.source === "card_knowledge").slice(0, 12);
      const item = recallItems[idx];
      if (!item) continue;
      const act = await ctx.ui.select(`调控召回条目：${item.title}`, [
        "🔇 屏蔽 1 轮（下一轮不再召回此条目）",
        "🚫 本局屏蔽（本会话不再自动召回）",
        "📌 临时置顶 3 轮（接下来 3 轮必进上下文）",
        "← 返回",
      ]);
      if (!act || act.startsWith("←")) continue;
      if (act.startsWith("🔇")) {
        rt.commitTx({ kind: "working_context_mute", id: item.id, title: item.title, turns: 1 });
        ctx.ui.notify(`🔇 已屏蔽「${item.title}」1 轮。`, "info");
      } else if (act.startsWith("🚫")) {
        rt.commitTx({ kind: "working_context_mute", id: item.id, title: item.title, turns: 999_999 });
        ctx.ui.notify(`🚫 已在本局屏蔽「${item.title}」。`, "info");
      } else if (act.startsWith("📌")) {
        const text =
          item.source === "card_knowledge"
            ? (passagesById.get(item.id)?.text ?? "")
            : (loreById.get(item.id)?.content ?? "");
        if (!text) {
          ctx.ui.notify("未找到该条目正文，无法置顶。", "warning");
          continue;
        }
        rt.commitTx({
          kind: "working_context_pin",
          pin: {
            id: item.id,
            source: item.source === "card_knowledge" ? "card_knowledge" : "lore",
            title: item.title,
            text,
            remainingTurns: 3,
          },
        });
        ctx.ui.notify(`📌 已置顶「${item.title}」3 轮。`, "info");
      }
      continue;
    }

    if (pick.startsWith("🔇 #")) {
      const idx = Number(/^🔇 #(\d+)/.exec(pick)?.[1]) - 1;
      const entry = mutes[idx];
      if (!entry) continue;
      const [id] = entry;
      const label = loreById.get(id)?.title ?? passagesById.get(id)?.chapterPath ?? id;
      const restore = await ctx.ui.confirm("恢复召回", `取消屏蔽「${label}」，恢复自动召回？`);
      if (restore) {
        rt.commitTx({ kind: "working_context_mute", id, turns: 0 });
        ctx.ui.notify(`已恢复「${label}」的自动召回。`, "info");
      }
      continue;
    }
  }
}

/** Reversible State Audit Log & 1-Click Undo (`/rp undo`). */
export async function actionUndoTx(rt: RpRuntimeHandle, ctx: PiExtensionContext, autoLast = false): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  const undoable = state.auditLog.filter((r) => Boolean(r.undoTx)).slice().reverse();
  if (undoable.length === 0) {
    ctx.ui.notify("暂无可撤销的状态变更记录。", "info");
    return;
  }

  if (autoLast) {
    const latest = undoable[0]!;
    const ok = await ctx.ui.confirm("撤销最近一次状态变更？", `[T${latest.turn}] ${latest.summary}`);
    if (!ok) return;
    const txToApply = latest.undoTx;
    if (!txToApply) return;
    rt.commitTx(txToApply);
    rt.refreshHud(ctx);
    ctx.ui.notify(`↩ 已撤销：${latest.summary}`, "info");
    return;
  }

  const opts = [
    ...undoable.slice(0, 14).map((r, i) => `${i + 1}. [T${r.turn}] ${r.summary}`),
    "✕ 取消",
  ];
  const pick = await ctx.ui.select(`↩ 状态变更审计日志（点击任一条目即可反向撤销 · 共 ${undoable.length} 条）`, opts);
  if (!pick || pick.startsWith("✕")) return;
  const idx = opts.indexOf(pick);
  const chosen = undoable[idx];
  if (!chosen?.undoTx) return;

  const txToApply = chosen.undoTx;
  rt.commitTx(txToApply);
  rt.refreshHud(ctx);
  ctx.ui.notify(`↩ 已反向撤销：[T${chosen.turn}] ${chosen.summary}`, "info");
}

/** Pick a dedicated fast/cheap model from `ctx.modelRegistry` for Sidecar settlement, Compaction & Loregen (`/rp sidecar`). */
export async function actionSidecarModel(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  const arg = argsText.trim();
  if (arg === "default" || arg === "auto" || arg === "off") {
    rt.commitTx({ kind: "config_patch", sidecarModel: null });
    rt.refreshHud(ctx);
    ctx.ui.notify("Sidecar 后台模型已恢复为：跟随当前主对话模型。", "info");
    return;
  }
  if (arg) {
    rt.commitTx({ kind: "config_patch", sidecarModel: arg });
    rt.refreshHud(ctx);
    ctx.ui.notify(`Sidecar 后台模型已设为：${arg}`, "info");
    return;
  }

  const models = listRegistryModels(ctx);
  const opts = [
    "🔄 跟随当前主对话模型（默认）",
    ...models.slice(0, 30).map((m) => `🤖 ${m.label}${m.isFastHint ? " ⚡推荐" : ""}`),
    "✏️ 手动输入 provider/model-id",
    "✕ 取消",
  ];
  const pick = await ctx.ui.select(
    `🤖 选择 Sidecar 后台专职模型（当前：${state.sidecarModel || "跟随主模型"} · 用于后台结算/摘要/世界书生成）`,
    opts,
  );
  if (!pick || pick.startsWith("✕")) return;

  if (pick.startsWith("🔄")) {
    rt.commitTx({ kind: "config_patch", sidecarModel: null });
    rt.refreshHud(ctx);
    ctx.ui.notify("Sidecar 后台模型已恢复为跟随主对话模型。", "info");
    return;
  }
  if (pick.startsWith("✏️")) {
    const manual = (await ctx.ui.input("输入 provider/model-id（如 google/gemini-2.5-flash）", state.sidecarModel ?? ""))?.trim();
    if (!manual) return;
    rt.commitTx({ kind: "config_patch", sidecarModel: manual });
    rt.refreshHud(ctx);
    ctx.ui.notify(`Sidecar 后台模型已设为：${manual}`, "info");
    return;
  }

  const chosen = models[opts.indexOf(pick) - 1];
  if (chosen) {
    rt.commitTx({ kind: "config_patch", sidecarModel: chosen.key });
    rt.refreshHud(ctx);
    ctx.ui.notify(`Sidecar 后台模型已设为：${chosen.key}`, "info");
  }
}

/** Asset Library CRUD manager (`/rp library`): inspect & safely delete cards, presets, and personas. */
export async function actionManageLibrary(rt: RpRuntimeHandle, ctx: PiExtensionContext): Promise<void> {
  while (true) {
    const cards = listAllCardSummaries(ctx.cwd);
    const presets = listPresetIds(ctx.cwd);
    const personas = loadPersonas(ctx.cwd);
    const pick = await ctx.ui.select("🗂 RP 资产库管理（项目库 & 全局库）", [
      `🎭 管理已导入角色卡 (${cards.length} 张)`,
      `🎛 管理已导入酒馆预设 (${presets.length} 个)`,
      `🧑 管理已保存玩家马甲 (${personas.length} 个)`,
      "← 返回",
    ]);
    if (!pick || pick.startsWith("←")) return;

    if (pick.startsWith("🎭")) {
      if (cards.length === 0) {
        ctx.ui.notify("角色库为空。", "info");
        continue;
      }
      const opts = [
        ...cards.map((c) => `🗑 ${c.name} (${c.slug}) [${c.source === "project" ? "项目" : "全局库"} · 世界书 ${c.loreCount} 条]`),
        "← 返回",
      ];
      const sub = await ctx.ui.select("选择要删除的角色卡（当前正在游玩的主卡受保护）", opts);
      if (!sub || sub.startsWith("←")) continue;
      const chosen = cards[opts.indexOf(sub)];
      if (!chosen) continue;
      if (rt.getState().active && rt.getState().cardSlug === chosen.slug) {
        ctx.ui.notify("无法删除当前会话正在游玩的主角色卡，请先 /rp exit 或切换角色。", "warning");
        continue;
      }
      const ok = await ctx.ui.confirm("确认删除角色卡？", `永久删除「${chosen.name}」(${chosen.slug}) 及其解包资源？`);
      if (ok) {
        deleteCompiledCard(chosen.baseDir, chosen.slug);
        ctx.ui.notify(`已删除角色卡：${chosen.name}`, "info");
      }
    } else if (pick.startsWith("🎛")) {
      if (presets.length === 0) {
        ctx.ui.notify("暂无已导入的酒馆预设。", "info");
        continue;
      }
      const sub = await ctx.ui.select("选择要删除的酒馆预设", [...presets.map((p) => `🗑 ${p}`), "← 返回"]);
      if (!sub || sub.startsWith("←")) continue;
      const id = sub.replace(/^🗑\s+/, "");
      const ok = await ctx.ui.confirm("确认删除预设？", `删除预设「${id}」？`);
      if (ok) {
        deleteCompiledPreset(ctx.cwd, id);
        if (rt.getState().presetId === id) {
          rt.commitTx({ kind: "preset_set", presetId: null });
          rt.reloadRuntime(ctx);
        }
        ctx.ui.notify(`已删除预设：${id}`, "info");
      }
    } else if (pick.startsWith("🧑")) {
      if (personas.length === 0) {
        ctx.ui.notify("暂无已保存的玩家马甲。", "info");
        continue;
      }
      const opts = [...personas.map((p) => `🗑 ${p.name} (${p.id})`), "← 返回"];
      const sub = await ctx.ui.select("选择要删除的玩家马甲", opts);
      if (!sub || sub.startsWith("←")) continue;
      const chosen = personas[opts.indexOf(sub)];
      if (!chosen) continue;
      if (rt.getState().active && chosen.id === rt.getState().currentPersona.id) {
        ctx.ui.notify(`马甲「${chosen.name}」正在当前会话中使用，请先切换为其他马甲后再删除。`, "warning");
        continue;
      }
      const ok = await ctx.ui.confirm("确认删除玩家马甲？", `删除马甲「${chosen.name}」？`);
      if (ok) {
        deletePersona(ctx.cwd, chosen.id);
        ctx.ui.notify(`已删除玩家马甲：${chosen.name}`, "info");
      }
    }
  }
}



/**
 * 1. Targeted Partial Rewrite (`/rp rewrite`):
 * Rewrites ONLY the parts of the last assistant reply specified by the user via an isolated model call,
 * shows a preview, and non-destructively replaces the old floor (preserving original in `/rp unhide`).
 */
export async function actionRewriteLast(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  if (ctx.isIdle?.() === false) {
    ctx.ui.notify("当前正在生成回复，请等待结束后再改写。", "warning");
    return;
  }
  if (!canCompleteWithRegistry(ctx)) {
    ctx.ui.notify("当前环境不支持模型调用，无法执行局部改写。", "warning");
    return;
  }

  const branch = ctx.sessionManager.getBranch();
  let lastTarget: { entry: (typeof branch)[number]; msg: PiMessage } | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    const m = normalizeBranchMessage(e);
    if (!m) continue;
    const isRewritable = m.role === "assistant" || m.customType === "rp:rewrite" || m.customType === "rp:greeting";
    if (!isRewritable) continue;
    const fp = computeMessageFingerprint(m);
    if (!state.hiddenEntryIds.has(e.id) && !state.hiddenFingerprints.has(fp)) {
      lastTarget = { entry: e, msg: m };
      break;
    }
  }
  if (!lastTarget) {
    ctx.ui.notify("当前分支没有可改写的回复。", "info");
    return;
  }

  const original = stripInlineDelta(extractMsgPlain(lastTarget.msg)).trim();
  if (!original) {
    ctx.ui.notify("上一条回复内容为空。", "info");
    return;
  }

  let instruction = argsText.trim();
  if (!instruction) {
    const pick = await ctx.ui.select("✂️ 局部定向改写上一条回复", [
      "✏️ 输入具体改写要求（如：保留前两段，只改结尾让她拒绝交易）",
      "🧹 去 AI 味润色（保留全部剧情，去掉翻译腔与陈词滥调）",
      "📉 精简压缩篇幅（保留关键动作与对白，节奏更利落）",
      "🔥 增强人物锋芒（让角色更克制、更有防备心与潜台词）",
      "✕ 取消",
    ]);
    if (!pick || pick.startsWith("✕")) return;
    if (pick.startsWith("✏️")) {
      const entered = (await ctx.ui.input("输入局部改写要求", ""))?.trim();
      if (!entered) return;
      instruction = entered;
    } else {
      instruction = pick.replace(/^[^\s]+\s+/, "");
    }
  }

  // Gather live continuity context (last 2-3 turns, voiceAnchors, bannedPhrases, physicalState, CFSM, DeltaLock)
  const priorContext = collectRecentDialogueLines(ctx, state, 4).slice(0, -1);
  const presentLower = new Set(state.presentNpcs.map((n) => n.toLowerCase()));
  const relevantVoices = Object.values(state.voiceAnchors)
    .filter((v) => presentLower.size === 0 || presentLower.has(v.actorId.toLowerCase()) || v.actorId === card.identity.name)
    .slice(0, 3)
    .map((v) => `- ${v.actorId}: ${v.backbone}${v.speechSamples.length ? ` | voice: ${v.speechSamples.slice(0, 2).join(" / ")}` : ""}${v.tabooBehaviors ? ` | never: ${v.tabooBehaviors}` : ""}`);
  const relevantCfsm: string[] = [];
  for (const [actor, axes] of Object.entries(state.cfsmStates)) {
    if (presentLower.size > 0 && !presentLower.has(actor.toLowerCase()) && actor !== card.identity.name) continue;
    for (const [axis, rec] of Object.entries(axes)) relevantCfsm.push(`${actor}.${axis}=${rec.state}`);
  }
  const relevantPhys = Object.values(state.physicalState)
    .filter((ps) => presentLower.size === 0 || presentLower.has(ps.actorId.toLowerCase()) || ps.actorId === "player")
    .slice(0, 5)
    .map((ps) => `- ${ps.actorId}: ${[ps.attire || ps.outfit, ps.condition, ps.holding, ps.position || ps.posture].filter(Boolean).join(" | ")}`)
    .filter((l) => !l.endsWith(": "));
  const deltaLockLines = state.auditLog
    .filter((a) => a.turn >= Math.max(0, state.turn - 1) && a.summary.trim().length > 0)
    .slice(-4)
    .map((a) => `- [T${a.turn}] ${a.summary}`);
  const povRule =
    state.narrativePov === "second"
      ? "Keep second-person POV (你/you)."
      : state.narrativePov === "third"
        ? "Keep literary third-person POV."
        : state.narrativePov === "first_char"
          ? "Keep character first-person POV."
          : "";
  const antiGodmodeRule =
    state.antiGodmoding !== false
      ? `NEVER speak, think, or act on behalf of player "${state.currentPersona.name}".`
      : "";

  const continuityBlock = [
    `Scene: ${[state.era, state.worldTimeLabel, state.location].filter(Boolean).join(" · ") || "(unset)"} | Present: ${state.presentNpcs.join(", ") || card.identity.name}`,
    relevantVoices.length ? `Voice & Backbone Anchors:\n${relevantVoices.join("\n")}` : null,
    relevantCfsm.length ? `Active Character Stances (CFSM): ${relevantCfsm.join(" | ")}` : null,
    relevantPhys.length ? `Physical Continuity:\n${relevantPhys.join("\n")}` : null,
    state.bannedPhrases.length ? `Banned Clichés (DO NOT USE): ${state.bannedPhrases.join(" / ")}` : null,
    deltaLockLines.length
      ? `DeltaLock (already-committed state outcomes from last turn — preserve unless the user's edit instruction explicitly overrides them):\n${deltaLockLines.join("\n")}`
      : null,
    priorContext.length ? `Preceding turns (for continuity):\n${priorContext.join("\n")}` : null,
  ]
    .filter(Boolean)
    .join("\n\n");

  const task = beginGuardedLlmTask(rt, ctx, "正在按要求定向改写上一条回复…");
  let rewritten = "";
  try {
    rewritten = (
      await completeWithRegistry(ctx, ctx.model, {
        systemPrompt:
          `You are a skilled fiction editor actively revising a roleplay reply for "${card.identity.name}". ` +
          `You MUST make concrete, clearly noticeable textual revisions that fully satisfy the user's edit request — NEVER return an unchanged copy of the original text. ` +
          `Preserve voice anchors, physical continuity, and DeltaLock outcomes unless the edit instruction explicitly asks to change them. ` +
          `${povRule} ${antiGodmodeRule} ` +
          `Keep the original language and output ONLY the revised prose (no meta commentary, no [[RP_DELTA]] blocks, no markdown fences).`,
        userPrompt: `${continuityBlock}\n\nOriginal reply:\n${original}\n\nMandatory edit instruction (apply visibly and thoroughly):\n${instruction}\n\nOutput the revised reply now:`,
        maxTokens: 4096,
        signal: task.signal,
      })
    ).trim();
  } catch (err) {
    ctx.ui.notify(`改写失败：${(err as Error).message}`, "error");
    return;
  } finally {
    task.cleanup();
  }
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已放弃本次改写结果。", "warning");
    return;
  }

  if (!rewritten) {
    ctx.ui.notify("未生成有效改写结果。", "warning");
    return;
  }

  const norm = (t: string) => t.replace(/[\s\p{P}]+/gu, "");
  if (norm(rewritten) === norm(original)) {
    ctx.ui.notify("⚠️ 模型返回了与原文几乎一致的内容，未执行替换。请尝试输入更具体的改写要求。", "warning");
    return;
  }

  if (typeof ctx.ui.editor === "function") {
    const reviewPick = await ctx.ui.select(
      `改写完成（原 ${original.length} 字 → 改写后 ${rewritten.length} 字）：${previewText(rewritten, 48)}`,
      [
        "✅ 确认替换为改写版本（原楼层对模型隐藏）",
        "✏️ 在编辑器中审阅 / 微调后再替换",
        "✕ 取消",
      ],
    );
    if (!reviewPick || reviewPick.startsWith("✕")) return;
    if (reviewPick.startsWith("✏️")) {
      const edited = await ctx.ui.editor("✂️ 审阅/微调改写版本（保存后即替换）", rewritten);
      if (edited === undefined || !edited.trim()) return;
      rewritten = stripInlineDelta(edited).trim();
    }
  } else {
    const ok = await ctx.ui.confirm(
      `确认替换为改写版本？（原 ${original.length} 字 → 改写后 ${rewritten.length} 字，原楼层对模型隐藏）`,
      rewritten.slice(0, 2000) + (rewritten.length > 2000 ? "\n…（已截断预览）" : ""),
    );
    if (!ok) return;
  }
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已放弃替换改写结果。", "warning");
    return;
  }

  const fp = computeMessageFingerprint(lastTarget.msg);
  rt.commitTx({ kind: "hide_toggle", entryIds: [lastTarget.entry.id], fingerprints: [fp], hidden: true, reason: "rewrite" });
  rt.pi.sendMessage(
    {
      customType: "rp:rewrite",
      content: rewritten,
      display: true,
      details: { kind: "rewrite", instruction },
    },
    { triggerTurn: false },
  );
  ctx.ui.notify("✅ 已非破坏性替换为改写版本（原楼层已隐藏，/rp unhide 可随时找回）。", "info");
}

/**
 * 2. Response Length & Narrative POV Control (`/rp style`):
 * 1-tap Bottom Sheet to configure response length & POV, injected cleanly via Zone 3.
 */
export async function actionStyleControl(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  const lenZh: Record<ResponseLengthMode, string> = {
    concise: "精炼快节奏 (~200-350字)",
    standard: "标准均衡 (默认)",
    novel: "小说长篇 (~650-1000字)",
  };
  const povZh: Record<NarrativePovMode, string> = {
    auto: "跟随角色卡默认",
    second: "第二人称「你」",
    third: "第三人称叙事",
    first_char: "角色第一人称",
  };

  const arg = argsText.trim().toLowerCase();
  if (arg === "concise" || arg === "standard" || arg === "novel") {
    rt.commitTx({ kind: "config_patch", responseLength: arg });
    ctx.ui.notify(`篇幅档位已切换：${lenZh[arg]}`, "info");
    return;
  }
  if (arg === "auto" || arg === "second" || arg === "third" || arg === "first_char") {
    rt.commitTx({ kind: "config_patch", narrativePov: arg });
    ctx.ui.notify(`叙事视角已切换：${povZh[arg]}`, "info");
    return;
  }

  const pick = await ctx.ui.select(
    `✒️ 篇幅与视角控制（当前：${lenZh[state.responseLength]} · ${povZh[state.narrativePov]}）`,
    [
      "📏 切换回复篇幅（精炼 / 标准 / 小说长篇）",
      "👁 切换叙事视角（默认 / 第二人称 / 第三人称 / 角色第一人称）",
      "✕ 返回",
    ],
  );
  if (!pick || pick.startsWith("✕")) return;

  if (pick.startsWith("📏")) {
    const p = await ctx.ui.select("选择回复篇幅档位", [
      "concise — ⚡ 精炼快节奏（200-350字，适合高频对话）",
      "standard — 📖 标准均衡（默认，不额外限制）",
      "novel — 📚 小说长篇（650-1000字，细节与潜台词丰满）",
    ]);
    if (!p) return;
    const next = p.split(" ")[0] as ResponseLengthMode;
    rt.commitTx({ kind: "config_patch", responseLength: next });
    ctx.ui.notify(`篇幅档位已切换：${lenZh[next]}`, "info");
  } else {
    const p = await ctx.ui.select("选择叙事人称视角", [
      "auto — 跟随角色卡原设定（默认）",
      "second — 第二人称（以「你」沉浸代入）",
      "third — 第三人称（文学旁观/限知视角）",
      "first_char — 角色第一人称（角色自述）",
    ]);
    if (!p) return;
    const next = p.split(" ")[0] as NarrativePovMode;
    rt.commitTx({ kind: "config_patch", narrativePov: next });
    rt.refreshHud(ctx);
    ctx.ui.notify(`叙事视角已切换：${povZh[next]}`, "info");
  }
}

/**
 * 3. Dynamic Anti-Slop Banlist Manager (`/rp ban`):
 * Lets players curate session-specific banned clichés (paired with automatic repetition detection in Zone 3).
 */
export async function actionBanPhrases(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  const arg = argsText.trim();
  if (arg) {
    const additions = arg.split(/[,，/]/).map((x) => x.trim()).filter(Boolean);
    const next = Array.from(new Set([...state.bannedPhrases, ...additions]));
    rt.commitTx({ kind: "config_patch", bannedPhrases: next });
    ctx.ui.notify(`已加入本局禁词表：${additions.join("、")}`, "info");
    return;
  }

  const CN_SLOP_PACK = ["眼底闪过一丝", "空气仿佛凝固", "喉结滚动", "嘴角勾起一抹", "指节发白", "心头一震", "不禁", "仿佛"];
  while (true) {
    const cur = rt.getState().bannedPhrases;
    const pick = await ctx.ui.select(
      `🚫 反 AI 套话禁词表（当前 ${cur.length} 词 · 另含自动复读检测）`,
      [
        "+ 添加自定义禁词（逗号分隔）",
        "📦 一键导入中文常见 AI 套话包（8 词）",
        ...cur.map((w) => `🗑 移除：${w}`),
        ...(cur.length > 0 ? ["🧹 清空全部禁词"] : []),
        "← 返回",
      ],
    );
    if (!pick || pick.startsWith("←")) return;
    if (pick.startsWith("+")) {
      const entered = (await ctx.ui.input("输入要禁止的词或短语（逗号分隔）", ""))?.trim();
      if (!entered) continue;
      const adds = entered.split(/[,，/]/).map((x) => x.trim()).filter(Boolean);
      rt.commitTx({ kind: "config_patch", bannedPhrases: Array.from(new Set([...cur, ...adds])) });
    } else if (pick.startsWith("📦")) {
      rt.commitTx({ kind: "config_patch", bannedPhrases: Array.from(new Set([...cur, ...CN_SLOP_PACK])) });
      ctx.ui.notify("已导入中文常见 AI 套话包。", "info");
    } else if (pick.startsWith("🧹")) {
      rt.commitTx({ kind: "config_patch", bannedPhrases: [] });
      ctx.ui.notify("已清空自定义禁词表。", "info");
    } else if (pick.startsWith("🗑")) {
      const target = pick.replace(/^🗑 移除：/, "");
      rt.commitTx({ kind: "config_patch", bannedPhrases: cur.filter((x) => x !== target) });
    }
  }
}

/**
 * 4a. Group-Cast Spotlight (`/rp spotlight`):
 * Picks a specific NPC to take the narrative center stage on the next turn (1-turn director spotlight).
 */
export async function actionSpotlight(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  let target = argsText.trim();
  if (!target) {
    const candidates = Array.from(
      new Set([
        ...state.presentNpcs,
        ...rt.getExtraCastCards().map((c) => c.identity.nickname || c.identity.name),
      ]),
    ).filter(Boolean);
    const pick = await ctx.ui.select("🔦 群像镜头切换：指定下一轮主导角色 (Spotlight)", [
      ...candidates.map((n) => `🎭 镜头聚焦：${n}`),
      "✏️ 输入指定 NPC 名字",
      "✕ 取消",
    ]);
    if (!pick || pick.startsWith("✕")) return;
    if (pick.startsWith("✏️")) {
      target = (await ctx.ui.input("输入下一轮重点描写的角色名", ""))?.trim() || "";
    } else {
      target = pick.replace(/^🎭 镜头聚焦：/, "").trim();
    }
  }
  if (!target) return;

  rt.commitTx({
    kind: "note_set",
    note: {
      id: `spotlight_${Date.now().toString(36)}`,
      text: `[镜头聚焦] 下一回合请将叙事重心交给「${target}」，重点刻画其立场、神态、主动发言或暗中举动。`,
      remainingTurns: 1,
    },
  });
  rt.refreshHud(ctx);
  ctx.ui.notify(`🔦 已将下一轮镜头聚焦至「${target}」（生效 1 轮）。`, "info");
}

/**
 * 4b. Zero-Pollution Off-Screen Interlude / Side-Scene (`/rp interlude`):
 * Generates an isolated off-screen NPC/villain POV scene or fun parallel mini-theater WITHOUT polluting main chat!
 */
export async function actionInterlude(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  if (!canCompleteWithRegistry(ctx)) {
    ctx.ui.notify("当前环境不支持模型调用，无法生成插叙小剧场。", "warning");
    return;
  }

  let promptTopic = argsText.trim();
  if (!promptTopic) {
    const pick = await ctx.ui.select("🎞 零污染幕后插叙 / 小剧场（不改变主线状态与时间）", [
      "🕵️ 此时此刻·幕后视角（不在场人物/暗流势力正在做什么）",
      "💭 角色独白视角（刚才那场戏结束后，TA 独自一人时的真实想法）",
      "💬 江湖/论坛体吐槽（旁观者视角议论最近发生的事）",
      "✏️ 自定义插叙或番外主题",
      "✕ 取消",
    ]);
    if (!pick || pick.startsWith("✕")) return;
    if (pick.startsWith("✏️")) {
      promptTopic = (await ctx.ui.input("输入想看的插叙/番外主题", ""))?.trim() || "";
    } else {
      promptTopic = pick.replace(/^[^\s]+\s+/, "");
    }
  }
  if (!promptTopic) return;

  const recent = collectRecentDialogueLines(ctx, state, 8);
  const registry = buildEntityRegistry({ card, extraCastCards: rt.getExtraCastCards(), state });
  const directorView = buildEpistemicProjection({
    state,
    card,
    mode: "director",
    registry,
    recentText: recent.join("\n"),
  });
  const newestFacts = getActiveFacts(state, registry)
    .slice(0, 8)
    .map((f) => `- [T${f.validFromTurn}] ${f.statement}`)
    .join("\n");
  const task = beginGuardedLlmTask(rt, ctx, "正在生成幕后插叙…");
  let text = "";
  try {
    text = (
      await completeWithRegistry(ctx, ctx.model, {
        systemPrompt:
          `Write an engaging, self-contained off-screen interlude / cutaway scene for "${card.identity.name}" using the DirectorView world state below. ` +
          `Dramatize real off-screen NPC agendas, pair-bond tensions, faction moves, or private character beliefs rather than inventing generic filler. ` +
          `Stay strictly faithful to voice anchors and world tone. Match the story's language. Output ONLY the scene prose (~350-650字 / ~250-450 words).`,
        userPrompt:
          `${formatEpistemicProjection(directorView)}\n\n` +
          (newestFacts ? `Newest active facts:\n${newestFacts}\n\n` : "") +
          (recent.length ? `Recent main scene:\n${recent.join("\n")}\n\n` : "") +
          `Interlude request: ${promptTopic}`,
        maxTokens: 1100,
        signal: task.signal,
      })
    ).trim();
  } catch (err) {
    ctx.ui.notify(`生成失败：${(err as Error).message}`, "error");
    return;
  } finally {
    task.cleanup();
  }
  if (!task.isStillValid()) {
    ctx.ui.notify("会话或分支已变更，已放弃显示幕后插叙。", "warning");
    return;
  }
  if (!text) return;

  // Record as reader-only cutaway card & immediately auto-hide its fingerprint from future IC context (dramatic irony with zero PC knowledge leak!)
  const interludeMsg: PiMessage = {
    role: "custom",
    customType: "rp:event",
    content: text,
    display: true,
    details: {
      kind: "interlude",
      readerOnly: true,
      title: `🎞 幕后插叙 · ${promptTopic.slice(0, 24)}`,
      subtitle: `T${state.turn} · 仅读者可见（已对主角隔离）`,
    },
  };
  const interludeFp = computeMessageFingerprint(interludeMsg);
  rt.pi.sendMessage(
    {
      customType: "rp:event",
      content: text,
      display: true,
      details: interludeMsg.details,
    },
    { triggerTurn: false },
  );
  const postBranch = ctx.sessionManager.getBranch?.() ?? [];
  const persistedEntryIds: string[] = [];
  const persistedFps: string[] = [interludeFp];
  for (let i = postBranch.length - 1; i >= Math.max(0, postBranch.length - 4); i--) {
    const e = postBranch[i]!;
    const nm = normalizeBranchMessage(e);
    if (nm && nm.customType === "rp:event" && extractMsgPlain(nm).trim() === text) {
      persistedEntryIds.push(e.id);
      persistedFps.push(computeMessageFingerprint(nm));
      break;
    }
  }
  rt.commitTx({
    kind: "hide_toggle",
    entryIds: persistedEntryIds,
    fingerprints: Array.from(new Set(persistedFps)),
    hidden: true,
  });

  if (typeof ctx.ui.editor === "function") {
    await ctx.ui.editor(`🎞 幕后插叙（仅读者可见，已对主角隔离）· ${promptTopic.slice(0, 22)}`, text);
  }

  // Dramatic Irony Canonization: optionally adopt an off-screen interlude beat into blind-spot canon
  // (unknown to PC, but real in DirectorView & future world progression when PC investigates!)
  const adopt = await ctx.ui.select("🎞 要把这段幕后小剧场落盘进真实世界吗？", [
    "👀 仅作番外欣赏（保持零污染，不写入账本）",
    "🔒 采纳为幕后真事（写入认知盲区，主角不知情，正文查到可触发）",
    "🪝 埋成后续伏笔（正文遇到相关线索时自动浮出）",
  ]);
  if (!adopt || adopt.startsWith("👀")) return;

  const cur = rt.getState();
  const compactSummary = text.replace(/\s+/g, " ").trim().slice(0, 140);
  const offscreenActors = Object.keys(cur.npcAgendas)
    .concat(Object.keys(cur.cfsmStates))
    .filter((a) => a && a !== "player" && !cur.presentNpcs.includes(a))
    .slice(0, 4);
  const defaultWitnesses = offscreenActors.length > 0 ? offscreenActors : ["幕后势力"];

  if (adopt.startsWith("🔒")) {
    const stmt = (await ctx.ui.input("确认幕后真事摘要（主角不知情，正文查到会触发）", compactSummary))?.trim();
    if (!stmt) return;
    const wRaw = await ctx.ui.input("谁知道这件事？（逗号分隔，勿填主角名以保持认知盲区）", defaultWitnesses.join(", "));
    if (wRaw === undefined) return;
    const witnesses = wRaw
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter((s) => s && s !== "player" && s !== cur.currentPersona.name);
    const finalWitnesses = witnesses.length > 0 ? witnesses : defaultWitnesses;
    rt.commitTx({
      kind: "fact_add",
      fact: {
        id: `fact_interlude_${Date.now().toString(36)}`,
        statement: stmt,
        entities: finalWitnesses,
        validFromTurn: cur.turn,
        validUntilTurn: null,
        ingestedAtTurn: cur.turn,
        witnessIds: finalWitnesses,
      },
    });
    rt.refreshHud(ctx);
    ctx.ui.notify(`🔒 已落盘为幕后真事（仅 ${finalWitnesses.join("、")} 知情，主角处于认知盲区）。`, "info");
  } else if (adopt.startsWith("🪝")) {
    const hookText = (await ctx.ui.input("确认埋下的伏笔内容", compactSummary))?.trim();
    if (!hookText) return;
    rt.commitTx({
      kind: "foresight_upsert",
      hook: {
        id: `hook_interlude_${Date.now().toString(36)}`,
        summary: hookText,
        entities: defaultWitnesses,
        plantedTurn: cur.turn,
        triggerHint: `玩家调查或触发「${promptTopic.slice(0, 16)}」相关线索时`,
        status: "open",
      },
    });
    rt.refreshHud(ctx);
    ctx.ui.notify("🪝 已将幕后小剧场埋成后续伏笔，正文遇到线索会自动浮出。", "info");
  }
}

/**
 * 5. Export Clean Novel (`/rp export`):
 * Exports the active branch as a clean Markdown novel (excluding OOC, hidden floors, and system cards).
 */
export async function actionExportNovel(rt: RpRuntimeHandle, ctx: PiExtensionContext, argsText: string): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active || !card) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  const branch = ctx.sessionManager.getBranch();
  const sections: string[] = [
    `# ${card.identity.name}`,
    `> 导出时间：${new Date().toISOString().slice(0, 16).replace("T", " ")} · 玩家：${state.currentPersona.name} · 共 ${state.turn} 轮`,
    "",
  ];

  let chapterIdx = 0;
  let msgCount = 0;
  for (const e of branch) {
    const m = normalizeBranchMessage(e);
    if (!m) continue;
    if (m.customType === "rp:ooc" || m.customType === "rp:event") continue;
    const fp = computeMessageFingerprint(m);
    if (state.hiddenEntryIds.has(e.id) || state.hiddenFingerprints.has(fp)) continue;
    const txt = stripInlineDelta(extractMsgPlain(m))
      .replace(/<thought\b[^>]*>[\s\S]*?<\/thought\s*>/gi, "")
      .trim();
    if (!txt || txt.startsWith("[OOC")) continue;

    if (m.customType === "rp:era") {
      chapterIdx += 1;
      sections.push(`## 第 ${chapterIdx} 节`, "", `> ${txt.split("\n")[0]}`, "");
      continue;
    }
    if (m.role === "user") {
      sections.push(`**${state.currentPersona.name}**：${txt}`, "");
      msgCount += 1;
    } else if (m.role === "assistant" || m.customType === "rp:greeting" || m.customType === "rp:rewrite") {
      sections.push(txt, "");
      msgCount += 1;
    }
  }

  if (msgCount === 0) {
    ctx.ui.notify("当前分支还没有可导出的正文内容。", "info");
    return;
  }

  const exportDir = path.join(ctx.cwd || state.worldDir || getGlobalLibraryDir(), "rp-exports");
  const stamp = new Date().toISOString().slice(0, 10);
  const customName = argsText.trim().replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "_");
  const fileName = customName ? `${customName}.md` : `${card.slug}-${stamp}.md`;
  const outPath = path.join(exportDir, fileName);
  const fullText = sections.join("\n");
  try {
    fs.mkdirSync(exportDir, { recursive: true });
    fs.writeFileSync(outPath, fullText, "utf-8");
  } catch (err) {
    ctx.ui.notify(`导出小说失败：${(err as Error).message}`, "error");
    return;
  }

  ctx.ui.notify(`📖 已导出纯净小说（${msgCount} 段，约 ${fullText.length} 字）：${outPath}`, "info");
}


// ---------------------------------------------------------------------------
// 6. Anti-Godmoding Guard & Portable World Save Snapshot (`.rp-save.json`)
// ---------------------------------------------------------------------------

interface PortableWorldSaveV1 {
  version: 1;
  exportedAt: string;
  cardSlug: string | null;
  cardName: string;
  turn: number;
  state: {
    stats: SessionRpState["stats"];
    statBounds: SessionRpState["statBounds"];
    inventory: SessionRpState["inventory"];
    flags: SessionRpState["flags"];
    clocks: SessionRpState["clocks"];
    cfsmDefs: SessionRpState["cfsmDefs"];
    cfsmStates: SessionRpState["cfsmStates"];
    facts: Array<SessionRpState["facts"] extends Map<string, infer V> ? V : never>;
    beliefs: SessionRpState["beliefs"];
    foresights: Array<SessionRpState["foresights"] extends Map<string, infer V> ? V : never>;
    memoryBooks: Array<SessionRpState["memoryBooks"] extends Map<string, infer V> ? V : never>;
    storylets: Array<SessionRpState["storylets"] extends Map<string, infer V> ? V : never>;
    consequences?: Array<SessionRpState["consequences"] extends Map<string, infer V> ? V : never>;
    locationGraph?: SessionRpState["locationGraph"];
    commitments?: Array<SessionRpState["commitments"] extends Map<string, infer V> ? V : never>;
    factions?: SessionRpState["factions"];
    encounter?: SessionRpState["encounter"];
    physicalState: SessionRpState["physicalState"];
    spatialNotes: string;
    agendas: SessionRpState["npcAgendas"];
    pairBonds: SessionRpState["pairBonds"];
    voiceAnchors: SessionRpState["voiceAnchors"];
    era: string;
    day: number;
    worldTimeLabel: string;
    location: string;
    presentNpcs: string[];
    sceneObjective: string;
    pacingMode: PacingMode;
    antiGodmoding: boolean;
    conditions?: SessionRpState["conditions"];
    currentPersona?: SessionRpState["currentPersona"];
    milestones?: string[];
    notes?: SessionRpState["notes"];
    loreOverrides?: SessionRpState["loreOverrides"];
    loreSticky?: SessionRpState["loreSticky"];
    loreCooldown?: SessionRpState["loreCooldown"];
    loreConsumedOneShots?: string[];
    inventoryNotes?: SessionRpState["inventoryNotes"];
    archetype?: SessionRpState["archetype"];
    modules?: SessionRpState["modules"];
    sceneTension?: number;
    workingContextPins?: SessionRpState["workingContextPins"];
    workingContextMutes?: SessionRpState["workingContextMutes"];
    turn?: number;
    activeCharacters?: string[];
    presetId?: string | null;
    responseLength?: ResponseLengthMode;
    narrativePov?: NarrativePovMode;
    bannedPhrases?: string[];
    cyoaChoices?: boolean;
    innerMonologue?: boolean;
    hudMode?: HudMode;
    settlementMode?: SettlementMode;
    sidecarModel?: string;
    beat?: number;
    phase?: string;
    initialPersona?: PersonaProfile | null;
    personaChangedMidSession?: boolean;
    loreTokenBudget?: number;
    loreBudgetUserSet?: boolean;
    rawPassthrough?: boolean;
    applyPresetSampling?: boolean;
    objectiveUpdatedTurn?: number;
    lastMeaningfulProgressTurn?: number;
    initialLocation?: string;
    lastRoll?: SessionRpState["lastRoll"];
  };
}

/** Toggle strict anti-godmoding guard (`/rp godmode`): prevents characters from acting or speaking on behalf of the player. */
export async function actionToggleAntiGodmoding(rt: RpRuntimeHandle, ctx: PiExtensionContext): Promise<void> {
  const state = rt.getState();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }
  const cur = state.antiGodmoding !== false;
  const next = !cur;
  rt.commitTx({ kind: "anti_godmoding_set", enabled: next } as unknown as RpTxEntry);
  rt.refreshHud(ctx);
  ctx.ui.notify(
    next ? "🛡 防抢戏守卫已开启（严禁角色代演玩家的动作与台词）。" : "🛡 防抢戏守卫已关闭。",
    "info",
  );
}

/** Export portable `.rp-save.json` world snapshot to `cwd/rp-saves/<slug>-<date>.rp-save.json`. */
export async function actionExportWorldSave(
  rt: RpRuntimeHandle,
  ctx: PiExtensionContext,
  argsText: string,
): Promise<void> {
  const state = rt.getState();
  const card = rt.getCard();
  if (!state.active) {
    ctx.ui.notify("当前会话未开启 RP 模式。", "warning");
    return;
  }

  const slug = (card?.slug || state.cardSlug || "world").replace(/[^a-zA-Z0-9一-龥_-]+/g, "_");
  const stamp = new Date().toISOString().slice(0, 10);
  const customRaw = argsText.trim().replace(/[^a-zA-Z0-9一-龥_.-]+/g, "_");
  const fileName = customRaw
    ? customRaw.endsWith(".rp-save.json")
      ? customRaw
      : `${customRaw}.rp-save.json`
    : `${slug}-${stamp}.rp-save.json`;

  const saveDir = path.join(ctx.cwd || state.worldDir || getGlobalLibraryDir(), "rp-saves");
  const outPath = path.join(saveDir, fileName);

  const payload: PortableWorldSaveV1 = {
    version: 1,
    exportedAt: new Date().toISOString(),
    cardSlug: state.cardSlug,
    cardName: card?.identity.name ?? state.cardSlug ?? "RP",
    turn: state.turn,
    state: {
      stats: state.stats,
      statBounds: state.statBounds,
      inventory: state.inventory,
      flags: state.flags,
      clocks: state.clocks,
      cfsmDefs: state.cfsmDefs,
      cfsmStates: state.cfsmStates,
      facts: Array.from(state.facts.values()),
      beliefs: state.beliefs,
      foresights: Array.from(state.foresights.values()),
      memoryBooks: Array.from(state.memoryBooks.values()),
      storylets: Array.from(state.storylets.values()),
      consequences: Array.from(state.consequences.values()),
      locationGraph: state.locationGraph,
      commitments: Array.from(state.commitments.values()),
      factions: state.factions,
      encounter: state.encounter,
      physicalState: state.physicalState,
      spatialNotes: state.spatialNotes,
      agendas: state.npcAgendas,
      pairBonds: state.pairBonds,
      voiceAnchors: state.voiceAnchors,
      era: state.era,
      day: state.day,
      worldTimeLabel: state.worldTimeLabel,
      location: state.location,
      presentNpcs: state.presentNpcs,
      sceneObjective: state.sceneObjective,
      pacingMode: state.pacingMode,
      antiGodmoding: Boolean((state as SessionRpState & { antiGodmoding?: boolean }).antiGodmoding),
      conditions: state.conditions,
      currentPersona: state.currentPersona,
      milestones: Array.from(state.milestones),
      notes: state.notes,
      loreOverrides: state.loreOverrides,
      loreSticky: state.loreSticky,
      loreCooldown: state.loreCooldown,
      loreConsumedOneShots: Array.from(state.loreConsumedOneShots),
      inventoryNotes: state.inventoryNotes,
      archetype: state.archetype,
      modules: state.modules,
      sceneTension: state.sceneTension,
      workingContextPins: state.workingContextPins,
      workingContextMutes: state.workingContextMutes,
      turn: state.turn,
      activeCharacters: state.activeCharacters,
      presetId: state.presetId,
      responseLength: state.responseLength,
      narrativePov: state.narrativePov,
      bannedPhrases: state.bannedPhrases,
      cyoaChoices: state.cyoaChoices,
      innerMonologue: state.innerMonologue,
      hudMode: state.hudMode,
      settlementMode: state.settlementMode,
      sidecarModel: state.sidecarModel,
      beat: state.beat,
      phase: state.phase,
      initialPersona: state.initialPersona,
      personaChangedMidSession: state.personaChangedMidSession,
      loreTokenBudget: state.loreTokenBudget,
      loreBudgetUserSet: state.loreBudgetUserSet,
      rawPassthrough: state.rawPassthrough,
      applyPresetSampling: state.applyPresetSampling,
      objectiveUpdatedTurn: state.objectiveUpdatedTurn,
      lastMeaningfulProgressTurn: state.lastMeaningfulProgressTurn,
      initialLocation: state.initialLocation,
      lastRoll: state.lastRoll,
    },
  };

  const tmpOut = `${outPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.mkdirSync(saveDir, { recursive: true });
    fs.writeFileSync(tmpOut, JSON.stringify(payload, null, 2), "utf-8");
    fs.renameSync(tmpOut, outPath);
  } catch (err) {
    try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
    ctx.ui.notify(`导出世界存档失败：${(err as Error).message}`, "error");
    return;
  }

  ctx.ui.notify(
    `💾 已导出世界存档（事实 ${payload.state.facts.length} · 伏笔 ${payload.state.foresights.length} · 记忆书 ${payload.state.memoryBooks.length}）：${outPath}`,
    "info",
  );
}

/** Import portable `.rp-save.json` world snapshot into the current active RP session. */
export async function actionImportWorldSave(
  rt: RpRuntimeHandle,
  ctx: PiExtensionContext,
  argsText: string,
): Promise<void> {
  const curState = rt.getState();
  if (!curState.active) {
    ctx.ui.notify("请先加载一张角色卡再导入世界存档。", "warning");
    return;
  }

  const saveDir = path.join(ctx.cwd || curState.worldDir || getGlobalLibraryDir(), "rp-saves");
  let targetPath = "";

  const arg = argsText.trim();
  if (arg) {
    const direct = normalizeUserFilePath(arg, ctx.cwd);
    const safeName = path.basename(arg.endsWith(".rp-save.json") ? arg : `${arg}.rp-save.json`);
    const inSaveDir = path.resolve(saveDir, safeName);
    const inSaveDirSafe = inSaveDir.startsWith(path.resolve(saveDir) + path.sep);
    if (inSaveDirSafe && fs.existsSync(inSaveDir) && fs.statSync(inSaveDir).isFile()) {
      targetPath = inSaveDir;
    } else if (fs.existsSync(direct) && fs.statSync(direct).isFile() && direct.endsWith(".rp-save.json")) {
      targetPath = direct;
    } else {
      ctx.ui.notify(`找不到存档文件：${arg}`, "error");
      return;
    }
  } else {
    const candidates: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
    if (fs.existsSync(saveDir)) {
      for (const entry of fs.readdirSync(saveDir)) {
        if (!entry.endsWith(".rp-save.json")) continue;
        const fullPath = path.join(saveDir, entry);
        try {
          const st = fs.statSync(fullPath);
          if (st.isFile()) candidates.push({ name: entry, fullPath, mtimeMs: st.mtimeMs });
        } catch {
          // ignore unreadable files
        }
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const opts = [
      ...candidates.map((c) => `💾 ${c.name}`),
      "✏️ 手动输入存档文件路径",
      "✕ 取消",
    ];
    const pick = await ctx.ui.select(`📂 选择要导入的世界存档（${candidates.length} 个）`, opts);
    if (!pick || pick.startsWith("✕")) return;
    if (pick.startsWith("✏️")) {
      const entered = (await ctx.ui.input("输入 .rp-save.json 文件路径", ""))?.trim();
      if (!entered) return;
      targetPath = normalizeUserFilePath(entered, ctx.cwd);
    } else {
      const chosen = candidates[opts.indexOf(pick)];
      if (!chosen) return;
      targetPath = chosen.fullPath;
    }
  }

  if (!targetPath || !fs.existsSync(targetPath)) {
    ctx.ui.notify(`存档文件不存在：${targetPath}`, "error");
    return;
  }

  let parsed: Partial<PortableWorldSaveV1>;
  try {
    parsed = JSON.parse(fs.readFileSync(targetPath, "utf-8")) as Partial<PortableWorldSaveV1>;
  } catch (err) {
    ctx.ui.notify(`解析存档 JSON 失败：${(err as Error).message}`, "error");
    return;
  }

  const snap = parsed.state;
  if (!snap || typeof snap !== "object") {
    ctx.ui.notify("存档格式无效：缺少 state 字段。", "error");
    return;
  }

  // Clear previous world collections cleanly before applying imported snapshot so old-world dirt never leaks
  rt.commitTx({ kind: "world_snapshot_clear" });

  const factsArr = Array.isArray(snap.facts) ? snap.facts : [];
  const beliefsArr = Array.isArray(snap.beliefs) ? snap.beliefs : [];
  const foresightsArr = Array.isArray(snap.foresights) ? snap.foresights : [];
  const booksArr = Array.isArray(snap.memoryBooks) ? snap.memoryBooks : [];
  const storyletsArr = Array.isArray(snap.storylets) ? snap.storylets : [];

  const summary = [
    `来源角色：${parsed.cardName || parsed.cardSlug || "未知"}（第 ${parsed.turn ?? 0} 轮）`,
    `导出时间：${(parsed.exportedAt || "未知").slice(0, 16).replace("T", " ")}`,
    `包含数据：事实 ${factsArr.length} · 信念 ${beliefsArr.length} · 伏笔 ${foresightsArr.length} · 记忆书 ${booksArr.length} · 剧情卡 ${storyletsArr.length}`,
  ].join("\n");

  const ok = await ctx.ui.confirm("确认导入世界存档快照？", summary);
  if (!ok) return;

  // Apply spatio-temporal, milestones & config
  const milestonesArr = Array.isArray(snap.milestones)
    ? snap.milestones.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
    : [];
  if ((typeof snap.era === "string" && snap.era !== curState.era) || milestonesArr.length > 0) {
    rt.commitTx({
      kind: "era_advance",
      fromEra: curState.era,
      toEra: typeof snap.era === "string" ? snap.era : curState.era,
      milestoneUnlocked: milestonesArr,
      montageSummary: "import_save",
      turn: typeof snap.turn === "number" && Number.isFinite(snap.turn) ? snap.turn : curState.turn,
    });
  }
  if (snap.archetype && snap.modules && typeof snap.modules === "object") {
    rt.commitTx({
      kind: "profile_apply",
      archetype: snap.archetype,
      modules: { ...curState.modules, ...snap.modules },
    });
  }
  const dayDelta = typeof snap.day === "number" && Number.isFinite(snap.day) ? snap.day - curState.day : 0;
  if (dayDelta !== 0 || (typeof snap.worldTimeLabel === "string" && snap.worldTimeLabel !== curState.worldTimeLabel)) {
    rt.commitTx({
      kind: "clock_tick",
      beatDelta: 0,
      dayDelta: dayDelta !== 0 ? dayDelta : undefined,
      worldTimeLabel: typeof snap.worldTimeLabel === "string" ? snap.worldTimeLabel : curState.worldTimeLabel,
    });
  }
  if (typeof snap.location === "string" || Array.isArray(snap.presentNpcs)) {
    rt.commitTx({
      kind: "location_set",
      location: typeof snap.location === "string" ? snap.location : curState.location,
      presentNpcs: Array.isArray(snap.presentNpcs) ? snap.presentNpcs.filter((x): x is string => typeof x === "string") : curState.presentNpcs,
    });
  }
  if (typeof snap.sceneObjective === "string") {
    rt.commitTx({ kind: "scene_objective_set", objective: snap.sceneObjective });
  }
  if (snap.pacingMode === "relaxed" || snap.pacingMode === "balanced" || snap.pacingMode === "dramatic") {
    rt.commitTx({ kind: "config_patch", pacingMode: snap.pacingMode });
  }
  if (typeof snap.antiGodmoding === "boolean") {
    rt.commitTx({ kind: "anti_godmoding_set", enabled: snap.antiGodmoding } as unknown as RpTxEntry);
  }

  // Flags
  if (snap.flags && typeof snap.flags === "object") {
    for (const [flag, value] of Object.entries(snap.flags)) {
      rt.commitTx({ kind: "flag_set", flag, value: Boolean(value) });
    }
  }

  // Stats & bounds
  const boundsMap = snap.statBounds && typeof snap.statBounds === "object" ? snap.statBounds : {};
  if (snap.stats && typeof snap.stats === "object") {
    for (const [actorId, actorStats] of Object.entries(snap.stats)) {
      if (!actorStats || typeof actorStats !== "object") continue;
      for (const [key, value] of Object.entries(actorStats)) {
        const b = boundsMap[actorId]?.[key];
        rt.commitTx({
          kind: "stat_patch",
          actorId,
          key,
          op: "set",
          value,
          min: b?.min,
          max: b?.max,
          reason: "import_save",
        });
      }
    }
  }

  // Inventory (exact target quantity via delta, preserving original inventoryNotes)
  const invNotesMap = snap.inventoryNotes && typeof snap.inventoryNotes === "object" ? snap.inventoryNotes : {};
  if (snap.inventory && typeof snap.inventory === "object") {
    for (const [actorId, bag] of Object.entries(snap.inventory)) {
      if (!bag || typeof bag !== "object") continue;
      for (const [item, qty] of Object.entries(bag)) {
        if (typeof qty !== "number" || !Number.isFinite(qty)) continue;
        const curQty = rt.getState().inventory[actorId]?.[item] ?? 0;
        const delta = qty - curQty;
        const origNote = invNotesMap[actorId]?.[item];
        if (delta !== 0 || origNote) {
          rt.commitTx({ kind: "inventory_patch", actorId, item, delta, ...(origNote ? { note: origNote } : {}) });
        }
      }
    }
  }

  // Clocks
  if (snap.clocks && typeof snap.clocks === "object") {
    for (const clk of Object.values(snap.clocks)) {
      if (!clk || !clk.clockId) continue;
      const curVal = rt.getState().clocks[clk.clockId]?.value ?? 0;
      rt.commitTx({
        kind: "progress_clock",
        clockId: clk.clockId,
        label: clk.label || clk.clockId,
        delta: (clk.value ?? 0) - curVal,
        max: Math.max(1, clk.max ?? 4),
        completed: Boolean(clk.completed),
        ...(clk.onComplete ? { onComplete: clk.onComplete } : {}),
      });
    }
  }

  // CFSM definitions & states
  if (snap.cfsmDefs && typeof snap.cfsmDefs === "object") {
    for (const [actorId, axes] of Object.entries(snap.cfsmDefs)) {
      if (!axes || typeof axes !== "object") continue;
      for (const def of Object.values(axes)) {
        if (def?.axis && Array.isArray(def.states)) {
          rt.commitTx({ kind: "cfsm_define", actorId, def });
        }
      }
    }
  }
  if (snap.cfsmStates && typeof snap.cfsmStates === "object") {
    for (const [actorId, axes] of Object.entries(snap.cfsmStates)) {
      if (!axes || typeof axes !== "object") continue;
      for (const [axis, rec] of Object.entries(axes)) {
        if (!rec?.state) continue;
        const curAxisState = rt.getState().cfsmStates[actorId]?.[axis]?.state ?? "";
        if (curAxisState !== rec.state) {
          rt.commitTx({
            kind: "cfsm_transition",
            actorId,
            axis,
            from: curAxisState || rec.state,
            to: rec.state,
            reason: rec.reason || "import_save",
            turn: rec.updatedTurn ?? curState.turn,
          });
        }
      }
    }
  }

  // Facts
  for (const fact of factsArr) {
    if (!fact?.id || !fact.statement) continue;
    const exists = rt.getState().facts.has(fact.id);
    if (!exists) {
      rt.commitTx({ kind: "fact_add", fact });
    } else {
      rt.commitTx({
        kind: "fact_update",
        factId: fact.id,
        statement: fact.statement,
        witnessIds: fact.witnessIds,
        entities: fact.entities,
      });
    }
    if (fact.validUntilTurn !== null && fact.validUntilTurn !== undefined) {
      rt.commitTx({
        kind: "fact_invalidate",
        factId: fact.id,
        validUntilTurn: fact.validUntilTurn,
        supersededBy: fact.supersededBy,
        reason: "import_save",
      });
    }
  }

  // Beliefs (deduplicate by id OR actorId+target+belief)
  for (const b of beliefsArr) {
    if (!b?.actorId || !b.belief) continue;
    const targetVal = b.target || curState.currentPersona.name;
    const already = rt.getState().beliefs.some((x) =>
      b.id
        ? x.id === b.id
        : x.actorId === b.actorId && x.target === targetVal && x.belief === b.belief,
    );
    if (!already) {
      rt.commitTx({
        kind: "belief_update",
        id: b.id,
        actorId: b.actorId,
        target: b.target || curState.currentPersona.name,
        activatingEvent: b.activatingEvent || "存档导入",
        belief: b.belief,
        subjectiveInsight: b.subjectiveInsight,
        emotionalTone: b.emotionalTone,
        turn: b.turn ?? curState.turn,
      });
    }
  }

  // Foresights, Memory Books, Storylets
  for (const hook of foresightsArr) {
    if (hook?.id && hook.summary) rt.commitTx({ kind: "foresight_upsert", hook });
  }
  for (const entry of booksArr) {
    if (entry?.id && entry.title) rt.commitTx({ kind: "memory_book_upsert", entry });
  }
  for (const storylet of storyletsArr) {
    if (storylet?.id && storylet.title) rt.commitTx({ kind: "storylet_upsert", storylet });
  }
  if (Array.isArray(snap.consequences)) {
    for (const echo of snap.consequences) {
      if (echo?.id && echo.choice) rt.commitTx({ kind: "consequence_upsert", echo });
    }
  }
  if (snap.locationGraph && typeof snap.locationGraph === "object") {
    for (const edge of Object.values(snap.locationGraph)) {
      if (edge?.from && edge.to) rt.commitTx({ kind: "route_upsert", edge });
    }
  }
  if (Array.isArray(snap.commitments)) {
    for (const commitment of snap.commitments) {
      if (commitment?.id && commitment.actor && commitment.promise) {
        rt.commitTx({ kind: "commitment_upsert", commitment });
      }
    }
  }
  if (snap.factions && typeof snap.factions === "object") {
    for (const faction of Object.values(snap.factions)) {
      if (faction?.name) rt.commitTx({ kind: "faction_upsert", faction });
    }
  }
  if (snap.encounter !== undefined) {
    rt.commitTx({ kind: "encounter_set", encounter: snap.encounter ?? null });
  }

  // Physical state & spatial notes
  if (snap.physicalState && typeof snap.physicalState === "object") {
    for (const ps of Object.values(snap.physicalState)) {
      if (ps?.actorId) {
        rt.commitTx({ kind: "physical_patch", snapshot: ps, reason: "import_save" });
      }
    }
  }
  if (typeof snap.spatialNotes === "string" && snap.spatialNotes !== rt.getState().spatialNotes) {
    rt.commitTx({
      kind: "physical_patch",
      snapshot: { actorId: "", updatedTurn: curState.turn },
      spatialNotes: snap.spatialNotes,
      reason: "import_save",
    });
  }

  // Agendas, Pair Bonds, Voice Anchors
  if (snap.agendas && typeof snap.agendas === "object") {
    for (const agenda of Object.values(snap.agendas)) {
      if (agenda?.actorId && agenda.goal) rt.commitTx({ kind: "agenda_upsert", agenda });
    }
  }
  if (snap.pairBonds && typeof snap.pairBonds === "object") {
    for (const bond of Object.values(snap.pairBonds)) {
      if (bond?.id && bond.actorA && bond.actorB) rt.commitTx({ kind: "pair_bond_upsert", bond });
    }
  }
  if (snap.voiceAnchors && typeof snap.voiceAnchors === "object") {
    for (const anchor of Object.values(snap.voiceAnchors)) {
      if (anchor?.actorId && anchor.backbone) rt.commitTx({ kind: "voice_anchor_upsert", anchor });
    }
  }

  // Conditions (Buffs/Debuffs)
  if (snap.conditions && typeof snap.conditions === "object") {
    for (const cond of Object.values(snap.conditions)) {
      if (cond?.id && cond.actorId && cond.label) {
        rt.commitTx({ kind: "condition_upsert", condition: cond });
      }
    }
  }

  // Active Persona (including disguise, skills, secrets, loreEntries)
  if (snap.currentPersona && typeof snap.currentPersona === "object" && snap.currentPersona.name) {
    rt.commitTx({ kind: "persona_set", persona: snap.currentPersona });
  }

  // Director Notes
  if (Array.isArray(snap.notes)) {
    for (const note of snap.notes) {
      if (note?.id && note.text) rt.commitTx({ kind: "note_set", note });
    }
  }

  // Lorebook overrides & runtime timers/one-shots
  if (snap.loreOverrides && typeof snap.loreOverrides === "object") {
    for (const [entryId, enabled] of Object.entries(snap.loreOverrides)) {
      rt.commitTx({ kind: "lore_toggle", entryId, enabled: Boolean(enabled) });
    }
  }
  if (snap.loreSticky || snap.loreCooldown || Array.isArray(snap.loreConsumedOneShots)) {
    rt.commitTx({
      kind: "lore_runtime",
      sticky: snap.loreSticky && typeof snap.loreSticky === "object" ? snap.loreSticky : rt.getState().loreSticky,
      cooldown: snap.loreCooldown && typeof snap.loreCooldown === "object" ? snap.loreCooldown : rt.getState().loreCooldown,
      consumedOneShots: Array.isArray(snap.loreConsumedOneShots)
        ? snap.loreConsumedOneShots.filter((x): x is string => typeof x === "string")
        : Array.from(rt.getState().loreConsumedOneShots),
    });
  }

  // Scene Tension
  if (typeof snap.sceneTension === "number" && Number.isFinite(snap.sceneTension)) {
    rt.commitTx({ kind: "tension_set", value: snap.sceneTension, reason: "import_save" });
  }

  // Working Context Pins & Mutes
  if (Array.isArray(snap.workingContextPins)) {
    for (const pin of snap.workingContextPins) {
      if (pin?.id && pin.text && pin.remainingTurns > 0) {
        rt.commitTx({ kind: "working_context_pin", pin });
      }
    }
  }
  if (snap.workingContextMutes && typeof snap.workingContextMutes === "object") {
    for (const [id, turns] of Object.entries(snap.workingContextMutes)) {
      if (typeof turns === "number" && turns > 0) {
        rt.commitTx({ kind: "working_context_mute", id, turns });
      }
    }
  }

  // Co-cast & Preset
  if (Array.isArray(snap.activeCharacters) && snap.activeCharacters.length > 0) {
    const cleanCast = snap.activeCharacters.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
    if (cleanCast.length > 0) rt.commitTx({ kind: "cast_set", slugs: cleanCast });
  }
  if (snap.presetId !== undefined) {
    rt.commitTx({ kind: "preset_set", presetId: snap.presetId });
  }

  // Style / UX / Engine Config Patch
  const cfgPatch: Extract<RpTxEntry, { kind: "config_patch" }> = { kind: "config_patch" };
  let hasCfgPatch = false;
  if (snap.responseLength === "concise" || snap.responseLength === "standard" || snap.responseLength === "novel") {
    cfgPatch.responseLength = snap.responseLength;
    hasCfgPatch = true;
  }
  if (snap.narrativePov === "auto" || snap.narrativePov === "second" || snap.narrativePov === "third" || snap.narrativePov === "first_char") {
    cfgPatch.narrativePov = snap.narrativePov;
    hasCfgPatch = true;
  }
  if (Array.isArray(snap.bannedPhrases)) {
    cfgPatch.bannedPhrases = snap.bannedPhrases.filter((x): x is string => typeof x === "string");
    hasCfgPatch = true;
  }
  if (typeof snap.cyoaChoices === "boolean") {
    cfgPatch.cyoaChoices = snap.cyoaChoices;
    hasCfgPatch = true;
  }
  if (typeof snap.innerMonologue === "boolean") {
    cfgPatch.innerMonologue = snap.innerMonologue;
    hasCfgPatch = true;
  }
  if (snap.hudMode === "minimal" || snap.hudMode === "full" || snap.hudMode === "off") {
    cfgPatch.hudMode = snap.hudMode;
    hasCfgPatch = true;
  }
  if (snap.settlementMode === "off" || snap.settlementMode === "tool-assisted" || snap.settlementMode === "full-tools" || snap.settlementMode === "sidecar-light") {
    cfgPatch.settlementMode = snap.settlementMode;
    hasCfgPatch = true;
  }
  if (snap.sidecarModel !== undefined) {
    cfgPatch.sidecarModel = snap.sidecarModel || null;
    hasCfgPatch = true;
  }
  if (typeof (snap as Record<string, unknown>).loreTokenBudget === "number") {
    cfgPatch.loreTokenBudget = Number((snap as Record<string, unknown>).loreTokenBudget);
    hasCfgPatch = true;
  }
  if (typeof (snap as Record<string, unknown>).rawPassthrough === "boolean") {
    cfgPatch.rawPassthrough = Boolean((snap as Record<string, unknown>).rawPassthrough);
    hasCfgPatch = true;
  }
  if (typeof (snap as Record<string, unknown>).applyPresetSampling === "boolean") {
    cfgPatch.applyPresetSampling = Boolean((snap as Record<string, unknown>).applyPresetSampling);
    hasCfgPatch = true;
  }
  if (hasCfgPatch) {
    rt.commitTx(cfgPatch);
    if (cfgPatch.settlementMode !== undefined) {
      rt.activateRpTools();
    }
  }
  if (typeof snap.turn === "number" && Number.isFinite(snap.turn) && snap.turn > 0) {
    rt.commitTx({
      kind: "state_checkpoint",
      turn: Math.floor(snap.turn),
      day: typeof snap.day === "number" ? Math.floor(snap.day) : rt.getState().day,
      location: typeof snap.location === "string" ? snap.location : rt.getState().location,
      era: typeof snap.era === "string" ? snap.era : rt.getState().era,
      worldTimeLabel: typeof snap.worldTimeLabel === "string" ? snap.worldTimeLabel : rt.getState().worldTimeLabel,
      presentNpcs: Array.isArray(snap.presentNpcs) ? snap.presentNpcs.filter((x): x is string => typeof x === "string") : [],
      flags: {},
      stats: {},
    });
  }

  rt.reloadRuntime(ctx);
  rt.refreshHud(ctx);
  ctx.ui.notify(`📂 已导入世界存档：${path.basename(targetPath)}`, "info");
}
