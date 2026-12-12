/**
 * pi-rp-engine v3 — Official Pi Coding Agent (1.6.1+) Zero-Dependency Roleplay Extension.
 *
 * Strict Lifecycle & Architectural Guarantees:
 *  1. 100% Session-Only Binding: RP mode lives EXCLUSIVELY in a session that has explicitly
 *     executed `/rp load` or `/rp import -> 立即开启`. Never auto-activates other sessions.
 *  2. Total Clean Exit: `/rp exit` / `/rp off` / `Alt+Shift+X` emits `unbind`, wipes every
 *     runtime buffer, restores original coding tools, clears HUD/widgets, and only resets
 *     terminal title if RP actually set it.
 *  3. KV-Cache Three-Zone Assembly + Live Context X-Ray:
 *     - Zone 1 (`before_agent_start`): byte-identical frozen prefix tracked via SHA-256 hash & streak.
 *     - Zone 2 (`messages`): strictly append-only history (non-destructive fingerprint hiding).
 *     - Zone 3 (`context`): transient tail frame with Graph-PPR Lore + Memory Books + DualMem
 *       Beliefs + FANToM Epistemic Boundaries + Condition-Gated Storylets + Inner Monologue cue.
 *  4. Official Pi SDK 1.6.1+ Full Parity:
 *     - Hooks `session_start`, `session_switch`, `session_tree` idempotently for exact branch replay.
 *     - Hooks `before_provider_request` for optional SillyTavern preset sampling parameters.
 *     - Async `session_before_compact` with real LLM Semantic MemScene compaction & deterministic fallback.
 *     - Streaming-safe `registerMarkdownTransformer` (skips `isStreaming` & `assistant-thinking`, styles `<thought>`).
 *     - Native 7-tab TUI Overlay (`ctx.ui.custom(..., { overlay: true })`) + mobile RPC fallback.
 */

import type {
  CompiledCard,
  CompiledLoreEntry,
  CompiledPreset,
  ContextXRaySnapshot,
  MemoryBookEntry,
  PiCompactionPreparation,
  PiExtensionAPI,
  PiExtensionContext,
  PiMessage,
  RpTxEntry,
  SessionRpState,
} from "./types.js";
import { createHash } from "node:crypto";
import { RP_ENTRY_TYPE, applyRpTx, computeMessageFingerprint, createInitialRpState, isUndoTx, replayBranchState } from "./engine/state-replay.js";
import { loadCompiledCard, loadCompiledPreset, loadGlobalLoreEntries, resolveCardBySlug } from "./storage/workspace-store.js";
import { recallLoreWithGraphPpr, recallMemoryBooks } from "./memory/graph-ppr.js";
import { buildEntityRegistry } from "./memory/entity-registry.js";
import { recallCardKnowledge } from "./parser/card-knowledge.js";
import { loadUiPrefs } from "./ui/file-picker.js";
import { type HistoryRecallCooldown, createTurnRecallScope } from "./memory/history-recall.js";
import { buildSemanticMemSceneCompaction, maybeBuildAutoSceneChapter } from "./memory/compaction.js";
import { extractInlineDelta, parseAndValidateInlineDelta, stripInlineDelta, stripInlineDeltaStreaming } from "./engine/inline-delta.js";
import { propagateSecretsOnScene } from "./engine/world-sim.js";
import { evaluateCausalCascades } from "./engine/causal-bus.js";
import { getActiveFacts } from "./memory/bitemporal.js";
import { evaluateNarrativeHealth } from "./engine/stagnation.js";
import { estimateTokens } from "./context/token-budget.js";
import {
  attachZone3ToMessages,
  type DepthPromptItem,
  buildZone1FrozenPrefix,
  buildZone3TransientTail,
  buildZone3TransientTailWithStats,
  computeMessagesTokens,
  computeZone1Hash,
  extractRecentMessagesText,
} from "./context/zone-builder.js";
import {
  isIntermediateToolCallMessage,
  runDeterministicTurnSettlement,
  runSidecarLightSettlement,
} from "./engine/settlement.js";
import { shouldTriggerDriftCatchup } from "./engine/drift-guard.js";
import { evaluateMacros } from "./parser/macros.js";
import { promptMatchesTrigger } from "./parser/preset.js";
import { applyDisplayRegexRules, applyPromptRegexRules, stripDisplayResiduals } from "./parser/sanitizer.js";
import { prewarmEmbeddingCache, rankWithAsyncQueryEmbedding } from "./memory/embedding.js";
import { applyConsolidationPlan, runMemoryConsolidator } from "./memory/consolidator.js";
import { RP_TOOL_NAMES, registerRpTools } from "./tools/rp-tools.js";
import { clearRpHud, renderRpHud } from "./ui/hud.js";
import { formatThoughtBlocks, registerRpMessageRenderers } from "./ui/renderers.js";
import {
  type RpRuntimeHandle,
  actionBookmarkGoto,
  actionBookmarkSave,
  actionContinue,
  actionCyclePacing,
  actionDirectorNote,
  actionExitRp,
  actionIdeas,
  actionImpersonate,
  actionQuickReplies,
  actionReroll,
  actionRewriteLast,
  actionStyleControl,
  actionSidePrompt,
  actionSkipMontage,
  actionXRay,
  bindCardToCurrentSession,
} from "./ui/actions.js";
import { makeDashboardRuntime, openPlayActionsMenu, openRpMenu, registerRpCommands } from "./ui/commands.js";
import { openCardKnowledgeInspector, openCharactersSection, openMemoryBookSection, openNotesAndPacing, openQuestBoard, openRpDashboard } from "./ui/dashboard.js";
import { registerRpShortcuts } from "./ui/shortcuts.js";

