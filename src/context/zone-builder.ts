/**
 * Three-Zone KV-Cache Zero-Fragmentation Context Assembler (v3).
 *
 * Strict Invariants:
 *  - Zone 1 (`before_agent_start`): 100% byte-identical across turns. Respects SillyTavern
 *    positional constant lore (`before_char`=0, `after_char`=1, `before_example`=5, `after_example`=6)
 *    plus static `outlet` (position=7) expansion, 100% verbatim `mes_example`, card `system_prompt`,
 *    co-cast profiles, and initial persona. ZERO timestamps, turn numbers, or dynamic stats.
 *  - Zone 2 (Append-Only history): NEVER mutates `messages[0 .. n-2]`. Supports non-destructive
 *    floor hiding via both `entryId` AND deterministic message fingerprints so `/rp hide` works
 *    reliably on Pi SDK's `AgentMessage[]`.
 *  - Zone 3 (Transient tail frame via `context` hook): Attached ONLY to the final user message
 *    (or final message if none) of the outbound copy — NEVER persisted to JSONL. Includes:
 *    `<rp_state_frame>` (with scene objective, milestones & flags), RoleMemo DualMem beliefs,
 *    recalled lore + Zone 3 constant lore (position 2/3/4) + Memory Book chapters (with preset
 *    `wiFormat` & dynamic `outlet` expansion), bi-temporal facts with FANToM blind spots, open
 *    foresights, condition-gated Storylets, optional Inner Monologue cue, Director Pacing & notes,
 *    preset tail prompts, `depth_prompt`, and `post_history_instructions`.
 */

import { createHash } from "node:crypto";
import { selectSalientDramaBeats, type SalienceCandidate } from "./salience-director.js";
import type {
  CompiledCard,
  CompiledLoreEntry,
  CompiledPreset,
  MemoryBookEntry,
  PacingMode,
  PersonaProfile,
  PiContentBlock,
  PiMessage,
  SessionRpState,
  StoryletEntry,
} from "../types.js";
import { evaluateMacros, type MacroContext } from "../parser/macros.js";
import { promptMatchesTrigger } from "../parser/preset.js";
import { computeMessageFingerprint } from "../engine/state-replay.js";
import { selectFactsForZone3 } from "../memory/bitemporal.js";
import { evaluateGate, isFactVisibleToActor, partitionEpistemicFacts } from "../engine/gates.js";
import { selectActiveForesights } from "../memory/foresight.js";
import {
  formatEncounterFrame,
  formatLocalTopology,
  selectDueCommitments,
  selectFactionPressures,
} from "../engine/world-sim.js";
import { selectRelevantBeliefs } from "../memory/graph-ppr.js";
import { detectRepeatedCliches, detectRuntimeSlop, type NarrativeHealthReport } from "../engine/stagnation.js";
import { estimateTokens } from "./token-budget.js";
import { extractHeuristicVoiceAnchor } from "../parser/analyzer.js";
import { applyPromptRegexRules } from "../parser/sanitizer.js";
import type { EntityRegistry } from "../memory/entity-registry.js";
import type { CardKnowledgeRecallResult } from "../parser/card-knowledge.js";
import { classifySceneRegister, type SceneRegister } from "./epistemic-projection.js";

function fnv1aSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function buildEngineProtocol(
  activeToolNames?: string[],
  options?: {
    inlineDeltaEnabled?: boolean;
    archetype?: SessionRpState["archetype"];
    modules?: SessionRpState["modules"];
  },
): string {
  const active = activeToolNames ? new Set(activeToolNames) : null;
  const has = (name: string) => (active ? active.has(name) : true);
  const hasWriteTools = Boolean(options?.inlineDeltaEnabled) || has("rp_state_patch") || has("rp_fact_commit");
  const archetype = options?.archetype ?? "companion";
  const hasRoll = has("rp_roll_check");
  const hasRecall = has("rp_recall") || has("rp_history_recall");

  if (!hasWriteTools && !hasRoll && !hasRecall) {
    return `[RP Engine Protocol · Pure Chat]
- You are the sole narrative writer for this interactive world. Write pure, immersive literary prose with consistent character psychology, concrete sensory grounding, and organic pacing.
- NEVER output raw XML/JSON state tags, markdown status bars, HTML widgets, or meta commentary in your narrative reply.`;
  }

  const lines: string[] = [
    hasWriteTools ? "[RP Engine Protocol]" : "[RP Engine Protocol · Prose-First]",
    "- You are the sole narrative writer for this interactive world. Maintain consistent literary voice, given-circumstance character psychology, and organic pacing.",
    "- Authoritative world state (stats, inventory, clocks, flags, conditions, storylets, bi-temporal facts, character beliefs, and latest dice roll) is maintained deterministically by code and provided in <rp_state_frame> & <rp_recalled_context> at the end of the turn. Never fabricate impossible stat/item changes or print legacy HTML status bars.",
  ];

  if (hasRoll) {
    lines.push(
      "- **Dice Check Rule**: Whenever the player attempts a risky, uncertain, contested, stealth, persuasion, deception, perception, lockpicking, crafting, or combat action where failure is meaningfully possible, ALWAYS call `rp_roll_check` FIRST (passing `stat_key` if a matching stat exists, plus `dc` and `reason`) before narrating the outcome. Honor the exact returned roll & critical result — never invent dice rolls in prose.",
    );
  }

  const toolHints: string[] = [];
  if (has("rp_state_patch")) {
    toolHints.push(
      "`rp_state_patch` when location/NPCs/stats/inventory/flags/clocks/conditions/CFSM change or an active Storylet finishes (`completed_storylets`)",
    );
  }
  if (has("rp_fact_commit")) {
    toolHints.push("`rp_fact_commit` for major new/invalidated facts, character belief shifts, or planted/resolved foresights");
  }
  if (has("rp_recall")) {
    toolHints.push("`rp_recall(action=\"list\"|\"read\"|\"search\")` to browse/read giant character card chapters, worldbook entries, or archived facts whenever a TOC item needs verbatim details");
  }
  if (has("rp_history_recall")) {
    toolHints.push("`rp_history_recall` to recall exact earlier dialogue turns");
  }
  if (has("rp_era_advance")) {
    toolHints.push("`rp_era_advance` for major chapter/act/time-skip transitions");
  }
  if (has("rp_npc_deliberate")) {
    toolHints.push("`rp_npc_deliberate` only for strict hidden-information multi-NPC plotting");
  }
  if (toolHints.length > 0) {
    lines.push(`- Active tools (skip on pure casual chat, invoke promptly when triggered): ${toolHints.join("; ")}.`);
  }
  if (Boolean(options?.inlineDeltaEnabled)) {
    const mods = options?.modules;
    const isWorldArch =
      archetype === "rpg-sandbox" || archetype === "epic-saga" || archetype === "mystery" || archetype === "ensemble";
    const slimCoreKeys = [
      "`loc: 地点 | NPC1, NPC2`",
      "`time:`",
      "`obj:`",
      "`fact: 事实 [witness: ...]`",
      "`belief: A->B: 信念 | 诱因`",
      "`promise: A->B: 承诺 | due: TN` / `promise_done: ID`",
      "`phys: 角色 | outfit=... | pose=...`",
      "`cfsm: 角色.轴 -> 状态`",
      "`bond: A<->B | 立场 | ±N`",
      "`tension: 0-10|±N`",
    ];
    const extendedWorldKeys = isWorldArch
      ? [
          "`fact_off: 旧事实ID`",
          "`clue: 线索 | 指向`",
          "`spatial: 空间遮挡说明`",
          "`spread: 事实ID -> NPC`",
          "`echo: 选择 -> 后果` / `echo_done: ID`",
          "`agenda: 角色 | 目标 | 行动 | eta:3` / `agenda_done: 角色`",
          "`cond: 角色 | 状态 | 3t` / `cond_off: 角色 | 状态`",
          "`flag: 键=true`",
          "`hook: 伏笔 | 提示` / `hook_done: ID`",
          "`storylet_add: 标题 | 触发剧情` / `storylet_done: ID`",
        ]
      : [];
    const moduleKeys: string[] = [];
    if (mods?.stats === true || isWorldArch) moduleKeys.push("`stat: 角色.键 +N`");
    if (mods?.inventory === true || isWorldArch) moduleKeys.push("`inv: 角色.物品 ±N`");
    if (mods?.clocks === true || isWorldArch) moduleKeys.push("`clock: ID +1`");
    if (mods?.stages === true || archetype === "epic-saga") moduleKeys.push("`stage: 幕次`");
    if (isWorldArch || mods?.stats || mods?.clocks || mods?.stages) {
      moduleKeys.push(
        "`route: 地A<->地B | 耗时`",
        "`faction: 势力 standing=±N heat=+1`",
        "`encounter: 名称 | stakes=...` / `encounter_end`",
      );
    }
    lines.push(
      `- Prose-first sync: Write uninterrupted literary prose FIRST. Only when concrete state changes (omit on pure banter turns; update at most 2–4 changed fields per turn), append a compact \`[[RP_DELTA]]...[[/RP_DELTA]]\` block at the very end (stripped before display). Keys: ${[...slimCoreKeys, ...extendedWorldKeys, ...moduleKeys].join(", ")}.`,
    );
  }
  if (!hasWriteTools) {
    lines.push("- World state bookkeeping runs silently in the background; NEVER output raw XML/JSON state tags or status widgets.");
  }
  return lines.join("\n");
}

const PACING_HINTS: Record<PacingMode, string | null> = {
  relaxed: "Pacing cue: Keep scenes gentle, atmospheric, and character-driven; let quiet moments breathe without forcing artificial conflict.",
  balanced: null,
  dramatic: "Pacing cue: Maintain taut narrative momentum — advance active clocks, surface tensions organically, and end beats with compelling hooks for player agency.",
};

function stableStringify(value: unknown): string {
  if (value === null || typeof value === "object") {
    if (value === null) return "null";
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys
      .filter((k) => rec[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Deterministic 12-char SHA-256 fingerprint of Zone 1 prefix for KV-Cache stability verification. */
export function computeZone1Hash(zone1Text: string): string {
  return createHash("sha256").update(zone1Text, "utf8").digest("hex").slice(0, 12);
}

/** Estimate total tokens across a message array (Zone 2 history). */
export function computeMessagesTokens(messages: PiMessage[]): number {
  let total = 0;
  for (const m of messages) {
    if (typeof m.content === "string") {
      total += estimateTokens(m.content) + 4;
    } else if (Array.isArray(m.content)) {
      total += 4;
      for (const b of m.content) {
        if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string") {
          total += estimateTokens(b.text);
        }
      }
    }
  }
  return total;
}

/** Evaluate armed/triggered storylets whose gate conditions currently match the world state. */
export function evaluateActiveStorylets(state: SessionRpState): StoryletEntry[] {
  const active: StoryletEntry[] = [];
  for (const s of state.storylets.values()) {
    if (s.status === "completed") continue;
    if (s.status === "triggered") {
      active.push(s);
      continue;
    }
    if (s.status === "armed" && evaluateGate(s.gate, state)) {
      active.push(s);
    }
  }
  return active;
}

function collectStaticOutlets(
  card: CompiledCard,
  macroCtx: MacroContext,
  loreOverrides?: Record<string, boolean>,
): Record<string, string> {
  const outlets: Record<string, string> = {};
  for (const e of card.loreBook.entries) {
    const effectiveEnabled = loreOverrides?.[e.id] ?? e.enabled;
    if (effectiveEnabled && e.constant && e.position === 7 && e.outletName && e.content.trim()) {
      const prev = outlets[e.outletName];
      const rendered = evaluateMacros(e.content, macroCtx).trim();
      outlets[e.outletName] = prev ? `${prev}\n${rendered}` : rendered;
    }
  }
  return outlets;
}

function formatLoreEntries(
  entries: CompiledLoreEntry[],
  macroCtx: MacroContext,
  wiFormat?: string,
): string {
  return entries
    .map((e) => {
      const body = evaluateMacros(e.content, macroCtx).trim();
      if (!body) return "";
      if (wiFormat && wiFormat.includes("{0}")) {
        return wiFormat.replace(/\{0\}/g, () => `[${e.title}]\n${body}`);
      }
      return `### ${e.title}\n${body}`;
    })
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Build Zone 1 Frozen Prefix (100% deterministic, byte-identical across turns for max KV-Cache hit).
 */
export function buildZone1FrozenPrefix(options: {
  card: CompiledCard;
  extraCastCards?: CompiledCard[];
  preset?: CompiledPreset | null;
  initialPersona: PersonaProfile;
  loreOverrides?: Record<string, boolean>;
  activeToolNames?: string[];
  inlineDeltaEnabled?: boolean;
  archetype?: SessionRpState["archetype"];
  modules?: SessionRpState["modules"];
}): string {
  const {
    card,
    extraCastCards = [],
    preset,
    initialPersona,
    loreOverrides,
    activeToolNames,
    inlineDeltaEnabled,
    archetype,
    modules,
  } = options;
  const charName = card.identity.nickname || card.identity.name;
  const groupMembers = [charName, ...extraCastCards.map((c) => c.identity.nickname || c.identity.name)];
  // Stable per-session deterministic seed ensures {{random}} / {{roll}} in Zone 1 NEVER break KV-Cache!
  const zone1Seed = fnv1aSeed(`${card.id}:${initialPersona.name}`);
  const baseMacroCtx: MacroContext = {
    charName,
    userName: initialPersona.name,
    personaDescription: initialPersona.description,
    groupMembers,
    deterministicSeed: zone1Seed,
  };
  const staticOutlets = collectStaticOutlets(card, baseMacroCtx, loreOverrides);
  const macroCtx: MacroContext = { ...baseMacroCtx, outlets: staticOutlets };

  const loreById = new Map(card.loreBook.entries.map((e) => [e.id, e]));
  const constantEntries = card.frozen.constantLoreIds
    .map((id) => loreById.get(id))
    .filter((e): e is CompiledLoreEntry => {
      if (!e || !e.content.trim()) return false;
      const effectiveEnabled = loreOverrides?.[e.id] ?? e.enabled;
      return effectiveEnabled;
    });

  const loreBeforeChar = constantEntries.filter((e) => e.position === 0);
  const loreAfterChar = constantEntries.filter((e) => e.position === 1);
  const loreBeforeExample = constantEntries.filter((e) => e.position === 5);
  const loreAfterExample = constantEntries.filter((e) => e.position === 6);

  const sections: string[] = [];

  // 1. Dynamic engine protocol synced 1:1 with active tools (zero ghost tools, crystal-clear dice trigger rule)
  sections.push(buildEngineProtocol(activeToolNames, { inlineDeltaEnabled, archetype, modules: modules ?? card.worldProfile?.modules }));

  // 2. Preset Zone 1 prompts (before chatHistory)
  if (preset && preset.zone1Prompts.length > 0) {
    const presetText = preset.zone1Prompts
      .filter((p) => promptMatchesTrigger(p, "normal"))
      .map((p) => evaluateMacros(p.content, macroCtx))
      .filter((s) => s.trim().length > 0)
      .join("\n\n");
    if (presetText) sections.push(presetText);
  }

  // 3. Card system_prompt (100% preserved)
  if (card.frozen.systemPrompt.trim()) {
    sections.push(evaluateMacros(card.frozen.systemPrompt, macroCtx));
  }

  // 3b. Constant World Info BEFORE char (position=0)
  if (loreBeforeChar.length > 0) {
    sections.push(`## World Lore (Core)\n${formatLoreEntries(loreBeforeChar, macroCtx, preset?.utilityPrompts.wiFormat)}`);
  }

  // 4. Primary Character Core (Dual-Track for giant >24K-token pure-text cards; 100% verbatim for normal cards)
  const charParts: string[] = [`# Character: ${charName}`];
  if (card.knowledgeIndex?.dualTrackActive && !card.forceFullZone1 && card.knowledgeIndex.zone1Skeleton.trim()) {
    charParts.push(evaluateMacros(card.knowledgeIndex.zone1Skeleton, macroCtx));
  } else {
    if (card.frozen.description.trim()) {
      charParts.push(evaluateMacros(card.frozen.description, macroCtx));
    }
    if (card.frozen.personality.trim()) {
      const pBody = evaluateMacros(card.frozen.personality, macroCtx);
      const pFmt = preset?.utilityPrompts?.personalityFormat;
      if (pFmt && pFmt.includes("{{personality}}")) {
        charParts.push(pFmt.replace(/\{\{personality\}\}/gi, () => pBody));
      } else {
        charParts.push(`## Personality\n${pBody}`);
      }
    }
    if (card.frozen.scenario.trim()) {
      const sBody = evaluateMacros(card.frozen.scenario, macroCtx);
      const sFmt = preset?.utilityPrompts?.scenarioFormat;
      if (sFmt && sFmt.includes("{{scenario}}")) {
        charParts.push(sFmt.replace(/\{\{scenario\}\}/gi, () => sBody));
      } else {
        charParts.push(`## Scenario\n${sBody}`);
      }
    }
  }
  sections.push(charParts.join("\n\n"));

  // 4b. Multi-character cast cards (if `/rp cast add` added co-stars)
  for (const co of extraCastCards) {
    const coName = co.identity.nickname || co.identity.name;
    const coCtx: MacroContext = {
      charName: coName,
      userName: initialPersona.name,
      personaDescription: initialPersona.description,
      groupMembers,
      deterministicSeed: fnv1aSeed(`${co.id}:${initialPersona.name}`),
    };
    const parts: string[] = [`# Co-Character: ${coName}`];
    if (co.frozen.description.trim()) parts.push(evaluateMacros(co.frozen.description, coCtx));
    if (co.frozen.personality.trim()) parts.push(`## Personality\n${evaluateMacros(co.frozen.personality, coCtx)}`);
    if (co.frozen.mesExample.trim()) parts.push(`## Dialogue Examples\n${evaluateMacros(co.frozen.mesExample, coCtx)}`);
    sections.push(parts.join("\n\n"));
  }

  // 4c. Constant World Info AFTER char (position=1)
  if (loreAfterChar.length > 0) {
    sections.push(`## Core World Lore\n${formatLoreEntries(loreAfterChar, macroCtx, preset?.utilityPrompts.wiFormat)}`);
  }

  // 5a. Constant World Info BEFORE examples (position=5)
  if (loreBeforeExample.length > 0) {
    sections.push(formatLoreEntries(loreBeforeExample, macroCtx, preset?.utilityPrompts.wiFormat));
  }

  // 5. 100% Verbatim mes_example (NEVER truncated or summarized)
  if (card.frozen.mesExample.trim()) {
    sections.push(`## Dialogue Examples\n${evaluateMacros(card.frozen.mesExample, macroCtx)}`);
  }

  // 5b. Constant World Info AFTER examples (position=6)
  if (loreAfterExample.length > 0) {
    sections.push(formatLoreEntries(loreAfterExample, macroCtx, preset?.utilityPrompts.wiFormat));
  }

  // 6. Initial Persona (mid-session persona changes go into Zone 3 so Zone 1 stays frozen!)
  const pHeader = `## Player Persona: ${initialPersona.name}${initialPersona.title ? ` (${initialPersona.title})` : ""}${initialPersona.pronouns ? ` [${initialPersona.pronouns}]` : ""}`;
  const pLines: string[] = [pHeader];
  if (initialPersona.description.trim()) {
    pLines.push(initialPersona.description.trim());
  }
  if (initialPersona.appearance?.trim()) {
    pLines.push(`Appearance: ${initialPersona.appearance.trim()}`);
  }
  if (initialPersona.voiceStyle?.trim()) {
    pLines.push(`Voice Style: ${initialPersona.voiceStyle.trim()}`);
  }
  if (initialPersona.skills && initialPersona.skills.length > 0) {
    const skillStr = initialPersona.skills
      .map((sk) => `${sk.name}${sk.level ? ` (${sk.level})` : ""}${sk.modifier !== undefined ? ` ${sk.modifier >= 0 ? "+" : ""}${sk.modifier}` : ""}${sk.note ? ` — ${sk.note}` : ""}`)
      .join("; ");
    pLines.push(`Skills: ${skillStr}`);
  }
  sections.push(pLines.join("\n"));

  return sections.join("\n\n");
}

/**
 * Build Zone 3 Transient Tail Frame (appended ONLY to the outbound request tail, never persisted).
 */
export interface Zone3BuildStats {
  knownFactCount: number;
  blindSpotCount: number;
  activeStoryletTitles: string[];
  zone3ConstLoreTokens: number;
  recalledCardPassageCount: number;
}

export interface Zone3BuildOptions {
  card: CompiledCard;
  extraCastCards?: CompiledCard[];
  state: SessionRpState;
  preset?: CompiledPreset | null;
  /** When true, skip `@D` (depth > 0) preset prompts from Zone 3 tail because Anchor-Frozen @D injection places them in Zone 2. */
  excludeDepthInjected?: boolean;
  recalledLore: CompiledLoreEntry[];
  allLoreEntries?: CompiledLoreEntry[];
  recalledCardPassages?: CardKnowledgeRecallResult["passages"];
  recalledMemoryBooks?: MemoryBookEntry[];
  budgetDroppedLore?: Array<{ title: string; tokens?: number }>;
  recentText: string;
  lastUserMessage?: string;
  lastCharMessage?: string;
  narrativeHealth?: NarrativeHealthReport;
  maxZone3Tokens?: number;
  registry?: EntityRegistry;
}

export function buildZone3TransientTail(options: Zone3BuildOptions): string {
  return buildZone3TransientTailWithStats(options).text;
}

export function buildZone3TransientTailWithStats(options: Zone3BuildOptions): { text: string; stats: Zone3BuildStats } {
  const {
    card,
    extraCastCards = [],
    state,
    preset,
    recalledLore,
    allLoreEntries,
    recalledCardPassages = [],
    recalledMemoryBooks = [],
    registry,
    budgetDroppedLore = [],
    recentText,
    lastUserMessage,
    lastCharMessage,
    narrativeHealth,
    maxZone3Tokens,
  } = options;
  const charName = card.identity.nickname || card.identity.name;
  const groupMembers = [charName, ...extraCastCards.map((c) => c.identity.nickname || c.identity.name)];

  const flatVars: Record<string, number | string | boolean> = {};
  for (const [actor, stats] of Object.entries(state.stats)) {
    for (const [k, v] of Object.entries(stats)) {
      flatVars[k] = v;
      flatVars[`${actor}.${k}`] = v;
    }
  }

  // Include constant lore entries with Zone 3 positions (2=an_top, 3=an_bottom, 4=in_chat/@D)
  // across all active tiers (including Persona & Global constant lore) while respecting mutes!
  const constLorePool = allLoreEntries ?? card.loreBook.entries;
  const zone3ConstantLore = constLorePool.filter((e) => {
    const effectiveEnabled = state.loreOverrides[e.id] ?? e.enabled;
    if ((state.workingContextMutes?.[e.id] ?? 0) > 0) return false;
    const isPersonaOrGlobalConst = e.scope === "persona" || e.scope === "global";
    const isZone3Pos = e.position === 2 || e.position === 3 || e.position === 4 || isPersonaOrGlobalConst;
    return (
      effectiveEnabled &&
      e.constant &&
      isZone3Pos &&
      e.content.trim().length > 0 &&
      evaluateGate(e.gate, state, registry)
    );
  });
  const zone3ConstLoreTokens = zone3ConstantLore.reduce((acc, e) => acc + estimateTokens(`[${e.title}] ${e.content}`), 0);

  // Collect dynamic outlet entries (position=7) and deduplicate Zone 3 constant + recalled lore
  const dynamicOutlets: Record<string, string> = {};
  const normalRecalledLore: CompiledLoreEntry[] = [];
  const seenLoreIds = new Set<string>();
  for (const e of [...zone3ConstantLore, ...recalledLore]) {
    if (seenLoreIds.has(e.id)) continue;
    seenLoreIds.add(e.id);
    if (e.position === 7 && e.outletName) {
      const prev = dynamicOutlets[e.outletName];
      dynamicOutlets[e.outletName] = prev ? `${prev}\n${e.content}` : e.content;
    } else {
      normalRecalledLore.push(e);
    }
  }

  const macroCtx: MacroContext = {
    charName,
    userName: state.currentPersona.name,
    personaDescription: state.currentPersona.description,
    groupMembers,
    vars: flatVars,
    outlets: dynamicOutlets,
    worldTime: state.worldTimeLabel,
    worldDate: `Day ${state.day}`,
    lastUserMessage,
    lastCharMessage,
  };

  // Track sections with priority (1 = essential / never drop, 2 = important, 3 = droppable first under tight budget)
  const sections: Array<{ text: string; priority: 1 | 2 | 3 }> = [];
  const pushSection = (text: string, priority: 1 | 2 | 3) => {
    if (text) sections.push({ text, priority });
  };

  // 1. Deterministic <rp_state_frame>
  const activeFlags = Object.entries(state.flags)
    .filter(([, v]) => Boolean(v))
    .map(([k]) => k)
    .sort();
  const sortedMilestones = Array.from(state.milestones).sort();

  const compactState: Record<string, unknown> = {
    stage: state.era || undefined,
    turn: state.turn,
    tension: typeof state.sceneTension === "number" ? state.sceneTension : undefined,
    time: state.worldTimeLabel || undefined,
    location: state.location || undefined,
    adjacentRoutes: formatLocalTopology(state) || undefined,
    objective: state.sceneObjective || undefined,
    presentNpcs: state.presentNpcs.length > 0 ? state.presentNpcs : undefined,
    milestones: sortedMilestones.length > 0 ? sortedMilestones : undefined,
    flags: activeFlags.length > 0 ? activeFlags : undefined,
    clocks:
      Object.keys(state.clocks).length > 0
        ? Object.values(state.clocks)
            .sort((a, b) => a.clockId.localeCompare(b.clockId))
            .map((c) => `${c.label}:${c.value}/${c.max}${c.completed ? "(done)" : ""}`)
        : undefined,
    factions:
      Object.keys(state.factions).length > 0
        ? Object.values(state.factions)
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((f) => `${f.name}:standing=${f.standing},heat=${f.heat}/6`)
        : undefined,
    stats: Object.keys(state.stats).length > 0 ? state.stats : undefined,
    inventory: Object.keys(state.inventory).length > 0 ? state.inventory : undefined,
    cfsm:
      Object.keys(state.cfsmStates).length > 0
        ? Object.fromEntries(
            Object.keys(state.cfsmStates)
              .sort()
              .map((actor) => [
                actor,
                Object.fromEntries(
                  Object.keys(state.cfsmStates[actor]!)
                    .sort()
                    .map((axis) => [axis, state.cfsmStates[actor]![axis]!.state]),
                ),
              ]),
          )
        : undefined,
    conditions:
      Object.keys(state.conditions).length > 0
        ? Object.values(state.conditions)
            .sort((a, b) => a.id.localeCompare(b.id))
            .map(
              (c) =>
                `${c.actorId}:${c.label}${c.remainingTurns !== null ? `(${c.remainingTurns}t)` : ""}${c.effect ? `[${c.effect}]` : ""}`,
            )
        : undefined,
    lastRoll:
      state.lastRoll && state.turn - state.lastRoll.turn <= 1
        ? (() => {
            const lr = state.lastRoll!;
            const validDc = typeof lr.dc === "number" && Number.isFinite(lr.dc);
            const outcome =
              lr.critical === "nat_max"
                ? " CRITICAL_SUCCESS"
                : lr.critical === "nat_min"
                  ? " CRITICAL_FAILURE"
                  : validDc && lr.success === true
                    ? " SUCCESS"
                    : validDc && lr.success === false
                      ? " FAILURE"
                      : "";
            return `${lr.actor ? `${lr.actor} ` : ""}${lr.expression}=${lr.total}${validDc ? `/DC${lr.dc}` : ""}${outcome}${lr.reason ? ` (${lr.reason})` : ""}`;
          })()
        : undefined,
  };
  pushSection(`<rp_state_frame>\n${stableStringify(compactState)}\n</rp_state_frame>`, 1);

  // 1b. Last-round state delta highlight (ported from dsh-tavern foreground-variable-changes.js)
  const recentAudit = state.auditLog
    .filter((a) => a.turn >= Math.max(0, state.turn - 1) && a.summary.trim().length > 0)
    .slice(-3);
  if (recentAudit.length > 0) {
    pushSection(
      `<rp_recent_changes>\nRecent state changes (write this turn respecting these latest values):\n${recentAudit
        .map((a) => `- [T${a.turn}] ${a.summary}`)
        .join("\n")}\n</rp_recent_changes>`,
      1,
    );
  }

  // 1c. Unified Drama Director (<rp_drama_beat>): converges active Storylets, filled Clocks,
  //     matured NPC Agendas, due Foresights, critical Dice Rolls, and extreme Bond tension
  //     into ONE high-salience narrative beat so every subsystem visibly drives the story.
  const dramaBeats: string[] = [];
  const activeStoryletsForBeat = evaluateActiveStorylets(state);
  const xrayStoryletTitles: string[] = activeStoryletsForBeat.slice(0, 2).map((st) => st.title);
  for (const st of activeStoryletsForBeat) {
    dramaBeats.push(
      `[STORYLET id="${st.id}"] ${st.title}: ${st.triggerPrompt} (Once played out, record \`storylet_done: ${st.id}\` in [[RP_DELTA]])`,
    );
  }
  // Soft + Hard Hybrid Storylet Director (Drama Llama / Magnet)
  if (activeStoryletsForBeat.length === 0 && state.storylets.size > 0 && state.turn >= 4) {
    const recentLow = (recentText ?? "").toLowerCase();
    const locLow = (state.location ?? "").toLowerCase();
    let bestSoft: { st: StoryletEntry; score: number } | null = null;
    for (const st of state.storylets.values()) {
      if (st.status !== "armed") continue;
      if (st.gate?.minTurn !== undefined && state.turn < st.gate.minTurn) continue;
      if (st.gate?.forbiddenFlags?.some((f) => Boolean(state.flags[f]))) continue;
      if (st.gate?.requiredLocations?.length && !st.gate.requiredLocations.some((rl) => locLow.includes(rl.toLowerCase()))) continue;
      if (st.gate?.statChecks?.length && !evaluateGate({ statChecks: st.gate.statChecks }, state, registry)) continue;
      let score = 0;
      if (state.turn >= 18) score += 25;
      else if (state.turn >= 12) score += 18;
      else if (state.turn >= 6) score += 10;
      const rawText = `${st.title} ${st.triggerPrompt}`;
      const kwSet = new Set<string>();
      for (const m of rawText.match(/[a-zA-Z]{4,}/g) ?? []) kwSet.add(m.toLowerCase());
      for (const run of rawText.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
        for (let i = 0; i <= run.length - 2 && kwSet.size < 20; i++) {
          kwSet.add(run.slice(i, i + 2));
        }
      }
      let hits = 0;
      for (const kl of kwSet) {
        if (recentLow.includes(kl) || locLow.includes(kl)) hits += 1;
      }
      score += Math.min(45, hits * 15);
      if (st.gate?.requiredFlags?.some((f) => Boolean(state.flags[f]))) score += 20;
      const hasFlagBoost = Boolean(st.gate?.requiredFlags?.some((f) => Boolean(state.flags[f])));
      if ((hits >= 2 || (hits >= 1 && hasFlagBoost)) && score >= 55 && (!bestSoft || score > bestSoft.score)) {
        bestSoft = { st, score };
      }
    }
    if (bestSoft) {
      xrayStoryletTitles.push(bestSoft.st.title);
      dramaBeats.push(
        `[STORYLET READY id="${bestSoft.st.id}"] ${bestSoft.st.title}: ${bestSoft.st.triggerPrompt} (Weave organically when natural; mark \`storylet_done: ${bestSoft.st.id}\` once played out)`,
      );
    }
  }
  // Choice Consequence Echoes
  if (state.consequences.size > 0) {
    const recentLow = `${recentText ?? ""} ${state.location} ${state.presentNpcs.join(" ")}`.toLowerCase();
    for (const echo of state.consequences.values()) {
      if (echo.status !== "pending") continue;
      const age = state.turn - echo.plantedTurn;
      if (age < 3) continue;
      const entityHit = echo.entities.some((e) => e && recentLow.includes(e.toLowerCase()));
      const highWeightDue = echo.weight === "high" && age >= 8;
      if (entityHit || highWeightDue) {
        dramaBeats.push(
          `[CONSEQUENCE ECHO id="${echo.id}" from T${echo.plantedTurn}] Past choice "${echo.choice}" -> ripple: ${echo.consequence} (Mark \`echo_done: ${echo.id}\` once surfaced)`,
        );
      }
    }
  }
  for (const clk of Object.values(state.clocks)) {
    if (clk.completed && (clk.completedTurn === undefined || state.turn - clk.completedTurn <= 1)) {
      dramaBeats.push(`[CLOCK FULL id="${clk.clockId}"] "${clk.label}" (${clk.value}/${clk.max}) has reached fruition — depict its consequence!`);
    }
  }
  const recentLowForAg = (recentText ?? "").toLowerCase();
  for (const ag of Object.values(state.npcAgendas)) {
    if (typeof ag.etaTurns === "number" && ag.etaTurns <= 0) {
      dramaBeats.push(`[OFF-SCREEN AGENDA MATURED] ${ag.actorId} [DUE/ARRIVING NOW] has completed "${ag.goal}" (${ag.currentActivity}) — let the ripple surface in-scene!`);
    } else if (ag.actorId.length >= 2 && recentLowForAg.includes(ag.actorId.toLowerCase())) {
      const etaSuffix = typeof ag.etaTurns === "number" && ag.etaTurns > 0 ? `, ETA ${ag.etaTurns}t` : "";
      dramaBeats.push(`[OFF-SCREEN AGENDA IN PROGRESS] ${ag.actorId} is pursuing "${ag.goal}" (${ag.currentActivity}${etaSuffix}) — keep their off-screen trajectory consistent.`);
    }
  }
  for (const hook of state.foresights.values()) {
    if (hook.status !== "open") continue;
    const clockDue = Boolean(hook.dueClockId && state.clocks[hook.dueClockId]?.completed);
    const longOverdue = state.turn - hook.plantedTurn >= 10;
    if (clockDue || longOverdue) {
      dramaBeats.push(`[FORESIGHT DUE id="${hook.id}"] "${hook.summary}"${hook.triggerHint ? ` (hint: ${hook.triggerHint})` : ""} — weave a payoff or escalation naturally.`);
    }
  }
  if (state.lastRoll && state.turn - state.lastRoll.turn <= 1 && state.lastRoll.critical) {
    const critLabel = state.lastRoll.critical === "nat_max" ? "CRITICAL SUCCESS" : "CRITICAL FAILURE";
    dramaBeats.push(`[DICE ${critLabel}] ${state.lastRoll.expression}=${state.lastRoll.total}${state.lastRoll.reason ? ` (${state.lastRoll.reason})` : ""} — make this dramatic swing unmistakable!`);
  }
  for (const pb of Object.values(state.pairBonds)) {
    const sinceCrisis = pb.lastCrisisTurn !== undefined ? state.turn - pb.lastCrisisTurn : null;
    if (sinceCrisis !== null && sinceCrisis > 1 && sinceCrisis < 3) continue;
    if (pb.tension <= -60) {
      dramaBeats.push(`[RELATIONSHIP RIFT] ${pb.actorA} ↔ ${pb.actorB} (${pb.stance}, tension ${pb.tension}) is at breaking point.`);
    } else if (pb.tension >= 60) {
      dramaBeats.push(`[DEEP BOND] ${pb.actorA} ↔ ${pb.actorB} (${pb.stance}, tension +${pb.tension}) strongly influences their loyalties.`);
    }
  }
  for (const prom of selectDueCommitments(state, recentText, registry)) {
    dramaBeats.push(
      `[COMMITMENT DUE id="${prom.id}"] ${prom.actor} promised ${prom.target}: "${prom.promise}"${prom.dueLabel ? ` (${prom.dueLabel})` : ""} — honor, negotiate, or conspicuously break it (mark \`promise_done:\` / \`promise_broken:\` in [[RP_DELTA]]).`,
    );
  }
  for (const fac of selectFactionPressures(state)) {
    dramaBeats.push(
      `[FACTION PRESSURE] ${fac.name} (standing ${fac.standing}, heat ${fac.heat}/6${fac.note ? `, ${fac.note}` : ""}) — let faction agents, rumors, or scrutiny press in organically.`,
    );
  }
  // Unified Salience-Ranked Drama Director: prevents any single ledger from starving critical beats
  const salienceCandidates: SalienceCandidate[] = dramaBeats.map((line, i) => {
    const source: SalienceCandidate["source"] =
      line.startsWith("[DICE ") ? "dice_crit"
      : line.startsWith("[CLOCK FULL") ? "clock"
      : line.startsWith("[STORYLET") ? "storylet"
      : line.startsWith("[OFF-SCREEN AGENDA") ? "agenda"
      : line.startsWith("[COMMITMENT DUE") ? "commitment"
      : line.startsWith("[CONSEQUENCE ECHO") ? "consequence"
      : line.startsWith("[FORESIGHT DUE") ? "foresight"
      : line.startsWith("[FACTION PRESSURE") ? "faction"
      : "bond";
    const urgency =
      source === "dice_crit" ? 10
      : source === "clock" ? 9.5
      : line.startsWith("[STORYLET id=") ? 9.0
      : source === "agenda" ? 8.5
      : source === "commitment" ? 8.2
      : source === "faction" ? 8.0
      : source === "bond" ? 7.5
      : source === "consequence" ? 7.0
      : source === "foresight" ? 6.5
      : 6.2;
    const idMatch = /id="([^"]+)"/.exec(line);
    const agMatch = /^\[OFF-SCREEN AGENDA (?:MATURED|IN PROGRESS)\]\s+([^\s]+)/.exec(line);
    return {
      id: idMatch?.[1] ?? `beat_${i}`,
      source,
      entities: registry ? registry.scanEntities(line) : [],
      urgency,
      renderedLine: line,
      dedupId: source === "foresight" ? idMatch?.[1] : source === "agenda" ? agMatch?.[1] : undefined,
    };
  });
  const sceneRegisterForDirector = classifySceneRegister(state, recentText);
  const salientResult = selectSalientDramaBeats({
    candidates: salienceCandidates,
    state,
    register: sceneRegisterForDirector,
    recentText,
    registry,
    maxBeats: state.responseLength === "concise" ? 2 : state.responseLength === "standard" ? 4 : 6,
    maxPerSource: 2,
  });
  if (salientResult.beats.length > 0) {
    pushSection(
      `<rp_drama_beat>\nActive world-state triggers to weave naturally into this turn (salience-ranked):\n${salientResult.beats.map((b) => `- ${b}`).join("\n")}\n</rp_drama_beat>`,
      1,
    );
  }
  const encFrame = formatEncounterFrame(state.encounter, state.conditions);
  if (encFrame) {
    pushSection(encFrame, 1);
  }

  // 2. Mid-session persona switch & active disguise notice (keeps Zone 1 frozen)
  if (state.personaChangedMidSession) {
    const cp = state.currentPersona;
    const pDetails: string[] = [
      `Active player persona OVERRIDES Zone 1's initial persona: ${cp.name}${cp.title ? ` (${cp.title})` : ""}${cp.pronouns ? ` [${cp.pronouns}]` : ""}`,
    ];
    if (cp.description.trim()) pDetails.push(`Description: ${cp.description.trim()}`);
    if (cp.appearance?.trim()) pDetails.push(`Appearance: ${cp.appearance.trim()}`);
    if (cp.voiceStyle?.trim()) pDetails.push(`Voice Style: ${cp.voiceStyle.trim()}`);
    if (cp.skills && cp.skills.length > 0) {
      pDetails.push(
        `Skills: ${cp.skills.map((sk) => `${sk.name}${sk.level ? `(${sk.level})` : ""}${sk.modifier !== undefined ? ` ${sk.modifier >= 0 ? "+" : ""}${sk.modifier}` : ""}`).join(", ")}`,
      );
    }
    pushSection(`<rp_persona_active>\n${pDetails.join("\n")}\n</rp_persona_active>`, 1);
  }
  if (state.currentPersona.disguise?.active) {
    const d = state.currentPersona.disguise;
    const seenList = d.seenThroughBy.length > 0 ? d.seenThroughBy.join(", ") : "(none)";
    const dLines = [
      `Cover Name: ${d.coverName}`,
      `Cover Identity: ${d.coverIdentity}`,
      ...(d.coverAppearance ? [`Cover Appearance: ${d.coverAppearance}`] : []),
      `Seen Through By: ${seenList}`,
      `Epistemic Rule: Any NPC NOT listed in "Seen Through By" MUST perceive and address the player strictly as "${d.coverName}" (${d.coverIdentity}) and cannot recognize their true identity unless uncovered in-scene.`,
    ];
    pushSection(`<rp_persona_disguise>\n${dLines.join("\n")}\n</rp_persona_disguise>`, 1);
  }

  // 3. Recalled Lore + Memory Books + Bi-Temporal Facts (with Epistemic Blind Spots) + RoleMemo DualMem Beliefs + Foresights
  const recalledSections: string[] = [];
  const pinnedIds = new Set<string>();
  const activePins = (state.workingContextPins ?? []).filter((p) => p.remainingTurns > 0 && p.text.trim());
  if (activePins.length > 0) {
    const pinText = activePins
      .map((p) => {
        pinnedIds.add(p.id);
        const body = evaluateMacros(p.text, macroCtx).trim();
        return `[置顶 · ${p.title} | 剩${p.remainingTurns}轮] ${body}`;
      })
      .join("\n\n");
    recalledSections.push(`## Player-Pinned Working Context (Explicitly Focused for This Turn)\n${pinText}`);
  }

  const dedupedLore = normalRecalledLore.filter((e) => !pinnedIds.has(e.id));
  if (dedupedLore.length > 0) {
    const wiFmt = preset?.utilityPrompts.wiFormat;
    const loreText = dedupedLore
      .map((e) => {
        const rawBody = evaluateMacros(e.content, macroCtx).trim();
        const body = applyPromptRegexRules(rawBody, card.promptRegexRules, 5, macroCtx);
        if (!body) return "";
        if (wiFmt && wiFmt.includes("{0}")) {
          return wiFmt.replace(/\{0\}/g, () => `[${e.title}] ${body}`);
        }
        return `[${e.title}] ${body}`;
      })
      .filter(Boolean)
      .join("\n");
    if (loreText) recalledSections.push(`## World Lore\n${loreText}`);
  }

  const dedupedPassages = recalledCardPassages.filter((p) => !pinnedIds.has(p.id));
  if (dedupedPassages.length > 0) {
    const cardText = dedupedPassages
      .map((p) => `[卡体原文 · ${p.chapterPath}] ${evaluateMacros(p.text, macroCtx).trim()}`)
      .join("\n\n");
    if (cardText) recalledSections.push(`## Card Knowledge Passages (Verbatim Evidence)\n${cardText}`);
  }

  if (recalledMemoryBooks.length > 0) {
    const bookText = recalledMemoryBooks
      .map((b) => `- [${b.title} | T${b.turnRange[0]}-T${b.turnRange[1]}] ${b.summary}`)
      .join("\n");
    recalledSections.push(`## Archived Story Chapters (Memory Books)\n${bookText}`);
  }

  let xrayKnownFactCount = 0;
  let xrayBlindSpotCount = 0;
  const activeFacts = selectFactsForZone3(state, recentText, 14, 12, registry);
  if (activeFacts.length > 0) {
    const epistemicActors = state.presentNpcs.length > 0 ? state.presentNpcs : (charName ? [charName] : []);
    const rawPartition = partitionEpistemicFacts(activeFacts, epistemicActors, registry);
    const personaName = state.currentPersona?.name?.trim() || "";
    const known: typeof rawPartition.known = [];
    const blindSpots = [...rawPartition.blindSpots];
    for (const f of rawPartition.known) {
      const playerKnows =
        f.witnessIds === "public" ||
        isFactVisibleToActor(f, "player", registry) ||
        (Boolean(personaName) && isFactVisibleToActor(f, personaName, registry));
      if (!playerKnows) {
        blindSpots.push({ fact: f, ignorantNpcs: ["Player"] });
      } else {
        known.push(f);
      }
    }
    xrayKnownFactCount = known.length;
    xrayBlindSpotCount = blindSpots.length;
    if (known.length > 0) {
      recalledSections.push(
        `## Established Facts\n${known.map((f) => `- [${f.id} | T${f.validFromTurn}] ${f.statement}`).join("\n")}`,
      );
    }
    if (blindSpots.length > 0) {
      recalledSections.push(
        `## Epistemic Access Boundaries (List-First Isolation: characters listed below CANNOT know, hear, or act on these facts)\n${blindSpots
          .map((b) => `- [${b.fact.id}] [HIDDEN FROM: ${b.ignorantNpcs.join(", ")}] ${b.fact.statement}`)
          .join("\n")}`,
      );
    }
  }

  // RoleMemo DualMem Character Beliefs with HEART-Bench Per-Character Perspective Filtering:
  // Avoid mixing off-screen characters' private beliefs into present characters' decision context!
  if (state.beliefs.length > 0) {
    const presentSet = new Set(
      state.presentNpcs.map((n) => (registry ? registry.resolveCanonical(n).toLowerCase() : n.toLowerCase())),
    );
    const charCanonLow = (registry ? registry.resolveCanonical(charName) : charName).toLowerCase();
    const recentLower = recentText.toLowerCase();
    const recentCanonEntities = registry ? new Set(registry.scanEntities(recentText).map((e) => e.toLowerCase())) : null;
    const relevantBeliefs = selectRelevantBeliefs(state, recentText, 10, registry)
      .filter((b) => {
        if (presentSet.size === 0) return true;
        const actorLower = b.actorId.toLowerCase();
        const actorCanon = (registry ? registry.resolveCanonical(b.actorId) : b.actorId).toLowerCase();
        if (presentSet.has(actorLower) || presentSet.has(actorCanon) || actorCanon === charCanonLow) return true;
        if (recentCanonEntities && recentCanonEntities.has(actorCanon)) return true;
        return recentLower.includes(actorLower) || recentLower.includes(actorCanon);
      })
      .slice(0, 6);
    if (relevantBeliefs.length > 0) {
      recalledSections.push(
        `## Character Beliefs (DREAM ABC) · DualMem\n${relevantBeliefs
          .map((b) => {
            const tone = b.emotionalTone ? ` [${b.emotionalTone}]` : "";
            const subtext = b.subjectiveInsight ? ` | inner subtext: ${b.subjectiveInsight}` : "";
            return `- ${b.actorId} → ${b.target} [T${b.turn}]: ${b.belief}${tone} (because: ${b.activatingEvent})${subtext}`;
          })
          .join("\n")}`,
      );
    }
  }

  const activeForesights = selectActiveForesights(state, recentText, 3, registry).filter(
    (h) => !salientResult.surfacedForesightIds.has(h.id),
  );
  if (activeForesights.length > 0) {
    recalledSections.push(
      `## Open Foresights\n${activeForesights.map((h) => `- [${h.id}] ${h.summary}${h.triggerHint ? ` (hint: ${h.triggerHint})` : ""}`).join("\n")}`,
    );
  }

  if (recalledSections.length > 0) {
    pushSection(`<rp_recalled_context>\n${recalledSections.join("\n\n")}\n</rp_recalled_context>`, 1);
  }

  // 3b. Lightweight Worldbook Title Hints for budget-dropped entries (<=256 tokens, ported from dsh-tavern)
  if (budgetDroppedLore.length > 0) {
    const seenTitles = new Set<string>();
    const hintTitles: string[] = [];
    let usedHintTokens = 28;
    for (const item of budgetDroppedLore) {
      const title = Array.from(String(item.title || "").trim()).slice(0, 80).join("");
      if (!title || seenTitles.has(title)) continue;
      const cost = estimateTokens(title) + 2;
      if (usedHintTokens + cost > 256 || hintTitles.length >= 12) break;
      seenTitles.add(title);
      hintTitles.push(title);
      usedHintTokens += cost;
    }
    if (hintTitles.length > 0) {
      pushSection(
        `<lorebook_title_hints>\n可能用到的世界书条目（超出预算未自动展开，如需细节可调用 rp_recall(action="read", query="标题") 按需查阅）：${hintTitles.join("、")}\n</lorebook_title_hints>`,
        3,
      );
    }
  }

  // 3c. Dynamic Scene Physical State & Spatial Occlusion (attire / wounds / holding / position)
  const presentLowerSet = new Set([
    ...state.presentNpcs.map((n) => n.toLowerCase()),
    state.currentPersona.name.toLowerCase(),
    "player",
  ]);
  const visiblePhysical = Object.values(state.physicalState).filter(
    (ps) => state.presentNpcs.length === 0 || presentLowerSet.has(ps.actorId.toLowerCase()) || ps.actorId.toLowerCase() === charName.toLowerCase(),
  );
  if (visiblePhysical.length > 0 || state.spatialNotes.trim()) {
    const physLines = visiblePhysical.slice(0, 6).map((ps) => {
      const effAttire = ps.attire || ps.outfit;
      const effPosition = ps.position || ps.posture;
      const attrs = [
        effAttire ? `attire=${effAttire}` : null,
        ps.condition ? `condition=${ps.condition}` : null,
        ps.holding ? `holding=${ps.holding}` : null,
        effPosition ? `position=${effPosition}` : null,
      ]
        .filter(Boolean)
        .join(" | ");
      return `- ${ps.actorId}: ${attrs}`;
    });
    if (state.spatialNotes.trim()) {
      physLines.push(`- Space/Occlusion: ${state.spatialNotes.trim()}`);
    }
    pushSection(
      `<rp_physical_scene>\nRespect physical continuity, line-of-sight, and audio occlusion (no teleportation or telepathic eavesdropping):\n${physLines.join("\n")}\n</rp_physical_scene>`,
      1,
    );
  }

  // 3d. Living World: Off-Screen NPC Agendas & NPC<->NPC Pair Bonds (narrator-only awareness)
  const isLivingWorldArchetype =
    state.archetype === "ensemble" || state.archetype === "epic-saga" || state.archetype === "mystery";
  const agendaList = Object.values(state.npcAgendas)
    .filter((ag) => !salientResult.surfacedAgendaActors.has(ag.actorId.toLowerCase()))
    .slice(0, 5);
  const relevantBonds = Object.values(state.pairBonds)
    .filter(
      (b) =>
        state.presentNpcs.length === 0 ||
        presentLowerSet.has(b.actorA.toLowerCase()) ||
        presentLowerSet.has(b.actorB.toLowerCase()),
    )
    .slice(0, 5);
  const allowLivingWorld =
    isLivingWorldArchetype || extraCastCards.length > 0 || agendaList.length > 0 || relevantBonds.length > 0;
  if (allowLivingWorld && (agendaList.length > 0 || relevantBonds.length > 0)) {
    const lwLines: string[] = [];
    for (const ag of agendaList) {
      const etaTag =
        ag.etaTurns === 0
          ? " [DUE/ARRIVING NOW]"
          : typeof ag.etaTurns === "number" && ag.etaTurns > 0
            ? ` [ETA: ${ag.etaTurns}t]`
            : "";
      lwLines.push(`- Off-screen Agenda (${ag.actorId}${etaTag}): ${ag.currentActivity} (goal: ${ag.goal})`);
    }
    for (const bond of relevantBonds) {
      lwLines.push(`- NPC Bond (${bond.actorA} <-> ${bond.actorB}): ${bond.stance} (tension ${bond.tension}) — ${bond.note}`);
    }
    pushSection(
      `<rp_living_world>\nBackground world continuity (off-screen agendas are narrator-only; never let ignorant present NPCs know them until revealed):\n${lwLines.join("\n")}\n</rp_living_world>`,
      2,
    );
  }


  // 3d-2. High-Salience Character Directives (Behavioral Anchors: CFSM Stage Ladders + Item Affordances)
  const charDirLines: string[] = [];
  for (const [actor, axes] of Object.entries(state.cfsmStates)) {
    const actorLow = actor.toLowerCase();
    const isRelevant =
      state.presentNpcs.length === 0 ||
      presentLowerSet.has(actorLow) ||
      actorLow === charName.toLowerCase() ||
      (recentText && recentText.toLowerCase().includes(actorLow));
    if (!isRelevant) continue;
    for (const [axis, rec] of Object.entries(axes)) {
      const def = state.cfsmDefs[actor]?.[axis];
      const ladder =
        def && def.states.length >= 2
          ? def.states.map((st) => (st === rec.state ? `[${st}]` : st)).join(" → ")
          : `[${rec.state}]`;
      charDirLines.push(`- ${actor} · ${axis}阶段：${ladder}（请严格按当前括号内阶段态度演绎，循序渐进，不越级突变）`);
    }
  }
  for (const [actor, invMap] of Object.entries(state.inventory)) {
    const actorLow = actor.toLowerCase();
    const isRelevant =
      actorLow === "player" ||
      actorLow === state.currentPersona.name.toLowerCase() ||
      presentLowerSet.has(actorLow) ||
      actorLow === charName.toLowerCase();
    if (!isRelevant) continue;
    const items = Object.entries(invMap)
      .filter(([, qty]) => qty > 0)
      .slice(0, 8)
      .map(([item, qty]) => {
        const note = state.inventoryNotes?.[actor]?.[item];
        return `${item}×${qty}${note ? `（${note}）` : ""}`;
      });
    if (items.length > 0) {
      const label = actorLow === "player" ? `玩家(${state.currentPersona.name})` : actor;
      charDirLines.push(`- ${label} 随身持有：${items.join("、")}`);
    }
  }
  if (charDirLines.length > 0) {
    pushSection(
      `<rp_character_directives>\nActive character stances & item affordances (honor these organically in prose):\n${charDirLines.slice(0, 12).join("\n")}\n</rp_character_directives>`,
      1,
    );
  }

  // 3e. ContextEcho Voice & Backbone Anchors (Anti-Drift + Anti-Sycophancy, <=90 tokens for focal characters)
  const anchorEntries = Object.values(state.voiceAnchors).filter(
    (a) =>
      state.presentNpcs.length === 0 ||
      presentLowerSet.has(a.actorId.toLowerCase()) ||
      a.actorId.toLowerCase() === charName.toLowerCase(),
  );
  const profileVoiceAnchors = card.worldProfile?.voiceAnchors ?? [];
  if (anchorEntries.length === 0 && profileVoiceAnchors.length > 0) {
    for (const a of profileVoiceAnchors) {
      if (
        state.presentNpcs.length === 0 ||
        presentLowerSet.has(a.actorId.toLowerCase()) ||
        a.actorId.toLowerCase() === charName.toLowerCase()
      ) {
        anchorEntries.push(a);
      }
    }
  }
  const hasExplicitVoiceAnchors =
    Object.keys(state.voiceAnchors).length > 0 || profileVoiceAnchors.length > 0;
  if (anchorEntries.length === 0 && (state.turn >= 12 || hasExplicitVoiceAnchors)) {
    const fallbackAnchor = extractHeuristicVoiceAnchor(card);
    if (fallbackAnchor) anchorEntries.push(fallbackAnchor);
  }
  if (anchorEntries.length > 0) {
    const vaLines = anchorEntries.slice(0, 3).map((a) => {
      const quotes = a.speechSamples.length > 0 ? ` | voice: ${a.speechSamples.slice(0, 2).map((q) => `“${q}”`).join(" / ")}` : "";
      const taboo = a.tabooBehaviors ? ` | never: ${a.tabooBehaviors}` : "";
      return `- ${a.actorId}: ${a.backbone}${quotes}${taboo}`;
    });
    pushSection(
      `<rp_voice_anchors>\nMaintain distinct character speech cadence and non-negotiable backbone (never flatten into generic AI tone or unearned compliance):\n${vaLines.join("\n")}\n</rp_voice_anchors>`,
      1,
    );
  }

  // 4. Optional Director Pacing, Active Storylets, Genuine Narrative Health Guards & Active Director Notes
  const hasActiveClocks = Object.values(state.clocks).some((c) => !c.completed);
  const pacingCue =
    state.pacingMode === "dramatic" && !hasActiveClocks
      ? "Pacing cue: Maintain taut narrative momentum — surface tensions organically and end beats with compelling hooks for player agency."
      : PACING_HINTS[state.pacingMode];
  const lengthCue =
    state.responseLength === "concise"
      ? "Length cue: Keep this reply crisp and punchy (~200-350字 / ~120-220 words, 2-3 short paragraphs)."
      : state.responseLength === "novel"
        ? "Length cue: Write an immersive novel-length scene (~650-1000字 / ~450-700 words) rich in concrete sensory detail and subtext."
        : null;
  const povCue =
    state.narrativePov === "second"
      ? "POV cue: Narrate strictly in second person (你/you) for the player's perspective."
      : state.narrativePov === "third"
        ? "POV cue: Narrate in literary third person."
        : state.narrativePov === "first_char"
          ? "POV cue: Narrate from the character's first-person perspective."
          : null;
  const runtimeSlopHits =
    narrativeHealth?.runtimeSlopPhrases ??
    (recentText ? detectRuntimeSlop(recentText.split(/\n{2,}/)).phrases : []);
  const autoSlopHits = detectRepeatedCliches(recentText);
  const combinedBans = Array.from(
    new Set([...(state.bannedPhrases ?? []), ...runtimeSlopHits, ...autoSlopHits]),
  ).slice(0, 12);
  const banCue =
    combinedBans.length > 0
      ? (state.bannedPhrases && state.bannedPhrases.length > 0
          ? `Keep sensory imagery fresh and varied; steer clear of custom banned terms (${state.bannedPhrases.slice(0, 6).join(" / ")}).`
          : `Vary sentence rhythm and concrete sensory details so prose stays crisp and non-repetitive.`)
      : null;
  const activeStorylets = evaluateActiveStorylets(state);
  const pointInTimeOverride =
    state.turn >= 4 &&
    ((state.initialLocation && state.location && state.location !== state.initialLocation) || state.era.trim().length > 0)
      ? "Continuity override: Current <rp_state_frame> location, time, and physical state strictly supersede any opening-scene situation written in the static character card."
      : null;
  const trimmedUser = (lastUserMessage ?? "").trim();
  const shortInputCue =
    trimmedUser.length > 0 &&
    trimmedUser.length <= 16 &&
    !trimmedUser.startsWith("[OOC") &&
    state.responseLength !== "concise"
      ? "Mobile brief-input cue: The player sent a short cue; maintain full literary prose depth, sensory grounding, and proactive scene momentum rather than mirroring brevity."
      : null;

  // Anti-Godmoding Guard (default ON)
  const antiGodmodingCue =
    state.antiGodmoding !== false
      ? evaluateMacros(
          "Player Agency: NEVER speak, think, decide, or perform decisive actions for {{user}}; leave clear space for {{user}} to react.",
          macroCtx,
        )
      : null;

  // Anti-Sycophancy Friction Rule (fires when any present NPC is guarded/hostile in CFSM, has negative affinity, or high suspicion/alert)
  const activeNpcList = state.presentNpcs.length > 0 ? state.presentNpcs : [charName];
  const isActorPresent = (actor: string) =>
    activeNpcList.some((n) =>
      registry ? registry.sameEntity(n, actor) : n.toLowerCase() === actor.toLowerCase(),
    );
  const GUARDED_CFSM_RE =
    /guarded|wary|hostile|suspicious|cold|distrust|antagonistic|resentful|aloof|bitter|defensive|icy|fearful|戒备|敌对|冷淡|警惕|怀疑|敌意|防备|厌恶|排斥|疏离|敌视|冰冷|愤恨/i;
  const AFFINITY_STAT_RE =
    /affection|affinity|trust|favor|favour|bond|relation|liking|loyalty|friendship|respect|reputation|好感|信任|亲密|关系|友善|信赖|忠诚|声望|亲近/i;
  const INVERSE_HOSTILITY_STAT_RE = /警戒|怀疑|警惕|敌意|猜忌|suspicion|alert|hostility|wariness|distrust/i;
  let hasGuardedPresentNpc = false;
  for (const [actor, axes] of Object.entries(state.cfsmStates)) {
    if (!isActorPresent(actor)) continue;
    for (const rec of Object.values(axes)) {
      if (GUARDED_CFSM_RE.test(rec.state)) {
        hasGuardedPresentNpc = true;
        break;
      }
    }
    if (hasGuardedPresentNpc) break;
  }
  if (!hasGuardedPresentNpc) {
    for (const [actor, statMap] of Object.entries(state.stats)) {
      if (!isActorPresent(actor)) continue;
      for (const [k, v] of Object.entries(statMap)) {
        if (typeof v !== "number") continue;
        if ((v < 0 && AFFINITY_STAT_RE.test(k)) || (v >= 60 && INVERSE_HOSTILITY_STAT_RE.test(k))) {
          hasGuardedPresentNpc = true;
          break;
        }
      }
      if (hasGuardedPresentNpc) break;
    }
  }
  const antiSycophancyCue = hasGuardedPresentNpc
    ? "Character Resistance: Present character(s) remain guarded/hostile — do NOT soften prematurely or agree easily; require earned trust or tangible leverage."
    : null;

  // Multi-NPC Spotlight Director (avoids "polite conference call" syndrome when 2+ NPCs are present)
  const hasManualSpotlight = state.notes.some((n) => /spotlight|焦点|聚焦/i.test(n.text));
  let spotlightCue: string | null = null;
  let primaryFocalNpc = state.presentNpcs[0] || charName;
  if (state.presentNpcs.length >= 2 && !hasManualSpotlight) {
    const talkMap = new Map<string, number>();
    for (const c of [card, ...extraCastCards]) {
      const t = typeof c.identity.talkativeness === "number" ? c.identity.talkativeness : 0.5;
      talkMap.set(c.identity.name.toLowerCase(), t);
      if (c.identity.nickname) talkMap.set(c.identity.nickname.toLowerCase(), t);
      for (const al of c.identity.aliases ?? []) {
        talkMap.set(al.toLowerCase(), t);
      }
    }
    const n = state.presentNpcs.length;
    const userMsgLower = (lastUserMessage ?? "").toLowerCase();
    const mentionedEntities =
      registry && lastUserMessage ? registry.scanEntities(lastUserMessage) : [];
    const encounterCombatants = state.encounter?.combatants.map((c) => c.name) ?? [];
    const dueCommitActors = selectDueCommitments(state, recentText, registry).flatMap((c) => [c.actor, c.target]);
    const matchesAny = (npc: string, list: string[]) =>
      list.some((x) => (registry ? registry.sameEntity(npc, x) : npc.toLowerCase() === x.toLowerCase()));
    const ranked = state.presentNpcs.map((npc, idx) => {
      const talk = talkMap.get(npc.toLowerCase()) ?? 0.5;
      const slot = (idx + state.turn) % n;
      const rotBoost = slot === 0 ? 0.45 : slot === 1 ? 0.2 : 0;
      const directMention =
        (userMsgLower && userMsgLower.includes(npc.toLowerCase())) || matchesAny(npc, mentionedEntities);
      const mentionedBoost = directMention ? 2.0 : 0;
      const encounterBoost = matchesAny(npc, encounterCombatants) ? 1.1 : 0;
      const commitBoost = matchesAny(npc, dueCommitActors) ? 0.75 : 0;
      return { npc, score: talk + rotBoost + mentionedBoost + encounterBoost + commitBoost, idx };
    });
    ranked.sort((a, b) => b.score - a.score || a.idx - b.idx);
    const focalCount = n >= 3 ? 2 : 1;
    const focalNpcs = ranked.slice(0, focalCount).map((r) => r.npc);
    primaryFocalNpc = focalNpcs[0] || primaryFocalNpc;
    spotlightCue = `Spotlight Director: Focus active dialogue and reactions primarily on ${focalNpcs.join(" & ")} this turn; keep other present NPCs brief or reactive rather than taking equal turns.`;
  }

  const staleObjectiveCue =
    state.sceneObjective && state.turn >= 5 && state.turn - (state.objectiveUpdatedTurn ?? 0) >= 6
      ? "Scene objective/stage refresh: If the immediate goal or chapter has moved past the recorded scene objective/stage, update `obj:` and `stage:` in [[RP_DELTA]]."
      : null;

  const noteLines = [
    ...(antiGodmodingCue ? [`- ${antiGodmodingCue}`] : []),
    ...(staleObjectiveCue ? [`- ${staleObjectiveCue}`] : []),
    ...(antiSycophancyCue ? [`- ${antiSycophancyCue}`] : []),
    ...(spotlightCue ? [`- ${spotlightCue}`] : []),
    ...(pointInTimeOverride ? [`- ${pointInTimeOverride}`] : []),
    ...(shortInputCue ? [`- ${shortInputCue}`] : []),
    ...(pacingCue ? [`- ${pacingCue}`] : []),
    ...(lengthCue ? [`- ${lengthCue}`] : []),
    ...(povCue ? [`- ${povCue}`] : []),
    ...(banCue ? [`- ${banCue}`] : []),
    ...(narrativeHealth?.antiRepetitionCue ? [`- ${narrativeHealth.antiRepetitionCue}`] : []),
    ...(narrativeHealth?.antiStagnationCue ? [`- ${narrativeHealth.antiStagnationCue}`] : []),
    ...state.notes.map((n) => `- ${n.text}`),
  ];
  if (noteLines.length > 0) {
    pushSection(`<rp_director_note>\n${noteLines.join("\n")}\n</rp_director_note>`, 1);
  }

  // 4b. Optional Inner Monologue cue (styled cleanly by Markdown transformer)
  if (state.innerMonologue) {
    pushSection(
      `<rp_monologue_cue>\nBefore the visible narrative prose, briefly include 1-2 in-character sentences of ${primaryFocalNpc}'s unspoken inner monologue wrapped in <rp_inner_voice>...</rp_inner_voice>. Keep it grounded in their current stance and never leak out-of-world meta commentary.\n</rp_monologue_cue>`,
      1,
    );
  }

  // 5. Preset Zone 3 tail prompts (sorted by depth desc; skip @D depth>0 if Anchor-Frozen @D handles them)
  if (preset && preset.zone3Prompts.length > 0) {
    for (const p of preset.zone3Prompts) {
      if (!promptMatchesTrigger(p, "normal")) continue;
      if (options.excludeDepthInjected && p.isDepthInjection && p.depth > 0) continue;
      const evaluated = evaluateMacros(p.content, macroCtx).trim();
      if (evaluated) pushSection(evaluated, 1);
    }
  }

  // 6. Card depth_prompt & post_history_instructions (100% preserved at highest recency position)
  if (card.tailInstructions.depthPrompt?.content.trim()) {
    pushSection(evaluateMacros(card.tailInstructions.depthPrompt.content, macroCtx).trim(), 1);
  }
  if (card.tailInstructions.postHistoryInstructions.trim()) {
    pushSection(evaluateMacros(card.tailInstructions.postHistoryInstructions, macroCtx).trim(), 1);
  }

  // 7. Optional End-of-Turn Register-Adaptive Affordance CYOA Choices (placed LAST for highest recency; zero Zone 1 KV-Cache mutation)
  if (state.cyoaChoices) {
    const sceneRegister: SceneRegister = classifySceneRegister(state, recentText);
    const registerGuidance: Record<SceneRegister, string> = {
      intimate_banter:
        "Register=intimate_banter: Offer 3–4 emotionally nuanced dialogue/gesture beats (warmth, teasing, quiet boundary, or vulnerable pivot). NEVER add mechanical risk/difficulty tags or artificial combat/investigation templates.",
      tactical_crisis:
        "Register=tactical_crisis: Frame 3–4 decisive options with clear Blades-style Position/Effect fictional leverage (e.g., press advantage at a cost, reposition/take cover, exploit environment or carried item, or de-escalate/extract).",
      investigation:
        "Register=investigation: Offer 3–4 concrete investigative angles strictly grounded in PC-known clues, physical inspection, or pointed questioning — NEVER hint at unwitnessed secrets or hidden GM facts.",
      court_intrigue:
        "Register=court_intrigue: Frame 3–4 political/social dilemmas with explicit leverage or trade-offs (concede to gain trust, apply counter-leverage, probe a faction/bond fault line, or withhold commitment).",
      exploration:
        "Register=exploration: Offer 3–4 grounded spatial/world affordances (route/navigation choice, scouting or preparation, engaging local fixtures/NPCs, or resource/time trade-off).",
    };
    const hasPcAffordance =
      Object.values(state.inventory["player"] ?? {}).some((q) => q > 0) ||
      Object.values(state.inventory[state.currentPersona.name] ?? {}).some((q) => q > 0) ||
      (state.currentPersona.skills?.length ?? 0) > 0 ||
      Array.from(state.commitments.values()).some((c) => c.status === "active");
    const affordanceRule = hasPcAffordance
      ? "- Ground at least 1 option directly in the player's visible inventory, persona skills, or active commitments when naturally relevant."
      : "- Ground every option in the current scene's concrete people, objects, physical state, and stakes.";
    pushSection(
      `<rp_cyoa_cue>\n[USER-ENABLED OVERRIDE — MANDATORY THIS TURN]\nThe player explicitly enabled CYOA action options. This overrides any generic "prose-only / no choices / no menus" rule in the character card or preset.\nAt the very end of your visible narrative prose (and BEFORE [[RP_DELTA]], if used), append a short divider and 3–4 numbered choices under a localized heading (e.g. **行动选项** in Chinese or **Choices** in English):\n- ${registerGuidance[sceneRegister]}\n${affordanceRule}\n- Make the 3–4 choices genuinely distinct in intent/stance (no redundant filler), keep each to 1 crisp line in the story's language, and NEVER narrate the player picking one.\n</rp_cyoa_cue>`,
      1,
    );
  }

  const stats: Zone3BuildStats = {
    knownFactCount: xrayKnownFactCount,
    blindSpotCount: xrayBlindSpotCount,
    activeStoryletTitles: xrayStoryletTitles,
    zone3ConstLoreTokens,
    recalledCardPassageCount: recalledCardPassages.length,
  };
  // Generous modern Zone 3 cap (4,800 - 9,600 tokens)
  const loreTokenBudget = state.loreTokenBudget || 4000;
  const zone3Cap = maxZone3Tokens ?? Math.max(6400, Math.min(28000, loreTokenBudget + 4800));
  let totalTokens = sections.reduce((sum, s) => sum + estimateTokens(s.text), 0);
  if (totalTokens > zone3Cap) {
    const keepFlags = sections.map(() => true);
    for (const dropPrio of [3, 2] as const) {
      for (let i = sections.length - 1; i >= 0 && totalTokens > zone3Cap; i--) {
        if (keepFlags[i] && sections[i]!.priority === dropPrio) {
          keepFlags[i] = false;
          totalTokens -= estimateTokens(sections[i]!.text);
        }
      }
    }
    return {
      text: sections
        .filter((_, idx) => keepFlags[idx])
        .map((s) => s.text)
        .join("\n\n"),
      stats,
    };
  }

  return { text: sections.map((s) => s.text).join("\n\n"), stats };
}

/**
 * Non-destructively filter hidden messages (matching entryId OR deterministic fingerprint)
 * & attach Zone 3 ONLY to the very last message of the outbound copy.
 * Guarantees Zone 2 prefix history objects are NEVER mutated (even during tool-call loops).
 */
export interface DepthPromptItem {
  id: string;
  depth: number;
  role: "system" | "user" | "assistant";
  content: string;
}

export interface AttachZone3Options {
  /** Active SillyTavern `@D` (`depth > 0`) prompts to inject via KV-Cache-safe Anchor-Frozen positioning. */
  depthPrompts?: DepthPromptItem[];
  /** Mutable map (`promptId -> anchored message key`) persisted across turns so @D prompts never shift prefix hashes. */
  anchorMap?: Map<string, string>;
  /** Max turn drift beyond nominal depth before re-anchoring an @D prompt (default: 12). */
  maxAnchorDrift?: number;
  /** SPreset-compatible squashing of adjacent user messages (never merges toolResult or assistant turns). */
  squashSystemMessages?: boolean;
  /** Optional trailing assistant prefill from preset post-processing. */
  assistantPrefill?: string;
}

function stableMessageKey(m: PiMessage, idx: number): string {
  if (typeof m.entryId === "string" && m.entryId) return `eid:${m.entryId}`;
  if (typeof m.id === "string" && m.id) return `id:${m.id}`;
  return `fp:${idx}:${computeMessageFingerprint(m)}`;
}

export function attachZone3ToMessages(
  messages: PiMessage[],
  zone3Text: string,
  hiddenEntryIds: Set<string>,
  hiddenFingerprints?: Set<string>,
  options?: AttachZone3Options,
): PiMessage[] {
  const hasHides = hiddenEntryIds.size > 0 || (hiddenFingerprints?.size ?? 0) > 0;
  const filtered = messages.filter((m) => {
    if (m.details && typeof m.details === "object" && (m.details as { readerOnly?: boolean }).readerOnly === true) {
      return false;
    }
    if (!hasHides) return true;
    const entryId = typeof m.entryId === "string" ? m.entryId : typeof m.id === "string" ? m.id : null;
    if (entryId && hiddenEntryIds.has(entryId)) return false;
    if (hiddenFingerprints && hiddenFingerprints.size > 0) {
      const fp = computeMessageFingerprint(m);
      if (hiddenFingerprints.has(fp)) return false;
    }
    return true;
  });

  if (filtered.length === 0) return filtered;

  let out = filtered.slice();

  // 1. Anchor-Frozen `@D` Depth Injection (KV-Cache-safe mid-history injection for SillyTavern presets):
  // Pins each `@D` prompt to the Zone 2 message key at its initial depth so subsequent turns keep an
  // identical prefix hash until `maxAnchorDrift` is exceeded.
  const depthPrompts = options?.depthPrompts?.filter((d) => d.depth > 0 && d.content.trim()) ?? [];
  if (depthPrompts.length > 0 && out.length > 1) {
    const anchorMap = options?.anchorMap ?? new Map<string, string>();
    const maxDrift = Math.max(1, options?.maxAnchorDrift ?? 12);
    const keyToIdx = new Map<string, number>();
    out.forEach((m, i) => keyToIdx.set(stableMessageKey(m, i), i));

    // Plan insertions keyed by anchor index in `out` (insert right AFTER anchorIdx, before trailing `depth` msgs)
    const insertions = new Map<number, PiMessage[]>();
    for (const dp of depthPrompts) {
      const existingKey = anchorMap.get(dp.id);
      let anchorIdx = existingKey !== undefined ? keyToIdx.get(existingKey) : undefined;
      const distFromEnd = anchorIdx !== undefined ? out.length - 1 - anchorIdx : Infinity;
      if (anchorIdx === undefined || distFromEnd > dp.depth + maxDrift) {
        anchorIdx = Math.max(0, out.length - 1 - dp.depth);
        anchorMap.set(dp.id, stableMessageKey(out[anchorIdx]!, anchorIdx));
      }
      const list = insertions.get(anchorIdx) ?? [];
      list.push({
        role: dp.role === "assistant" ? "assistant" : "user",
        content: [{ type: "text", text: dp.content.trim() }],
        customType: "rp:depth_prompt",
      });
      insertions.set(anchorIdx, list);
    }

    if (insertions.size > 0) {
      const rebuilt: PiMessage[] = [];
      for (let i = 0; i < out.length; i++) {
        rebuilt.push(out[i]!);
        const toInsert = insertions.get(i);
        if (toInsert) {
          for (const msg of toInsert) rebuilt.push(msg);
        }
      }
      out = rebuilt;
    }
  }

  // 2. STRICT KV-CACHE INVARIANT: ALWAYS attach Zone 3 to the VERY LAST message (`out[out.length - 1]`),
  // even if it is a `toolResult` inside a multi-step tool loop. NEVER jump backwards to mutate
  // an earlier `user` message — doing so invalidates the entire `user + toolCall + toolResult` prefix cache!
  if (zone3Text.trim()) {
    const targetIdx = out.length - 1;
    const target = out[targetIdx]!;
    const payloadToAttach = zone3Text;

    if (typeof target.content === "string") {
      out[targetIdx] = {
        ...target,
        content: `${target.content}\n\n${payloadToAttach}`,
      };
    } else if (Array.isArray(target.content)) {
      const blocks: PiContentBlock[] = [...target.content, { type: "text", text: `\n\n${payloadToAttach}` }];
      out[targetIdx] = {
        ...target,
        content: blocks,
      };
    }
  }

  // 3. Optional SPreset-compatible message squashing (merge adjacent plain user messages)
  if (options?.squashSystemMessages && out.length > 1) {
    const squashed: PiMessage[] = [];
    for (const msg of out) {
      const prev = squashed[squashed.length - 1];
      if (
        prev &&
        prev.role === "user" &&
        msg.role === "user" &&
        typeof prev.content === "string" &&
        typeof msg.content === "string"
      ) {
        squashed[squashed.length - 1] = { ...prev, content: `${prev.content}\n\n${msg.content}` };
      } else if (
        prev &&
        prev.role === "user" &&
        msg.role === "user" &&
        Array.isArray(prev.content) &&
        Array.isArray(msg.content)
      ) {
        squashed[squashed.length - 1] = {
          ...prev,
          content: [...prev.content, { type: "text", text: "\n\n" }, ...msg.content],
        };
      } else {
        squashed.push(msg);
      }
    }
    out = squashed;
  }

  // 4. Optional Assistant Prefill (only when the trailing message is not already assistant)
  if (options?.assistantPrefill?.trim() && out.length > 0 && out[out.length - 1]!.role !== "assistant") {
    out.push({
      role: "assistant",
      content: [{ type: "text", text: options.assistantPrefill }],
      customType: "rp:prefill",
    });
  }

  return out;
}

/**
 * Extract plain text from the last N in-character messages for lore/foresight recall.
 * Explicitly skips `rp:ooc` and `rp:event` auxiliary cards so meta chatter never pollutes scanDepth!
 */
export function extractRecentMessagesText(messages: PiMessage[], depth = 4): string {
  const inWorld = messages.filter(
    (m) =>
      m.customType !== "rp:ooc" &&
      m.customType !== "rp:event" &&
      m.role !== "toolResult" &&
      (m.details as { readerOnly?: boolean } | undefined)?.readerOnly !== true,
  );
  const slice = inWorld.slice(-Math.max(1, depth));
  const chunks: string[] = [];
  for (const m of slice) {
    if (typeof m.content === "string") {
      chunks.push(m.content);
    } else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string") {
          chunks.push(b.text);
        }
      }
    }
  }
  return chunks.join("\n");
}