function extractMessageText(msg: PiMessage | undefined): string {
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


/** Detect DeepSeek V4 DSML / malformed XML tool-call leak that ends with stopReason="stop" and no real story prose. */
export function isMalformedToolLeakText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.length > 1500) return false;
  // Strip any leaked DSML / XML tool tags & quotes; if nothing meaningful remains, it's a pure leak!
  const stripped = trimmed
    .replace(/<[|｜]?\s*DSML\s*[|｜]?[^>]*>?/gi, "")
    .replace(/<\/?(?:function_calls|invoke|parameter|tool_call|rp_[a-z_]+)\b[^>]*>?/gi, "")
    .replace(/["'`\s<>|｜\/]+/g, "")
    .trim();
  return stripped.length === 0;
}

/** Detect reasoning-only or completely empty assistant stops (ported from dsh-tavern body-generation-failure.js). */
export function isReasoningOnlyOrEmptyStop(msg: PiMessage | undefined): boolean {
  if (!msg || msg.role !== "assistant") return false;
  if (
    msg.stopReason === "toolUse" ||
    msg.stopReason === "tool_calls" ||
    msg.stopReason === "aborted" ||
    msg.stopReason === "error"
  ) {
    return false;
  }
  if (Array.isArray(msg.content)) {
    const hasToolCall = msg.content.some((b) => b && typeof b === "object" && (b.type === "toolCall" || b.type === "tool_use"));
    if (hasToolCall) return false;
  }
  return extractMessageText(msg).trim().length === 0;
}

export const SIDECAR_READ_TOOLS = ["rp_roll_check", "rp_recall", "rp_history_recall"] as const;
export const TOOL_ASSISTED_CORE_TOOLS = [
  "rp_roll_check",
  "rp_recall",
  "rp_history_recall",
] as const;
export const FULL_RP_TOOLS = [
  "rp_roll_check",
  "rp_state_patch",
  "rp_fact_commit",
  "rp_recall",
  "rp_history_recall",
  "rp_era_advance",
  "rp_npc_deliberate",
] as const;

function hasRestrictedEpistemicFacts(state: SessionRpState): boolean {
  for (const f of state.facts.values()) {
    if (f.validUntilTurn !== null) continue;
    if (Array.isArray(f.witnessIds) && f.witnessIds.length > 0 && !f.witnessIds.includes("*")) {
      return true;
    }
  }
  return false;
}

/**
 * Unified Zero-Ghost-Tool Exposure (v10):
 * - "off": 0 tools (pure chat)
 * - "sidecar-light": lean read + dice tools (`rp_roll_check`, `rp_recall`, `rp_history_recall`)
 * - "full-tools": ALL 7 RP tools exposed directly (for strong tool-calling models without `[[RP_DELTA]]`)
 * - "tool-assisted" (DEFAULT): core read/dice tools + contextual `rp_era_advance` (stages/era),
 *   contextual `rp_npc_deliberate` (multi-NPC, extra cast, restricted epistemic secrets, mystery/ensemble),
 *   plus opt-in `rp_state_patch` & `rp_fact_commit` when `state.exposeWriteTools` is enabled.
 */
export function getDesiredRpTools(
  state: SessionRpState,
  card: CompiledCard | null,
  extraCastCount = 0,
): string[] {
  if (state.settlementMode === "off") {
    return [];
  }
  if (state.settlementMode === "sidecar-light") {
    const tools: string[] = [...SIDECAR_READ_TOOLS];
    const modules = state.modules ?? card?.worldProfile?.modules;
    if (modules?.stages || Boolean(state.era?.trim())) {
      tools.push("rp_era_advance");
    }
    const needsEpistemicDeliberation =
      state.presentNpcs.length >= 2 ||
      extraCastCount > 0 ||
      hasRestrictedEpistemicFacts(state) ||
      state.archetype === "mystery" ||
      state.archetype === "ensemble" ||
      state.beliefs.length > 0;
    if (needsEpistemicDeliberation) {
      tools.push("rp_npc_deliberate");
    }
    return tools;
  }
  if (state.settlementMode === "full-tools") {
    return [...FULL_RP_TOOLS];
  }
  const tools: string[] = [...TOOL_ASSISTED_CORE_TOOLS];
  if (state.exposeWriteTools) {
    tools.push("rp_state_patch", "rp_fact_commit");
  }
  const modules = state.modules ?? card?.worldProfile?.modules;
  if (modules?.stages || Boolean(state.era?.trim())) {
    tools.push("rp_era_advance");
  }
  const needsEpistemicDeliberation =
    state.presentNpcs.length >= 2 ||
    extraCastCount > 0 ||
    hasRestrictedEpistemicFacts(state) ||
    state.archetype === "mystery" ||
    state.archetype === "ensemble" ||
    state.beliefs.length > 0;
  if (needsEpistemicDeliberation) {
    tools.push("rp_npc_deliberate");
  }
  return tools;
}

export default function rpEngineExtension(pi: PiExtensionAPI): void {
  let state: SessionRpState = createInitialRpState();
  let activeCard: CompiledCard | null = null;
  let extraCastCards: CompiledCard[] = [];
  let activePreset: CompiledPreset | null = null;
  let activeCwd = "";
  let savedCodingTools: string[] | null = null;
  let rpTitleSet = false;
  let isOocTurn = false;
  let lastTurnWasOoc = false;
  let lastUserText = "";
  let lastAssistantText = "";
  const SIDECAR_SEGMENT_INTERVAL = 10;
  let lastSidecarSettledTurn = -1;
  let lastAutoConsolidatedTurn = 0;
  let pendingSegmentTurns: Array<{ turn: number; user: string; assistant: string }> = [];
  let activeSidecarAbort: AbortController | null = null;
  let depthAnchorMap = new Map<string, string>();
  let consecutiveMissedDeltaTurns = 0;
  let hadWriteToolCallThisTurn = false;
  let pendingDriftCatchupReason: string | null = null;
  let consecutiveLeakRecoveries = 0;
  let runtimeEpoch = 0;
  const sessionUnlockedTools = new Set<string>();
  let turnHistoryRecallScope = createTurnRecallScope();
  let historyRecallCooldowns: HistoryRecallCooldown[] = [];
  let lastToolsHash = "";
  let lastZone1Hash = "";
  let frozenZone1Key = "";
  let frozenZone1Text = "";
  let lastZone1Tokens = 0;
  let lastZone2PrefixHashes: string[] = [];
  let pendingCacheInvalidation: ContextXRaySnapshot["cacheInvalidationReason"] = "first_turn";
  let cacheHitStreak = 0;
  let lastXRay: ContextXRaySnapshot | null = null;
  let pendingLoreRuntime: {
    activatedIds: string[];
    sticky: Record<string, number>;
    cooldown: Record<string, number>;
    consumedOneShots: string[];
  } | null = null;
  let pendingCompactionBookEntry: MemoryBookEntry | null = null;
  let pendingInlineDeltaBlock: string | null = null;

  const rpToolSet = new Set<string>(RP_TOOL_NAMES);

  function computeFullMessageHash(m: PiMessage): string {
    const contentStr = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    return createHash("sha256").update(`${m.role}|${contentStr}`, "utf8").digest("hex").slice(0, 16);
  }

  function getAllActiveLoreEntries(): CompiledLoreEntry[] {
    if (!activeCard) return [];
    const list: CompiledLoreEntry[] = [];
    // Tier 2: Persona Lorebook (travels with active persona across cards)
    if (Array.isArray(state.currentPersona?.loreEntries)) {
      for (const pe of state.currentPersona.loreEntries) {
        list.push(pe.scope ? pe : { ...pe, scope: "persona" });
      }
    }
    // Tier 3: Character + Co-Cast Lorebooks
    for (const e of activeCard.loreBook.entries) {
      list.push(e.scope ? e : { ...e, scope: "character" });
    }
    for (const extra of extraCastCards) {
      for (const e of extra.loreBook.entries) {
        list.push(e.scope ? e : { ...e, scope: "character" });
      }
    }
    // Tier 4: Global Lorebooks (project + global library)
    if (activeCwd) {
      const globalEntries = loadGlobalLoreEntries(activeCwd);
      for (const ge of globalEntries) {
        list.push(ge.scope ? ge : { ...ge, scope: "global" });
      }
    }
    return list;
  }

  function resetTransientTurnBuffers(): void {
    isOocTurn = false;
    pendingInlineDeltaBlock = null;
    lastTurnWasOoc = false;
    lastUserText = "";
    lastAssistantText = "";
    lastSidecarSettledTurn = -1;
    lastAutoConsolidatedTurn = 0;
    pendingSegmentTurns = [];
    consecutiveLeakRecoveries = 0;
    turnHistoryRecallScope = createTurnRecallScope();
    historyRecallCooldowns = [];
    lastToolsHash = "";
    lastZone1Hash = "";
    lastZone1Tokens = 0;
    lastZone2PrefixHashes = [];
    pendingCacheInvalidation = "first_turn";
    cacheHitStreak = 0;
    lastXRay = null;
    pendingLoreRuntime = null;
    pendingCompactionBookEntry = null;
    depthAnchorMap = new Map<string, string>();
    consecutiveMissedDeltaTurns = 0;
    hadWriteToolCallThisTurn = false;
    pendingDriftCatchupReason = null;
  }

  function commitTx(tx: RpTxEntry, cascadeDepth = 0): void {
    const prevLocation = state.location;
    pi.appendEntry(RP_ENTRY_TYPE, tx);
    applyRpTx(state, tx);
    if (cascadeDepth >= 3 || !state.active) return;
    if (tx.kind === "bind" || tx.kind === "unbind" || tx.kind === "lore_runtime" || isUndoTx(tx)) return;
    const reg = activeCard ? buildEntityRegistry({ card: activeCard, extraCastCards, state }) : undefined;
    const derived = evaluateCausalCascades({ tx, prevLocation, state, ctx: { registry: reg, maxDepth: 3 } });
    for (const childTx of derived) {
      commitTx(childTx, cascadeDepth + 1);
    }
  }

  function activateRpTools(): void {
    const current = pi.getActiveTools();
    const desired = getDesiredRpTools(state, activeCard, extraCastCards.length);
    if (state.settlementMode === "tool-assisted") {
      for (const t of desired) {
        if (t === "rp_era_advance" || t === "rp_npc_deliberate") {
          sessionUnlockedTools.add(t);
        }
      }
      for (const t of sessionUnlockedTools) {
        if (!desired.includes(t)) desired.push(t);
      }
    } else {
      sessionUnlockedTools.clear();
    }
    const hasNonRpTools = current.some((t) => !rpToolSet.has(t));
    if (savedCodingTools === null && hasNonRpTools) {
      savedCodingTools = current.filter((t) => !rpToolSet.has(t));
    }
    const currentSorted = [...current].sort().join(",");
    const desiredSorted = [...desired].sort().join(",");
    if (currentSorted !== desiredSorted) {
      pi.setActiveTools(desired);
    }
  }

  function restoreCodingTools(): void {
    if (savedCodingTools !== null) {
      pi.setActiveTools([...savedCodingTools]);
      savedCodingTools = null;
    } else {
      const current = pi.getActiveTools();
      const filtered = current.filter((t) => !rpToolSet.has(t));
      if (filtered.length > 0) {
        if (filtered.length !== current.length) {
          pi.setActiveTools(filtered);
        }
      } else if (current.length > 0) {
        const fallback = pi.getAllTools?.().map((t) => t.name).filter((n) => !rpToolSet.has(n));
        if (fallback && fallback.length > 0) {
          pi.setActiveTools(fallback);
        } else if (filtered.length !== current.length) {
          pi.setActiveTools(filtered);
        }
      }
    }
  }

  function teardownSessionRuntime(ctx: PiExtensionContext): void {
    runtimeEpoch += 1;
    frozenZone1Key = "";
    frozenZone1Text = "";
    activeSidecarAbort?.abort();
    activeSidecarAbort = null;
    activeCwd = "";
    sessionUnlockedTools.clear();
    state = createInitialRpState();
    activeCard = null;
    extraCastCards = [];
    activePreset = null;
    resetTransientTurnBuffers();
    restoreCodingTools();
    clearRpHud(ctx);
    ctx.ui.setWorkingMessage?.(undefined);
    if (rpTitleSet) {
      ctx.ui.setTitle?.("Pi");
      rpTitleSet = false;
    }
  }

  function refreshHud(ctx?: PiExtensionContext): void {
    if (!ctx) return;
    if (state.active) {
      renderRpHud(ctx, state, activeCard, lastXRay);
    } else {
      clearRpHud(ctx);
    }
  }

  /**
   * Reconstruct RP state strictly from THIS session's branch (`ctx.sessionManager.getBranch()`).
   * NEVER reads project-level auto-bind config: dormant sessions remain 100% pure coding sessions.
   */
  function reloadRuntime(ctx: PiExtensionContext): void {
    if (ctx?.cwd) activeCwd = ctx.cwd;
    runtimeEpoch += 1;
    sessionUnlockedTools.clear();
    const branch = ctx.sessionManager.getBranch();
    state = replayBranchState(branch);
    resetTransientTurnBuffers();

    if (!state.active || !state.cardSlug) {
      activeCard = null;
      extraCastCards = [];
      activePreset = null;
      restoreCodingTools();
      clearRpHud(ctx);
      if (rpTitleSet) {
        ctx.ui.setTitle?.("Pi");
        rpTitleSet = false;
      }
      return;
    }

    // Load primary card from recorded worldDir or fallback lookup
    let card: CompiledCard | null = null;
    if (state.worldDir) {
      card = loadCompiledCard(state.worldDir, state.cardSlug);
    }
    if (!card) {
      const resolved = resolveCardBySlug(ctx.cwd, state.cardSlug, state.cardSource ?? undefined);
      if (resolved) {
        card = resolved.card;
        state.worldDir = resolved.baseDir;
        state.cardSource = resolved.source;
      }
    }
    activeCard = card;

    if (!activeCard) {
      const missingSlug = state.cardSlug;
      activeCard = null;
      extraCastCards = [];
      activePreset = null;
      state.active = false;
      restoreCodingTools();
      clearRpHud(ctx);
      ctx?.ui?.notify?.(`无法加载角色卡「${missingSlug}」，已自动退回普通编程会话。`, "warning");
      return;
    }

    // Load extra co-cast cards
    extraCastCards = [];
    for (const slug of state.activeCharacters) {
      if (slug === state.cardSlug) continue;
      const co = resolveCardBySlug(ctx.cwd, slug);
      if (co) extraCastCards.push(co.card);
    }

    // Load preset if bound
    activePreset = state.presetId ? loadCompiledPreset(ctx.cwd, state.presetId) : null;

    activateRpTools();
    const prewarmCfg = loadUiPrefs().embeddingConfig;
    if (prewarmCfg?.enabled) {
      const toPrewarm: string[] = [];
      for (const e of getAllActiveLoreEntries().slice(0, 1024)) {
        toPrewarm.push(`${e.title}: ${e.content.slice(0, 1200)}`);
      }
      if (activeCard.knowledgeIndex?.dualTrackActive) {
        for (const p of activeCard.knowledgeIndex.passages.slice(0, 1024)) {
          toPrewarm.push(`${p.contextualPrefix}\n${p.text.slice(0, 1200)}`);
        }
      }
      if (toPrewarm.length > 0) prewarmEmbeddingCache(prewarmCfg, toPrewarm);
    }
    ctx.ui.setTitle?.(`◆ ${activeCard.identity.name} · Pi RP`);
    pi.setSessionName?.(`◆ ${activeCard.identity.name} · RP`);
    rpTitleSet = true;
    renderRpHud(ctx, state, activeCard, lastXRay);
  }

  async function retrySidecarSettlement(ctx: PiExtensionContext): Promise<number> {
    if (!state.active || !activeCard || state.settlementMode !== "sidecar-light") return 0;
    let userText = lastUserText;
    let assistantText = lastAssistantText;
    if (!assistantText.trim()) {
      const branch = ctx?.sessionManager?.getBranch?.() ?? [];
      for (let i = branch.length - 1; i >= 0; i--) {
        const e = branch[i]!;
        if (e.type === "message" && e.message) {
          if (!assistantText && e.message.role === "assistant") {
            assistantText = extractMessageText(e.message);
          } else if (assistantText && !userText && e.message.role === "user") {
            userText = extractMessageText(e.message);
            break;
          }
        }
      }
    }
    if (!assistantText.trim()) return 0;
    const startEpoch = runtimeEpoch;
    try {
      const sidecarRegistry = activeCard ? buildEntityRegistry({ card: activeCard, extraCastCards, state }) : undefined;
      const sidecarOpts = {
        pi,
        ctx,
        state,
        commitTx,
        registry: sidecarRegistry,
        getState: () => state,
        isStale: () => runtimeEpoch !== startEpoch,
        lastUserText: userText,
        lastAssistantText: assistantText,
      };
      const committed = await runSidecarLightSettlement(sidecarOpts);
      if (runtimeEpoch !== startEpoch) return 0;
      lastSidecarSettledTurn = state.turn;
      const sidecarStatus = (state as SessionRpState & { lastSidecarStatus?: unknown }).lastSidecarStatus;
      if (lastXRay && sidecarStatus !== undefined) {
        (lastXRay as ContextXRaySnapshot & { lastSidecarStatus?: unknown }).lastSidecarStatus = sidecarStatus;
      }
      renderRpHud(ctx, state, activeCard, lastXRay);
      return committed;
    } catch {
      return 0;
    }
  }

  const runtime: RpRuntimeHandle & { retrySidecarSettlement?: (ctx: PiExtensionContext) => Promise<number> } = {
    pi,
    getState: () => state,
    getCard: () => activeCard,
    getExtraCastCards: () => extraCastCards,
    getPreset: () => activePreset,
    getLastXRay: () => lastXRay,
    getAllActiveLoreEntries,
    commitTx,
    reloadRuntime,
    refreshHud,
    activateRpTools,
    restoreCodingTools,
    markNextTurnOoc: () => {
      isOocTurn = true;
    },
    teardownSessionRuntime,
    retrySidecarSettlement,
  };

  // Register tools (defaultActive: false -> 0 tokens in coding sessions)
  const toolRuntime = {
    getState: () => state,
    getCard: () => activeCard,
    getExtraCastCards: () => extraCastCards,
    getAllActiveLoreEntries,
    commitTx,
    refreshHud,
    getHistoryRecallScope: () => turnHistoryRecallScope,
    getHistoryRecallCooldowns: () => historyRecallCooldowns,
    setHistoryRecallCooldowns: (next: HistoryRecallCooldown[]) => {
      historyRecallCooldowns = next;
    },
  };
  registerRpTools(pi, toolRuntime);

  // Register custom editorial TUI message renderers
  registerRpMessageRenderers(pi);

  // Register `/rp` command palette & subcommands
  registerRpCommands(pi, runtime);

  // Register optional CLI flag `pi --rp-card <slug>` for direct single-session launch
  pi.registerFlag?.("rp-card", {
    type: "string",
    description: "Bind a compiled character card slug immediately in this session",
  });
  pi.registerFlag?.("rp-preset", {
    type: "string",
    description: "Apply a compiled SillyTavern preset ID in this RP session",
  });

  // Register 14 zero-duplication, mobile-first shortcuts
  registerRpShortcuts(pi, {
    isActive: () => state.active,
    openMenu: (ctx) => openRpMenu(runtime, ctx),
    openDashboard: (ctx) => openRpDashboard(makeDashboardRuntime(runtime), ctx),
    quickReplies: (ctx) => actionQuickReplies(runtime, ctx, ""),
    openPlayActions: (ctx) => openPlayActionsMenu(runtime, ctx),
    openQuestBoard: (ctx) => openQuestBoard(makeDashboardRuntime(runtime), ctx),
    openCharacters: (ctx) => openCharactersSection(makeDashboardRuntime(runtime), ctx),
    openMemory: async (ctx) => { await openMemoryBookSection(makeDashboardRuntime(runtime), ctx); },
    openDirector: async (ctx) => { await openNotesAndPacing(makeDashboardRuntime(runtime), ctx); },
    openXRay: (ctx) => actionXRay(runtime, ctx),
    openKnowledge: (ctx) => openCardKnowledgeInspector(makeDashboardRuntime(runtime), ctx),
    impersonate: (ctx) => actionImpersonate(runtime, ctx, ""),
    sidePrompt: (ctx) => actionSidePrompt(runtime, ctx, ""),
    rerollLast: (ctx) => actionReroll(runtime, ctx, ""),
    rewriteLast: (ctx) => actionRewriteLast(runtime, ctx, ""),
    continueStory: (ctx) => actionContinue(runtime, ctx),
    actionIdeas: (ctx) => actionIdeas(runtime, ctx),
    directorNote: (ctx) => actionDirectorNote(runtime, ctx, ""),
    cyclePacing: (ctx) => actionCyclePacing(runtime, ctx),
    styleControl: (ctx) => actionStyleControl(runtime, ctx, ""),
    skipTime: (ctx) => actionSkipMontage(runtime, ctx, ""),
    saveBookmark: (ctx) => actionBookmarkSave(runtime, ctx, ""),
    gotoBookmark: (ctx) => actionBookmarkGoto(runtime, ctx, ""),
    exitRp: (ctx) => actionExitRp(runtime, ctx, true),
  });

  // Display-only Markdown cleanup + <thought> inner monologue styling + SillyTavern AI_OUTPUT regex rules
  // Strictly skips streaming chunks & assistant-thinking blocks to avoid flicker or partial-tag corruption!
  if (typeof pi.registerMarkdownTransformer === "function") {
    pi.registerMarkdownTransformer(
      (markdown: string, mdCtx?: { messageType?: string; isStreaming?: boolean }) => {
        if (!state.active || !activeCard) return markdown;
        if (mdCtx?.messageType === "assistant-thinking") return markdown;
        const deltaHidden = stripInlineDeltaStreaming(markdown);
        if (mdCtx?.isStreaming) return deltaHidden;
        let out = deltaHidden;
        if (!state.rawPassthrough) {
          out = stripDisplayResiduals(out);
        }
        out = formatThoughtBlocks(out);
        const combinedDisplayRules = [
          ...activeCard.displayRegexRules,
          ...(activePreset?.displayRegexRules ?? []),
        ];
        if (combinedDisplayRules.length > 0) {
          out = applyDisplayRegexRules(out, combinedDisplayRules, {
            charName: activeCard.identity.nickname || activeCard.identity.name,
            userName: state.currentPersona.name,
          });
        }
        return out;
      },
      { messageTypes: ["assistant", "custom"] },
    );
  }

  // -------------------------------------------------------------------------
  // Official Pi SDK Lifecycle Event Hooks
  // -------------------------------------------------------------------------

  pi.on("session_start", async (event, ctx) => {
    reloadRuntime(ctx);
    // Optional explicit CLI flag `--rp-card <slug>` on fresh startup only (never auto-binds otherwise)
    if (!state.active && event?.reason === "startup" && typeof pi.getFlag === "function") {
      const flagSlug = pi.getFlag("rp-card");
      if (typeof flagSlug === "string" && flagSlug.trim()) {
        const resolved = resolveCardBySlug(ctx.cwd, flagSlug.trim());
        if (resolved) {
          const startEpoch = runtimeEpoch;
          const flagPresetRaw = pi.getFlag("rp-preset");
          const flagPresetId = typeof flagPresetRaw === "string" && flagPresetRaw.trim() ? flagPresetRaw.trim() : undefined;
          await bindCardToCurrentSession(runtime, ctx, {
            card: resolved.card,
            source: resolved.source,
            baseDir: resolved.baseDir,
            presetId: flagPresetId,
          });
          if (runtimeEpoch === startEpoch) rpTitleSet = true;
        }
      }
    }
  });

  // Pi SDK pre-switch / pre-fork hygiene: abort in-flight sidecar immediately before branch changes
  pi.on("session_before_switch", () => {
    runtimeEpoch++;
    activeSidecarAbort?.abort();
    activeSidecarAbort = null;
  });

  pi.on("session_before_fork", () => {
    runtimeEpoch++;
    activeSidecarAbort?.abort();
    activeSidecarAbort = null;
  });

  // Compatibility hook for Pi builds that emit `session_switch` separately from `session_start`
  pi.on("session_switch", (_event, ctx) => {
    reloadRuntime(ctx);
  });

  pi.on("session_before_tree", () => {
    runtimeEpoch++;
    activeSidecarAbort?.abort();
    activeSidecarAbort = null;
  });

  pi.on("session_tree", (_event, ctx) => {
    reloadRuntime(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
    if (!state.active || !activeCard) return;
    pendingCacheInvalidation = "tools_changed";
    refreshHud(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    teardownSessionRuntime(ctx);
  });

  // Zero-friction inline OOC shorthand: `((...))` or `（（...））` automatically marks OOC turn without advancing story/clock
  pi.on("input", (event) => {
    if (!state.active || !activeCard) return { action: "continue" };
    const raw = typeof event?.text === "string" ? event.text.trim() : "";
    const oocMatch = /^(?:\(\(([\s\S]+?)\)\)|（（([\s\S]+?)））)$/.exec(raw);
    if (oocMatch) {
      const inner = (oocMatch[1] ?? oocMatch[2] ?? "").trim();
      if (inner) {
        const sb = (event as { streamingBehavior?: string } | undefined)?.streamingBehavior;
        if (sb !== "followUp" && sb !== "steer") {
          isOocTurn = true;
        }
        return {
          action: "transform",
          text: `[OOC - Meta/Director Discussion; do NOT advance story prose. Answer accurately using full context/tools; Do not call write tools during OOC discussion; if the user wants to adjust state, tell them what should change or direct them to the World Panel.]\n${inner}`,
        };
      }
    }
    return { action: "continue" };
  });

  // Zone 1 Frozen Prefix (KV-Cache 100% byte-identical across turns, fingerprinted via SHA-256)
  pi.on("before_agent_start", (event) => {
    if (!state.active || !activeCard) return;
    turnHistoryRecallScope = createTurnRecallScope();
    pendingInlineDeltaBlock = null;
    pendingLoreRuntime = null;

    if (typeof event?.prompt === "string") {
      lastUserText = event.prompt;
      const trimmedPrompt = event.prompt.trim();
      if (/^(?:\(\([\s\S]+?\)\)|（（[\s\S]+?））|\[OOC\b)/i.test(trimmedPrompt)) {
        isOocTurn = true;
      }
    }

    activateRpTools();
    const initialPersona = state.initialPersona ?? state.currentPersona;
    const activeToolNames = pi.getActiveTools();
    const zone1Options = {
      card: activeCard,
      extraCastCards,
      preset: activePreset,
      initialPersona,
      activeToolNames,
      loreOverrides: state.loreOverrides,
      inlineDeltaEnabled: state.settlementMode === "tool-assisted",
      archetype: state.archetype || activeCard.worldProfile?.archetype || "companion",
    };
    const activeToolsSorted = [...pi.getActiveTools()].sort().join(",");
    const toolsHash = createHash("sha256").update(activeToolsSorted, "utf8").digest("hex").slice(0, 12);
    const z1Key = `${activeCard.slug}|${activePreset?.id ?? ""}|${toolsHash}|${state.settlementMode}|${Boolean(activeCard.forceFullZone1)}`;
    let zone1: string;
    if (frozenZone1Key === z1Key && frozenZone1Text) {
      zone1 = frozenZone1Text;
    } else {
      zone1 = buildZone1FrozenPrefix(zone1Options);
      frozenZone1Key = z1Key;
      frozenZone1Text = zone1;
    }

    const hash = computeZone1Hash(zone1);
    lastZone1Tokens = estimateTokens(zone1);

    if (!lastZone1Hash) {
      pendingCacheInvalidation = "first_turn";
    } else if (toolsHash !== lastToolsHash) {
      pendingCacheInvalidation = "tools_changed";
    } else if (hash !== lastZone1Hash) {
      pendingCacheInvalidation = "zone1_changed";
    } else {
      pendingCacheInvalidation = "prefix_hit";
    }
    lastToolsHash = toolsHash;
    lastZone1Hash = hash;

    return { systemPrompt: zone1 };
  });

  // Zone 3 Transient Tail Injection + Non-destructive floor hiding + True 3-Layer KV-Cache X-Ray
  pi.on("context", async (event) => {
    if (!state.active || !activeCard) return;
    const messages: PiMessage[] = Array.isArray(event?.messages) ? event.messages : [];
    if (messages.length === 0) return;

    const ctxEpoch = runtimeEpoch;
    const visibleMessages = messages.filter((m) => {
      const entryId = typeof m.entryId === "string" ? m.entryId : typeof m.id === "string" ? m.id : "";
      if (entryId && state.hiddenEntryIds.has(entryId)) return false;
      const details = m.details as { readerOnly?: boolean; kind?: string } | undefined;
      if (details?.readerOnly === true) return false;
      if (m.customType === "rp:event" && (details?.kind === "recap" || details?.kind === "xray" || details?.kind === "interlude")) {
        return false;
      }
      if (state.hiddenFingerprints.size > 0) {
        const fp = computeMessageFingerprint(m);
        if (state.hiddenFingerprints.has(fp)) return false;
      }
      return true;
    });

    const scanDepth = activeCard.loreBook.scanDepth || 4;
    const recentText = extractRecentMessagesText(visibleMessages, scanDepth);
    const allLoreEntries = getAllActiveLoreEntries();
    const registry = buildEntityRegistry({ card: activeCard, extraCastCards, state });
    const embeddingConfig = loadUiPrefs().embeddingConfig;
    const cardDefaultBudget = activeCard.loreBook.tokenBudget || 4000;
    const totalLoreBudget = state.loreBudgetUserSet
      ? state.loreTokenBudget
      : Math.max(state.loreTokenBudget, cardDefaultBudget);
    const hasMemoryBooks = state.memoryBooks.size > 0;
    const memoryBookBudget = hasMemoryBooks ? Math.min(4000, Math.floor(totalLoreBudget * 0.25)) : 0;
    const isDualTrackCard = Boolean(activeCard.knowledgeIndex?.dualTrackActive && !activeCard.forceFullZone1);
    const cardKbBudget = isDualTrackCard ? Math.min(12000, Math.floor(Math.max(totalLoreBudget, 12000) * 0.55)) : 0;
    const loreBudget = Math.max(600, totalLoreBudget - memoryBookBudget - (isDualTrackCard ? Math.floor(cardKbBudget * 0.5) : 0));

    // Pi SDK async context hook: timeout-bounded (280ms) live semantic query embedding when enabled!
    let loreSemanticScores: Map<string, number> | undefined;
    let cardSemanticScores: Map<string, number> | undefined;
    if (embeddingConfig?.enabled && recentText.trim()) {
      const recentQuery = extractRecentMessagesText(visibleMessages, 2);
      const [loreSemHits, cardSemHits] = await Promise.all([
        allLoreEntries.length > 0
          ? rankWithAsyncQueryEmbedding(
              embeddingConfig,
              recentQuery,
              allLoreEntries.slice(0, 1024).map((e) => `${e.title}: ${e.content.slice(0, 1200)}`),
              { minSimilarity: 0.32, timeoutMs: 280 },
            )
          : Promise.resolve(null),
        isDualTrackCard && activeCard.knowledgeIndex
          ? rankWithAsyncQueryEmbedding(
              embeddingConfig,
              recentQuery,
              activeCard.knowledgeIndex.passages.slice(0, 1024).map((p) => `${p.contextualPrefix}\n${p.text.slice(0, 1200)}`),
              { minSimilarity: 0.32, timeoutMs: 280 },
            )
          : Promise.resolve(null),
      ]);
      if (loreSemHits && loreSemHits.length > 0) {
        loreSemanticScores = new Map();
        for (const h of loreSemHits.slice(0, 16)) {
          const entry = allLoreEntries[h.index];
          if (entry) loreSemanticScores.set(entry.id, h.similarity);
        }
      }
      if (runtimeEpoch !== ctxEpoch || !state.active || !activeCard) return;
      if (cardSemHits && cardSemHits.length > 0 && activeCard.knowledgeIndex) {
        cardSemanticScores = new Map();
        for (const h of cardSemHits.slice(0, 16)) {
          const p = activeCard.knowledgeIndex.passages[h.index];
          if (p) cardSemanticScores.set(p.id, h.similarity);
        }
      }
    }
    if (runtimeEpoch !== ctxEpoch || !state.active || !activeCard) return;

    const recall = recallLoreWithGraphPpr({
      entries: allLoreEntries,
      state,
      recentText,
      messages,
      defaultScanDepth: scanDepth,
      tokenBudget: loreBudget,
      registry,
      embeddingConfig,
      precomputedSemanticScores: loreSemanticScores,
      cardKnowledgeIndex: activeCard.knowledgeIndex,
    });

    const cardKbRecall = isDualTrackCard
      ? recallCardKnowledge({
          knowledgeIndex: activeCard.knowledgeIndex,
          queryText: recentText,
          registry,
          tokenBudget: cardKbBudget,
          maxPassages: 10,
          mutedIds: state.workingContextMutes,
          semanticScores: cardSemanticScores,
        })
      : { passages: [], traces: [], usedTokens: 0 };

    const memBookRecall = hasMemoryBooks
      ? recallMemoryBooks(state, recentText, 6, memoryBookBudget, registry)
      : { chapters: [], traces: [] };
    const memBookTokens = memBookRecall.traces.reduce((acc, t) => acc + t.tokens, 0);

    pendingLoreRuntime = {
      activatedIds: recall.activatedIds,
      sticky: recall.nextSticky,
      cooldown: recall.nextCooldown,
      consumedOneShots: recall.nextConsumedOneShots,
    };

    // Extract last user & char messages from visible (non-hidden) messages for SillyTavern {{lastUserMessage}} / {{lastCharMessage}}
    // Recognizes assistant replies, `rp:greeting`, and `rp:rewrite`!
    let lastUserMsg = "";
    let lastCharMsg = "";
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      const m = visibleMessages[i]!;
      if (!lastUserMsg && m.role === "user") lastUserMsg = extractMessageText(m);
      if (
        !lastCharMsg &&
        (m.role === "assistant" || m.customType === "rp:greeting" || m.customType === "rp:rewrite")
      ) {
        lastCharMsg = extractMessageText(m);
      }
      if (lastUserMsg && lastCharMsg) break;
    }

    // Genuine lexical repetition & world-state stagnation analysis (zero extra LLM cost!)
    const properNouns = [
      activeCard.identity.name,
      ...(activeCard.identity.aliases ?? []),
      ...extraCastCards.map((c) => c.identity.name),
    ];
    const narrativeHealth = evaluateNarrativeHealth(state, visibleMessages, properNouns);

    const zone3TailOpts = {
      card: activeCard,
      extraCastCards,
      state,
      preset: activePreset,
      excludeDepthInjected: state.trueDepthInjection !== false && Boolean(activePreset?.zone3Prompts.some((p) => p.isDepthInjection && p.depth > 0)),
      allLoreEntries,
      recalledLore: recall.selected,
      recalledCardPassages: cardKbRecall.passages,
      recalledMemoryBooks: memBookRecall.chapters,
      budgetDroppedLore: recall.budgetDropped,
      recentText,
      lastUserMessage: lastUserMsg,
      lastCharMessage: lastCharMsg,
      narrativeHealth,
      registry,
    };
    const { text: zone3, stats: zone3Stats } = buildZone3TransientTailWithStats(zone3TailOpts);

    const userPromptRules = [
      ...(activeCard.promptRegexRules ?? []),
      ...(activePreset?.promptRegexRules ?? []),
    ];
    const promptMacroCtx = {
      charName: activeCard.identity.nickname || activeCard.identity.name,
      userName: state.currentPersona.name,
    };
    const cleanedMessages: PiMessage[] = messages.map((m) => {
      if (m.role === "user" && userPromptRules.length > 0) {
        if (typeof m.content === "string") {
          const transformed = applyPromptRegexRules(m.content, userPromptRules, 1, promptMacroCtx);
          return transformed === m.content ? m : { ...m, content: transformed };
        }
        return m;
      }
      if (m.role !== "assistant") return m;
      if (typeof m.content === "string") {
        const stripped = stripInlineDelta(m.content);
        return stripped === m.content ? m : { ...m, content: stripped };
      }
      if (Array.isArray(m.content)) {
        let changed = false;
        const blocks = m.content.map((b) => {
          if (b && b.type === "text" && typeof b.text === "string") {
            const s = stripInlineDelta(b.text);
            if (s !== b.text) {
              changed = true;
              return { ...b, text: s };
            }
          }
          return b;
        });
        return changed ? { ...m, content: blocks } : m;
      }
      return m;
    });
    const depthPrompts: DepthPromptItem[] =
      state.trueDepthInjection !== false && activePreset
        ? activePreset.zone3Prompts
            .filter((p) => p.isDepthInjection && p.depth > 0 && promptMatchesTrigger(p, "normal"))
            .map((p) => ({
              id: `${activePreset!.id}:${p.identifier}`,
              depth: p.depth,
              role: p.role,
              content: evaluateMacros(p.content, promptMacroCtx).trim(),
            }))
            .filter((p) => p.content.length > 0)
        : [];
    const prefillText = activePreset?.postProcessing?.assistantPrefill
      ? evaluateMacros(activePreset.postProcessing.assistantPrefill, promptMacroCtx).trim()
      : undefined;
    const outMessages = attachZone3ToMessages(
      cleanedMessages,
      zone3,
      state.hiddenEntryIds,
      state.hiddenFingerprints,
      {
        depthPrompts,
        anchorMap: depthAnchorMap,
        squashSystemMessages: activePreset?.postProcessing?.squashPrompts === true,
        assistantPrefill: prefillText,
      },
    );

    // True 3-Layer KV-Cache Prefix Continuity Check (Tools + Zone 1 + Zone 2 prefix messages[0..n-2])
    const currentToolsHash = createHash("sha256")
      .update([...pi.getActiveTools()].sort().join(","), "utf8")
      .digest("hex")
      .slice(0, 12);
    const currentPrefixHashes = outMessages.slice(0, Math.max(0, outMessages.length - 1)).map(computeFullMessageHash);
    let zone2PrefixMatch = true;
    if (lastZone2PrefixHashes.length > 0) {
      if (currentPrefixHashes.length < lastZone2PrefixHashes.length) {
        zone2PrefixMatch = false;
      } else {
        for (let i = 0; i < lastZone2PrefixHashes.length; i++) {
          if (currentPrefixHashes[i] !== lastZone2PrefixHashes[i]) {
            zone2PrefixMatch = false;
            break;
          }
        }
      }
    }

    let invalidationReason: ContextXRaySnapshot["cacheInvalidationReason"] = pendingCacheInvalidation;
    if (invalidationReason === "prefix_hit" && lastToolsHash && currentToolsHash !== lastToolsHash) {
      invalidationReason = "tools_changed";
    } else if (invalidationReason === "prefix_hit" && !zone2PrefixMatch) {
      invalidationReason = "history_mutated";
    }
    if (invalidationReason === "prefix_hit") {
      cacheHitStreak += 1;
    } else {
      cacheHitStreak = 1;
    }
    lastToolsHash = currentToolsHash;
    lastZone2PrefixHashes = currentPrefixHashes;
    // If multiple context calls fire inside the same turn (tool-call loop), next step inherits prefix_hit unless mutated!
    pendingCacheInvalidation = "prefix_hit";

    // Record live Context X-Ray snapshot from exact structured Zone 3 stats (zero fragile regex parsing!)
    const knownFactCount = zone3Stats.knownFactCount;
    const blindSpotCount = zone3Stats.blindSpotCount;
    const activeFactCount = knownFactCount + blindSpotCount;
    const activeStoryletTitles = zone3Stats.activeStoryletTitles;

    const zone3Tokens = estimateTokens(zone3);
    const zone2Tokens = Math.max(0, computeMessagesTokens(outMessages) - zone3Tokens);

    const sidecarStatus = (state as SessionRpState & { lastSidecarStatus?: unknown }).lastSidecarStatus;
    const nextXRay: ContextXRaySnapshot & { lastSidecarStatus?: unknown } = {
      turn: state.turn,
      timestamp: Date.now(),
      toolsHash: currentToolsHash,
      zone1Hash: lastZone1Hash || "pending",
      zone2PrefixMatch,
      cacheInvalidationReason: invalidationReason,
      cacheHitStreak,
      zone1Tokens: lastZone1Tokens,
      zone2Tokens,
      zone3Tokens,
      loreTokens: recall.usedTokens + cardKbRecall.usedTokens + memBookTokens + zone3Stats.zone3ConstLoreTokens,
      loreBudget: totalLoreBudget,
      recalled: [...recall.traces, ...cardKbRecall.traces, ...memBookRecall.traces],
      aliasExpansions: recall.aliasExpansions,
      zone3ConstLoreTokens: zone3Stats.zone3ConstLoreTokens,
      gatedOut: recall.gatedOut,
      budgetDropped: recall.budgetDropped,
      activeFactCount,
      blindSpotCount,
      activeStoryletTitles,
      hiddenFloorCount: state.hiddenEntryIds.size,
      repetitionScore: narrativeHealth.repetitionScore,
      stagnantTurns: narrativeHealth.stagnantTurns,
      ...(sidecarStatus !== undefined ? { lastSidecarStatus: sidecarStatus } : {}),
    };
    lastXRay = nextXRay;

    return { messages: outMessages };
  });

  // Official Pi SDK `before_provider_request`: optionally apply SillyTavern preset sampling parameters (provider-aware)
  pi.on("before_provider_request", (event, ctx) => {
    if (!state.active || !state.applyPresetSampling || !activePreset) return;
    const payload = event?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;

    const s = activePreset.sampling;
    const next = { ...(payload as Record<string, unknown>) };
    const modelObj = (ctx?.model && typeof ctx.model === "object" ? ctx.model : undefined) as
      | { api?: string; provider?: string }
      | undefined;
    const api = typeof modelObj?.api === "string" ? modelObj.api.toLowerCase() : "";
    const provider = typeof modelObj?.provider === "string" ? modelObj.provider.toLowerCase() : "";
    const modelId = typeof (modelObj as { id?: string } | undefined)?.id === "string" ? String((modelObj as { id?: string }).id) : "";
    const isThinkingModel = Boolean(
      next.thinking ||
      next.reasoning ||
      next.reasoning_effort ||
      /reasoner|thinking|r1|r2|o1|o3|o4|gpt-5|gpt-6|claude-4|claude-5|opus|sonnet-4|sonnet-5|fable|mythos|gemini-2\.5|gemini-3|gemini-4|deepseek-v4/i.test(modelId),
    );
    const safeMaxTokens = (rawMax: number, minFloor = 4096) => (isThinkingModel ? Math.max(minFloor, rawMax) : rawMax);

    let mutated = false;

    if (api.includes("google") || provider === "google" || provider.startsWith("google-")) {
      const existingCfg =
        next.generationConfig && typeof next.generationConfig === "object" && !Array.isArray(next.generationConfig)
          ? { ...(next.generationConfig as Record<string, unknown>) }
          : {};
      const thinkingCfg = existingCfg.thinkingConfig as { thinkingBudget?: number } | undefined;
      const geminiThinking = Boolean(thinkingCfg) || /gemini-(?:2\.5|3|4)/i.test(modelId);
      let cfgMutated = false;
      if (!geminiThinking) {
        if (typeof s.temperature === "number" && Number.isFinite(s.temperature)) {
          existingCfg.temperature = s.temperature;
          cfgMutated = true;
        }
        if (typeof s.topP === "number" && Number.isFinite(s.topP)) {
          existingCfg.topP = s.topP;
          cfgMutated = true;
        }
        if (typeof s.topK === "number" && Number.isFinite(s.topK) && s.topK > 0) {
          existingCfg.topK = Math.trunc(s.topK);
          cfgMutated = true;
        }
      }
      if (typeof s.maxTokens === "number" && Number.isFinite(s.maxTokens) && s.maxTokens > 0) {
        const budget = typeof thinkingCfg?.thinkingBudget === "number" && thinkingCfg.thinkingBudget > 0 ? thinkingCfg.thinkingBudget : 0;
        existingCfg.maxOutputTokens = safeMaxTokens(s.maxTokens, Math.max(4096, budget + 2048));
        cfgMutated = true;
      }
      if (Array.isArray(s.stopStrings) && s.stopStrings.length > 0) {
        existingCfg.stopSequences = s.stopStrings.slice(0, 5);
        cfgMutated = true;
      }
      if (typeof s.seed === "number" && Number.isFinite(s.seed) && s.seed >= 0) {
        existingCfg.seed = Math.trunc(s.seed);
        cfgMutated = true;
      }
      if (cfgMutated) {
        next.generationConfig = existingCfg;
        mutated = true;
      }
      return mutated ? next : undefined;
    }

    if (api === "anthropic-messages" || api.includes("anthropic") || provider === "anthropic") {
      const thinkingObj = next.thinking && typeof next.thinking === "object" ? (next.thinking as { type?: string; budget_tokens?: number }) : undefined;
      const anthropicThinking = Boolean(thinkingObj && thinkingObj.type !== "disabled") || /claude-(?:4\.[789]|5)|fable|mythos/i.test(modelId);
      if (!anthropicThinking) {
        if (typeof s.temperature === "number" && Number.isFinite(s.temperature)) {
          next.temperature = s.temperature;
          delete next.top_p;
          mutated = true;
        } else if (typeof s.topP === "number" && Number.isFinite(s.topP)) {
          next.top_p = s.topP;
          mutated = true;
        }
        if (typeof s.topK === "number" && Number.isFinite(s.topK) && s.topK > 0) {
          next.top_k = Math.trunc(s.topK);
          mutated = true;
        }
      }
      if (typeof s.maxTokens === "number" && Number.isFinite(s.maxTokens) && s.maxTokens > 0) {
        const budget = typeof thinkingObj?.budget_tokens === "number" && thinkingObj.budget_tokens > 0 ? thinkingObj.budget_tokens : 0;
        next.max_tokens = safeMaxTokens(s.maxTokens, Math.max(4096, budget + 2048));
        mutated = true;
      }
      if (Array.isArray(s.stopStrings) && s.stopStrings.length > 0) {
        next.stop_sequences = s.stopStrings.slice(0, 4);
        mutated = true;
      }
      return mutated ? next : undefined;
    }

    if (api === "openai-responses") {
      if (!isThinkingModel && !next.reasoning) {
        if (typeof s.temperature === "number" && Number.isFinite(s.temperature)) {
          next.temperature = s.temperature;
          mutated = true;
        }
        if (typeof s.topP === "number" && Number.isFinite(s.topP)) {
          next.top_p = s.topP;
          mutated = true;
        }
      }
      if (typeof s.maxTokens === "number" && Number.isFinite(s.maxTokens) && s.maxTokens > 0) {
        next.max_output_tokens = safeMaxTokens(s.maxTokens);
        mutated = true;
      }
      return mutated ? next : undefined;
    }

    const isOpenAiReasoning = Boolean(next.reasoning_effort || next.reasoning) || /^(?:o1|o3|o4|gpt-5|gpt-6)\b/i.test(modelId);
    if (!isOpenAiReasoning) {
      if (typeof s.temperature === "number" && Number.isFinite(s.temperature)) {
        next.temperature = s.temperature;
        mutated = true;
      }
      if (typeof s.topP === "number" && Number.isFinite(s.topP)) {
        next.top_p = s.topP;
        mutated = true;
      }
      if (typeof s.frequencyPenalty === "number" && Number.isFinite(s.frequencyPenalty)) {
        next.frequency_penalty = s.frequencyPenalty;
        mutated = true;
      }
      if (typeof s.presencePenalty === "number" && Number.isFinite(s.presencePenalty)) {
        next.presence_penalty = s.presencePenalty;
        mutated = true;
      }
      if (typeof s.minP === "number" && Number.isFinite(s.minP) && s.minP > 0 && s.minP < 1 && provider !== "openai") {
        next.min_p = s.minP;
        mutated = true;
      }
      if (typeof s.repetitionPenalty === "number" && Number.isFinite(s.repetitionPenalty) && s.repetitionPenalty > 0 && provider !== "openai") {
        next.repetition_penalty = s.repetitionPenalty;
        mutated = true;
      }
      if (typeof s.seed === "number" && Number.isFinite(s.seed) && s.seed >= 0) {
        next.seed = Math.trunc(s.seed);
        mutated = true;
      }
      if (Array.isArray(s.stopStrings) && s.stopStrings.length > 0) {
        next.stop = s.stopStrings.slice(0, 4);
        mutated = true;
      }
      if (typeof s.maxTokens === "number" && Number.isFinite(s.maxTokens) && s.maxTokens > 0) {
        next.max_tokens = safeMaxTokens(s.maxTokens);
        mutated = true;
      }
    } else {
      if (typeof s.maxTokens === "number" && Number.isFinite(s.maxTokens) && s.maxTokens > 0) {
        next.max_completion_tokens = safeMaxTokens(s.maxTokens);
        delete next.max_tokens;
        mutated = true;
      }
      if (s.reasoningEffort && !next.reasoning_effort && /^(?:low|medium|high)$/.test(s.reasoningEffort)) {
        next.reasoning_effort = s.reasoningEffort;
        mutated = true;
      }
    }
    return mutated ? next : undefined;
  });

  // Universal SDK/RPC/TUI stripping of trailing [[RP_DELTA]]...[[/RP_DELTA]] before message persistence & UI display
  pi.on("message_end", (event) => {
    if (!state.active || isOocTurn) return;
    const msg = event?.message as PiMessage | undefined;
    if (!msg || msg.role !== "assistant") return;
    const fullText = extractMessageText(msg);
    if (!fullText || !fullText.includes("[[RP_DELTA]]")) return;
    const { cleanProse, rawBlock } = extractInlineDelta(fullText);
    if (!rawBlock) return;
    pendingInlineDeltaBlock = rawBlock;
    if (typeof msg.content === "string") {
      return { message: { ...msg, content: cleanProse } };
    }
    if (Array.isArray(msg.content)) {
      let changed = false;
      const nextBlocks = msg.content.map((b) => {
        if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string") {
          const stripped = stripInlineDelta(b.text);
          if (stripped !== b.text) {
            changed = true;
            return { ...b, text: stripped };
          }
        }
        return b;
      });
      if (changed) {
        return { message: { ...msg, content: nextBlocks } };
      }
    }
    return undefined;
  });

  // Deterministic turn_end settlement (< 2ms, skips intermediate tool-call assistant steps!)
  pi.on("turn_end", (event, ctx) => {
    if (!state.active || !activeCard) return;

    const msg = event?.message as PiMessage | undefined;
    if (isIntermediateToolCallMessage(msg)) {
      // Tool-call loop intermediate turn — do NOT increment turn counter or burn TTLs!
      return;
    }

    const resolvedEntryId =
      typeof event?.messageEntryId === "string" && event.messageEntryId
        ? event.messageEntryId
        : typeof msg?.entryId === "string" && msg.entryId
          ? msg.entryId
          : typeof msg?.id === "string" && msg.id
            ? msg.id
            : null;
    const isErrorOrAborted =
      event?.outcome === "error" ||
      event?.outcome === "aborted" ||
      msg?.stopReason === "error" ||
      msg?.stopReason === "aborted";

    if (isErrorOrAborted) {
      pendingInlineDeltaBlock = null;
      pendingLoreRuntime = null;
      isOocTurn = false;
      renderRpHud(ctx, state, activeCard, lastXRay);
      return;
    }

    if (msg) {
      lastAssistantText = extractMessageText(msg);
      // Auto-recover from DeepSeek V4 DSML / malformed `<rp_state_patch">` OR reasoning-only/empty stop without burning a turn!
      // Never trigger recovery retries on API errors or aborted turns.
      const isMalformed = !isErrorOrAborted && isMalformedToolLeakText(lastAssistantText);
      const isEmptyStop = !isErrorOrAborted && !isMalformed && isReasoningOnlyOrEmptyStop(msg);
      if (isMalformed || isEmptyStop) {
        const fp = computeMessageFingerprint(msg);
        commitTx({
          kind: "hide_toggle",
          entryIds: resolvedEntryId ? [resolvedEntryId] : [],
          fingerprints: [fp],
          hidden: true,
        });
        if (consecutiveLeakRecoveries < 1) {
          consecutiveLeakRecoveries += 1;
          ctx?.ui?.notify?.(
            isEmptyStop
              ? "检测到模型仅输出思考/空响应，已自动静默恢复生成正文…"
              : "检测到模型输出残缺工具标签，已自动静默恢复生成正文…",
            "info",
          );
          const recoveryText = isEmptyStop
            ? "[Auto-recovery: the previous response produced no visible story prose (reasoning-only/empty stop). Output the narrative prose directly now.]"
            : "[Auto-recovery: the previous output contained only malformed tool markup. Output the narrative prose directly now.]";
          // Prefer official Pi SDK 1.7+ actionable turn_end boundary (context_edit + continue: true)
          if (Array.isArray(event?.entries) && resolvedEntryId) {
            return {
              entries: [
                ...event.entries,
                { type: "context_edit", targetId: resolvedEntryId, replacement: null },
                {
                  type: "custom_message",
                  customType: "rp:event",
                  content: recoveryText,
                  display: false,
                  details: { kind: "leak_recovery" },
                },
              ],
              continue: true,
            };
          }
          pi.sendMessage(
            {
              customType: "rp:event",
              content: recoveryText,
              display: false,
              details: { kind: "leak_recovery" },
            },
            { triggerTurn: true, deliverAs: "followUp" },
          );
          return;
        }
        pendingInlineDeltaBlock = null;
        pendingLoreRuntime = null;
        isOocTurn = false;
        renderRpHud(ctx, state, activeCard, lastXRay);
        return;
      } else if (lastAssistantText.trim().length > 0) {
        consecutiveLeakRecoveries = 0;
      }
    }

    const thisTurnOoc = isOocTurn;
    lastTurnWasOoc = thisTurnOoc;

    // Auto-hide OOC Q&A pair from subsequent story LLM context (zero OOC context pollution!)
    // Messages stay visible in the user's chat UI, but future story turns never see OOC chatter.
    if (thisTurnOoc && msg) {
      const hideIds: string[] = [];
      const hideFps: string[] = [computeMessageFingerprint(msg)];
      const assistantId = resolvedEntryId;
      if (assistantId) hideIds.push(assistantId);
      let hidFallbackAssistant = Boolean(assistantId);
      const branch = ctx?.sessionManager?.getBranch?.() ?? [];
      for (let i = branch.length - 1; i >= 0; i--) {
        const e = branch[i]!;
        if (e.type === "message" && e.message) {
          const t = extractMessageText(e.message).trim();
          if (e.message.role === "user" && (/^\[OOC\b/i.test(t) || /^(?:\(\(|（（)/.test(t))) {
            hideIds.push(e.id);
            hideFps.push(computeMessageFingerprint(e.message));
            break;
          }
          if (e.message.role === "assistant" && !hidFallbackAssistant) {
            hideIds.push(e.id);
            hideFps.push(computeMessageFingerprint(e.message));
            hidFallbackAssistant = true;
          }
        } else if (e.type === "custom_message" && e.customType === "rp:ooc") {
          hideIds.push(e.id);
          const content = (e as { content?: PiMessage["content"] }).content;
          if (content !== undefined) {
            const ts = typeof e.timestamp === "number" ? e.timestamp : undefined;
            hideFps.push(computeMessageFingerprint({ role: "custom", content, timestamp: ts }));
          }
          break;
        }
      }
      commitTx({ kind: "hide_toggle", entryIds: Array.from(new Set(hideIds)), fingerprints: Array.from(new Set(hideFps)), hidden: true, reason: "ooc" });
    }

    const prevLocBeforeDelta = state.location;
    const prevEraBeforeDelta = state.era;

    // Single-model zero-RTT inline delta sync (`[[RP_DELTA]]...[[/RP_DELTA]]`)
    const capturedDeltaBlock = pendingInlineDeltaBlock;
    pendingInlineDeltaBlock = null;
    if (!thisTurnOoc && (capturedDeltaBlock || lastAssistantText)) {
      let rawBlock = capturedDeltaBlock;
      if (!rawBlock && lastAssistantText) {
        const extracted = extractInlineDelta(lastAssistantText);
        if (extracted.rawBlock) {
          lastAssistantText = extracted.cleanProse;
          rawBlock = extracted.rawBlock;
        }
      }
      let hadInlineDelta = false;
      if (rawBlock) {
        hadInlineDelta = true;
        const turnRegistry = buildEntityRegistry({ card: activeCard, extraCastCards, state });
        const worldContextText = `${activeCard.frozen.description.slice(0, 4000)}\n${activeCard.frozen.scenario.slice(0, 1000)}`;
        const parsedDelta = parseAndValidateInlineDelta(rawBlock, state, turnRegistry, worldContextText);
        for (const dtx of parsedDelta.txs) {
          commitTx(dtx);
        }
      }
      if (hadInlineDelta || hadWriteToolCallThisTurn) {
        consecutiveMissedDeltaTurns = 0;
        pendingDriftCatchupReason = null;
      } else {
        consecutiveMissedDeltaTurns += 1;
        const driftDecision = shouldTriggerDriftCatchup({
          state,
          isOocTurn: thisTurnOoc,
          hadInlineDelta,
          hadWriteToolCall: hadWriteToolCallThisTurn,
          consecutiveMissedTurns: consecutiveMissedDeltaTurns,
          prose: lastAssistantText,
          userText: lastUserText,
        });
        pendingDriftCatchupReason = driftDecision.shouldCatchup ? driftDecision.reason : null;
      }
    }
    hadWriteToolCallThisTurn = false;

    runDeterministicTurnSettlement({
      pi,
      allLoreEntries: getAllActiveLoreEntries(),
      state,
      isOocTurn: thisTurnOoc,
      commitTx,
      pendingLoreRuntime,
    });

    // Dynamic Rumor / Epistemic Propagation among bonded present NPCs (alias-aware, zero LLM cost)
    if (!thisTurnOoc) {
      const rumorRegistry = buildEntityRegistry({ card: activeCard, extraCastCards, state });
      propagateSecretsOnScene(state, commitTx, rumorRegistry);
    }

    // Buffer recent IC turns for 10-turn segment-level settlement (LycheeMemory V2 batching)
    if (!thisTurnOoc && lastAssistantText.trim()) {
      pendingSegmentTurns.push({
        turn: state.turn,
        user: lastUserText.slice(0, 320),
        assistant: lastAssistantText.slice(0, 720),
      });
      if (pendingSegmentTurns.length > SIDECAR_SEGMENT_INTERVAL) {
        pendingSegmentTurns = pendingSegmentTurns.slice(-SIDECAR_SEGMENT_INTERVAL);
      }
    }

    // Automatic Episodic -> Semantic Scene Consolidation (zero LLM cost)
    if (!thisTurnOoc) {
      const branchMsgs: PiMessage[] = (ctx?.sessionManager?.getBranch?.() ?? []).flatMap((e) => (e.type === "message" && e.message ? [e.message] : []));
      const autoChapter = maybeBuildAutoSceneChapter(state, prevLocBeforeDelta, prevEraBeforeDelta, lastAssistantText, branchMsgs);
      if (autoChapter) {
        commitTx({ kind: "memory_book_upsert", entry: autoChapter });
      }
    }

    isOocTurn = false;
    pendingLoreRuntime = null;
    renderRpHud(ctx, state, activeCard, lastXRay);
  });

  // Zero-TTFT 10-turn segment-batched sidecar extractor (LycheeMemory V2: ~90% fewer calls, zero per-turn churn!)
  const triggerSidecarOnce = async (ctx: PiExtensionContext) => {
    const isDriftCatchup = state.settlementMode === "tool-assisted" && Boolean(pendingDriftCatchupReason);
    if (!state.active || (state.settlementMode !== "sidecar-light" && !isDriftCatchup)) return;
    if (lastTurnWasOoc || state.turn <= 0) return;
    if (lastSidecarSettledTurn === state.turn) return;
    if (state.settlementMode === "sidecar-light" && state.turn % SIDECAR_SEGMENT_INTERVAL !== 0) return;
    const settledTurn = state.turn;
    lastSidecarSettledTurn = settledTurn;
    const startEpoch = runtimeEpoch;
    activeSidecarAbort?.abort();
    const sidecarAbort = new AbortController();
    activeSidecarAbort = sidecarAbort;
    try {
      const sidecarRegistry = activeCard ? buildEntityRegistry({ card: activeCard, extraCastCards, state }) : undefined;
      const segmentTranscript =
        state.settlementMode === "sidecar-light" && pendingSegmentTurns.length > 0
          ? pendingSegmentTurns
              .map((seg) => `[T${seg.turn}] Player (${state.currentPersona.name}): ${seg.user}\nNarrative: ${seg.assistant}`)
              .join("\n\n")
          : undefined;
      const sidecarOpts = {
        pi,
        ctx: { ...ctx, signal: sidecarAbort.signal },
        state,
        commitTx,
        registry: sidecarRegistry,
        getState: () => state,
        isStale: () => runtimeEpoch !== startEpoch || sidecarAbort.signal.aborted,
        lastUserText,
        lastAssistantText,
        segmentTranscript,
        allowDriftCatchup: isDriftCatchup,
      };
      const committed = await runSidecarLightSettlement(sidecarOpts);
      if (runtimeEpoch !== startEpoch || sidecarAbort.signal.aborted) return;
      if (state.settlementMode === "sidecar-light") {
        pendingSegmentTurns = [];
      }
      const sidecarStatus = (state as SessionRpState & { lastSidecarStatus?: unknown }).lastSidecarStatus;
      if (lastXRay && sidecarStatus !== undefined) {
        (lastXRay as ContextXRaySnapshot & { lastSidecarStatus?: unknown }).lastSidecarStatus = sidecarStatus;
      }
      if (isDriftCatchup) {
        pendingDriftCatchupReason = null;
        if (committed > 0) consecutiveMissedDeltaTurns = 0;
      }
      if (committed > 0 || sidecarStatus !== undefined) {
        renderRpHud(ctx, state, activeCard, lastXRay);
      }
    } catch {
      if (runtimeEpoch === startEpoch && lastSidecarSettledTurn === settledTurn) {
        lastSidecarSettledTurn = -1;
      }
    } finally {
      if (activeSidecarAbort === sidecarAbort) activeSidecarAbort = null;
    }
  };

  // Automatic zero-TTFT background memory consolidation (same-model isolated session, every 12 turns when memory grows)
  const maybeAutoConsolidateMemory = async (ctx: PiExtensionContext) => {
    if (!state.active || state.settlementMode === "off" || lastTurnWasOoc) return;
    if (state.turn < 20 || state.turn - lastAutoConsolidatedTurn < 20) return;
    let activeFacts = 0;
    for (const f of state.facts.values()) {
      if (f.validUntilTurn === null) activeFacts++;
    }
    let openHooks = 0;
    for (const h of state.foresights.values()) {
      if (h.status === "open") openHooks++;
    }
    if (activeFacts < 12 && openHooks < 5) return;
    const startEpoch = runtimeEpoch;
    const startLeafId = ctx.sessionManager?.getLeafId?.() ?? null;
    lastAutoConsolidatedTurn = state.turn;
    try {
      const plan = await runMemoryConsolidator(ctx, state, state.sidecarModel, pi);
      if (runtimeEpoch !== startEpoch) return;
      const endLeafId = ctx.sessionManager?.getLeafId?.() ?? null;
      if (startLeafId && endLeafId && startLeafId !== endLeafId) return;
      if (plan.supersededFacts.length > 0 || plan.paidOffHooks.length > 0) {
        applyConsolidationPlan(plan, state, commitTx);
      }
    } catch {
      // Non-fatal background maintenance; never interrupts narrative flow
    }
  };

  pi.on("agent_settled", async (event, ctx) => {
    if (event?.aborted) return;
    await triggerSidecarOnce(ctx);
    await maybeAutoConsolidateMemory(ctx);
  });

  pi.on("tool_execution_end", (event) => {
    if (!state.active) return;
    const toolName = typeof event?.toolName === "string" ? event.toolName : "";
    if (!event?.isError && (toolName === "rp_state_patch" || toolName === "rp_fact_commit" || toolName === "rp_era_advance")) {
      hadWriteToolCallThisTurn = true;
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    ctx?.ui?.setWorkingMessage?.(undefined);
    isOocTurn = false; // Safe recovery if turn was aborted before turn_end
    pendingInlineDeltaBlock = null;
    pendingLoreRuntime = null;
  });

  // EverMemOS Semantic MemScene Compaction — 100% Official Pi SDK async CompactionResult contract
  // Stashes the consolidated MemScene draft here and commits it in `session_compact` once compaction succeeds!
  pi.on("session_before_compact", async (event, ctx) => {
    if (!state.active) return;
    const startEpoch = runtimeEpoch;
    const prep = (event?.preparation ?? {}) as Partial<PiCompactionPreparation>;
    const summary = await buildSemanticMemSceneCompaction(ctx, state, {
      messagesToSummarize: prep.messagesToSummarize,
      previousSummary: prep.previousSummary,
      signal: event?.signal,
    });
    if (runtimeEpoch !== startEpoch || !state.active) {
      pendingCompactionBookEntry = null;
      return;
    }

    // Prepare EverMemOS MemScene draft to commit on `session_compact` with a non-colliding ID
    pendingCompactionBookEntry = null;
    if (summary.trim()) {
      const prevMaxTurn = Array.from(state.memoryBooks.values()).reduce(
        (acc, b) => Math.max(acc, b.turnRange[1]),
        0,
      );
      const startTurn = Math.max(1, prevMaxTurn + 1);
      const endTurn = Math.max(startTurn, state.turn);
      const entities = Array.from(
        new Set(
          [
            state.location,
            ...state.presentNpcs,
            ...getActiveFacts(state)
              .slice(0, 8)
              .flatMap((f) => f.entities),
          ].filter(Boolean),
        ),
      ).slice(0, 12);
      pendingCompactionBookEntry = {
        id: `mb_compact_t${endTurn}_${Date.now().toString(36).slice(-4)}`,
        title: `压缩记忆章 (T${startTurn}-T${endTurn}${state.location ? ` · ${state.location}` : ""})`,
        summary: summary.trim().slice(0, 4000),
        entities,
        keywords: entities.slice(0, 8),
        turnRange: [startTurn, endTurn],
        enabled: true,
        pinned: false,
        createdTurn: state.turn,
      };
    }

    const firstKeptEntryId =
      typeof prep.firstKeptEntryId === "string" && prep.firstKeptEntryId
        ? prep.firstKeptEntryId
        : "";
    const tokensBefore = typeof prep.tokensBefore === "number" ? prep.tokensBefore : 0;

    return {
      compaction: {
        summary,
        firstKeptEntryId,
        tokensBefore,
        details: {
          era: state.era,
          turn: state.turn,
          memoryBooks: state.memoryBooks.size,
          activeFacts: state.facts.size,
          openForesights: Array.from(state.foresights.values()).filter((h) => h.status === "open").length,
        },
      },
    };
  });

  // Commit the stashed MemScene Memory Book chapter only after compaction actually succeeds
  pi.on("session_compact", (_event, ctx) => {
    if (!state.active) return;
    if (pendingCompactionBookEntry) {
      const entry = pendingCompactionBookEntry;
      pendingCompactionBookEntry = null;
      commitTx({ kind: "memory_book_upsert", entry });
    }
    commitTx({
      kind: "state_checkpoint",
      turn: state.turn,
      day: state.day,
      location: state.location,
      era: state.era,
      worldTimeLabel: state.worldTimeLabel,
      presentNpcs: [...state.presentNpcs],
      flags: { ...state.flags },
      stats: Object.fromEntries(Object.entries(state.stats).map(([k, v]) => [k, { ...v }])),
    });
    renderRpHud(ctx, state, activeCard, lastXRay);
  });

  pi.on("session_compact_failed", () => {
    pendingCompactionBookEntry = null;
  });

  // Official Pi SDK 1.7+ Prompt Cache Warming Control: keep large Zone 1 RP prefixes warm when worthwhile
  pi.on("cache_warming_decision", (event) => {
    if (!state.active || !activeCard) return;
    if (lastZone1Tokens >= 8000 && typeof event?.warmCost === "number" && typeof event?.missCost === "number") {
      if (event.missCost > event.warmCost * 2.5) {
        return { action: "warm" };
      }
    }
    return undefined;
  });
}
