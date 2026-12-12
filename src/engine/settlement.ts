/**
 * Post-turn deterministic settlement (`turn_end`, < 2ms, ONLY on final narrative assistant step)
 * & closed-loop zero-TTFT asynchronous sidecar extractor (`agent_settled` / `agent_end`):
 *
 * v3 Upgrades:
 *  - Uses thinking-safe `extractJsonObject` & `resolveSidecarModel` with `maxTokens: 1100`.
 *  - RoleMemo DualMem extraction: captures both objective world facts AND persona-conditioned
 *    `subjectiveInsight` + `emotionalTone` on character beliefs.
 *  - Auto-closes resolved foresights (`paidOffForesightIds`).
 *  - Preserves FANToM epistemic boundaries on private facts (`witnessIds`).
 */

import type {
  BiTemporalFact,
  CompiledLoreEntry,
  PhysicalSnapshot,
  PiExtensionAPI,
  PiExtensionContext,
  PiMessage,
  RpTxEntry,
  SessionRpState,
} from "../types.js";
import { RP_ENTRY_TYPE, applyRpTx } from "./state-replay.js";
import { canCompleteWithRegistry, completeWithRegistryDetailed, extractJsonObject, reportOutOfBandUsage, resolveSidecarModel } from "./llm-helper.js";
import { computeCheckedStatValue, resolveCanonicalStatKey, validateCfsmTransition, validateInventoryPatch } from "./cfsm.js";
import type { EntityRegistry } from "../memory/entity-registry.js";
import { selectFactsForConflictCheck } from "../memory/bitemporal.js";
import { tickLoreRuntime } from "../memory/graph-ppr.js";
import { evaluateActiveStorylets } from "../context/zone-builder.js";

/** Detect whether an assistant message is an intermediate tool-call step rather than a completed narrative turn. */
export function isIntermediateToolCallMessage(msg: PiMessage | undefined): boolean {
  if (!msg || msg.role !== "assistant") return false;
  if (msg.stopReason === "toolUse" || msg.stopReason === "tool_calls") return true;
  if (Array.isArray(msg.content)) {
    const hasToolCall = msg.content.some(
      (b) => b && typeof b === "object" && (b.type === "toolCall" || b.type === "tool_use"),
    );
    if (hasToolCall) return true;
  }
  return false;
}

/** Synchronous deterministic turn_end settlement (< 2ms, zero LLM calls). */
export function runDeterministicTurnSettlement(options: {
  pi: PiExtensionAPI;
  allLoreEntries: CompiledLoreEntry[];
  state: SessionRpState;
  isOocTurn: boolean;
  commitTx?: (tx: RpTxEntry) => void;
  pendingLoreRuntime?: {
    activatedIds: string[];
    sticky: Record<string, number>;
    cooldown: Record<string, number>;
    consumedOneShots: string[];
  } | null;
}): void {
  const { pi, allLoreEntries, state, isOocTurn, pendingLoreRuntime, commitTx } = options;
  if (!state.active || isOocTurn) return;

  const tickTx: RpTxEntry = { kind: "clock_tick", beatDelta: 1 };
  if (commitTx) {
    commitTx(tickTx);
  } else {
    pi.appendEntry(RP_ENTRY_TYPE, tickTx);
    applyRpTx(state, tickTx);
  }

  const baseSticky = pendingLoreRuntime?.sticky ?? state.loreSticky;
  const baseCooldown = pendingLoreRuntime?.cooldown ?? state.loreCooldown;
  const baseConsumed = pendingLoreRuntime?.consumedOneShots ?? Array.from(state.loreConsumedOneShots);
  const activatedIds = pendingLoreRuntime?.activatedIds ?? [];
  const ticked = tickLoreRuntime(allLoreEntries, baseSticky, baseCooldown, activatedIds);

  const loreTx: RpTxEntry = {
    kind: "lore_runtime",
    sticky: ticked.sticky,
    cooldown: ticked.cooldown,
    consumedOneShots: baseConsumed,
  };
  pi.appendEntry(RP_ENTRY_TYPE, loreTx);
  applyRpTx(state, loreTx);
}

/**
 * Closed-loop zero-TTFT background sidecar (`agent_settled` / `agent_end`):
 * Single-pass extraction over BOTH player actions and assistant-established world details.
 * Fails silently on any error so narrative UX is never interrupted.
 */

export async function runSidecarLightSettlement(options: {
  pi: PiExtensionAPI;
  ctx: PiExtensionContext;
  state: SessionRpState;
  getState?: () => SessionRpState;
  isStale?: () => boolean;
  commitTx?: (tx: RpTxEntry) => void;
  lastUserText: string;
  lastAssistantText: string;
  /** Optional multi-turn segment transcript (e.g. 10-turn LycheeMemory V2 batch) for segment-level settlement. */
  segmentTranscript?: string;
  registry?: EntityRegistry;
  /** When true, permits drift-guard catch-up sync in `tool-assisted` mode when main model omitted `[[RP_DELTA]]`. */
  allowDriftCatchup?: boolean;
}): Promise<number> {
  const { pi, ctx, state, getState, isStale, commitTx, lastUserText, lastAssistantText, segmentTranscript, registry, allowDriftCatchup } = options;
  const modeAllowed = state.settlementMode === "sidecar-light" || (allowDriftCatchup === true && state.settlementMode === "tool-assisted");
  if (!state.active || !modeAllowed) return 0;
  if (!lastAssistantText.trim() && !(segmentTranscript && segmentTranscript.trim())) return 0;

  const model = resolveSidecarModel(ctx, state.sidecarModel);
  if (!canCompleteWithRegistry(ctx, model)) return 0;

  // Snapshot branch leaf & turn BEFORE the async LLM call (ported from dsh-tavern Background Cycle CAS)
  // so late sidecar results NEVER contaminate a rewound/forked/exited branch!
  const startLeafId = ctx.sessionManager?.getLeafId?.() ?? null;
  const startTurn = state.turn;
  const startCardSlug = state.cardSlug;

  const isLightArchetype = state.archetype === "companion" || state.archetype === "slice-of-life";
  const hasRpgModules = state.modules.clocks || state.modules.inventory || state.modules.stages;
  const includeExtendedFields = !isLightArchetype || hasRpgModules;

  const schemaFields: string[] = [
    `"location": string|null`,
    `"presentNpcs": string[]|null`,
    `"worldTimeLabel": string|null`,
    `"facts": [{"statement":"...","entities":["..."],"public":true,"witnesses":["..."]}]`,
    `"invalidatedFactIds": [{"id":"...","reason":"..."}]`,
    `"beliefs": [{"actorId":"...","target":"...","activatingEvent":"...","belief":"...","subjectiveInsight":"how this character emotionally interprets it","emotionalTone":"..."}]`,
    `"cfsm": [{"actorId":"...","axis":"...","to":"...","reason":"..."}]`,
    `"physical": [{"actorId":"...","attire":"...","condition":"...","holding":"...","position":"..."}]`,
    `"flags": {"<flag_name>": boolean}`,
    `"conditions": [{"actorId":"...","label":"...","action":"add"|"remove","effect":"...","durationTurns":number|null}]`,
  ];
  if (includeExtendedFields || state.sceneObjective.trim()) {
    schemaFields.push(`"sceneObjective": string|null`);
  }
  if (includeExtendedFields || state.spatialNotes.trim()) {
    schemaFields.push(`"spatialNotes": string|null`);
  }
  if (includeExtendedFields || state.foresights.size > 0) {
    schemaFields.push(
      `"foresights": [{"summary":"...","triggerHint":"...","entities":["..."]}]`,
      `"paidOffForesightIds": ["hook_id"]`,
    );
  }
  if (includeExtendedFields || state.storylets.size > 0) {
    schemaFields.push(
      `"completedStoryletIds": ["storylet_id"]`,
      `"newStorylets": [{"title":"...","triggerPrompt":"...","requiredFlags":["..."],"minTurn":number|null}]`,
    );
  }
  if (includeExtendedFields || Object.keys(state.npcAgendas).length > 0) {
    schemaFields.push(`"agendas": [{"actorId":"...","goal":"...","currentActivity":"...","etaTurns":number|null}]`);
  }
  if (includeExtendedFields || Object.keys(state.pairBonds).length > 0) {
    schemaFields.push(`"pairBonds": [{"actorA":"...","actorB":"...","stance":"...","tension":number,"note":"..."}]`);
  }
  if (includeExtendedFields || state.commitments.size > 0) {
    schemaFields.push(`"commitments": [{"id":"optional","actor":"...","target":"...","promise":"...","dueTurn":number|null,"dueLabel":"...","status":"active"|"fulfilled"|"broken"}]`);
  }
  if (includeExtendedFields || Object.keys(state.factions).length > 0) {
    schemaFields.push(`"factions": [{"name":"...","standing":number,"heat":number,"stance":"...","note":"..."}]`);
  }
  if (includeExtendedFields || state.consequences.size > 0) {
    schemaFields.push(`"consequences": [{"id":"optional","choice":"...","consequence":"...","entities":["..."],"weight":"low"|"medium"|"high","status":"pending"|"resolved"}]`);
  }
  if (state.modules.stats) {
    schemaFields.push(`"stats": [{"actorId":"...","key":"...","op":"set"|"add","value":number|string|boolean,"reason":"..."}]`);
  }
  if (state.modules.inventory && (!isLightArchetype || Object.keys(state.inventory).length > 0)) {
    schemaFields.push(`"inventory": [{"actorId":"...","item":"...","delta":integer,"note":"..."}]`);
  }
  if (state.modules.clocks) {
    schemaFields.push(`"clocks": [{"clockId":"...","label":"...","delta":integer,"max":integer}]`);
  }

  const promptRules: string[] = [
    `- Only include fields that genuinely changed this turn; omit unchanged fields or leave arrays empty.`,
    `- If a new development contradicts or supersedes an active fact listed below, include its exact id in invalidatedFactIds.`,
    `- For beliefs, capture BOTH the objective activatingEvent and the character's persona-conditioned subjectiveInsight.`,
  ];
  if (includeExtendedFields || state.foresights.size > 0) {
    promptRules.push(`- If an open foresight listed below was resolved/fulfilled this turn, include its id in paidOffForesightIds.`);
  }
  if (includeExtendedFields || state.storylets.size > 0) {
    promptRules.push(
      `- If an active Storylet listed below was clearly played out / resolved this turn, include its exact id in completedStoryletIds.`,
      `- Only add newStorylets when the narrative plants a concrete deferred turning point or confrontation.`,
    );
  }

  const systemPrompt =
    `You are a silent RP world-state ledger extractor (PDVA + RoleMemo DualMem). Extract durable changes established by EITHER the player OR the narrative.\n` +
    `Output ONLY strict JSON with optional fields:\n{${schemaFields.join(", ")}}\n` +
    promptRules.join("\n");

  const sourceCorpus = segmentTranscript && segmentTranscript.trim()
    ? segmentTranscript
    : `${lastUserText}\n${lastAssistantText}`;
  const conflictCandidates = selectFactsForConflictCheck(
    state,
    sourceCorpus,
    10,
    15,
    registry,
  );
  const activeFactsSummary = conflictCandidates
    .map((f) => `[${f.id} | T${f.validFromTurn}] ${f.statement}`)
    .join("\n");

  const openHooksSummary = Array.from(state.foresights.values())
    .filter((h) => h.status === "open")
    .slice(0, 8)
    .map((h) => `[${h.id}] ${h.summary}`)
    .join("\n");

  const activeStoryletsSummary = evaluateActiveStorylets(state)
    .slice(0, 6)
    .map((s) => `[${s.id}] ${s.title}: ${s.triggerPrompt}`)
    .join("\n");

  const contextHeader = [
    `Turn ${state.turn}`,
    state.era || null,
    state.worldTimeLabel || null,
    `Location: ${state.location || "(unset)"}`,
    state.sceneObjective ? `Objective: ${state.sceneObjective}` : null,
    `Present: ${state.presentNpcs.join(", ") || "none"}`,
  ]
    .filter(Boolean)
    .join(" | ");

  try {
    const userPrompt =
      `${contextHeader}\n` +
      (activeFactsSummary ? `Active Facts (Recent + Entity-Matched):\n${activeFactsSummary}\n\n` : "") +
      (openHooksSummary ? `Open Foresights:\n${openHooksSummary}\n\n` : "") +
      (activeStoryletsSummary ? `Active Storylets:\n${activeStoryletsSummary}\n\n` : "") +
      (segmentTranscript && segmentTranscript.trim()
        ? `Recent Story Segment (Batch Consolidation — extract ONLY durable state/facts/beliefs/factions/commitments that still hold at the end of this segment):\n${segmentTranscript.slice(0, 8000)}`
        : `Player (${state.currentPersona.name}): ${lastUserText.slice(0, 700)}\nNarrative: ${lastAssistantText.slice(0, 1800)}`);

    const llmRes = await completeWithRegistryDetailed(ctx, model, {
      systemPrompt,
      userPrompt,
      maxTokens: 2048,
      signal: ctx.signal,
    });
    reportOutOfBandUsage(pi, llmRes.usage, { kind: "rp_sidecar", note: "segment_settlement" });
    const rawText = llmRes.text;
    if (!rawText) {
      state.lastSidecarStatus = { turn: state.turn, ok: false, summary: "empty sidecar response" };
      return 0;
    }

    const parsed = extractJsonObject<{
      location?: string | null;
      presentNpcs?: string[] | null;
      worldTimeLabel?: string | null;
      sceneObjective?: string | null;
      facts?: Array<{ statement?: string; entities?: string[]; public?: boolean; witnesses?: string[] }>;
      invalidatedFactIds?: Array<{ id?: string; reason?: string }>;
      beliefs?: Array<{
        actorId?: string;
        target?: string;
        activatingEvent?: string;
        belief?: string;
        subjectiveInsight?: string;
        emotionalTone?: string;
      }>;
      foresights?: Array<{ summary?: string; triggerHint?: string; entities?: string[] }>;
      paidOffForesightIds?: string[];
      completedStoryletIds?: string[];
      newStorylets?: Array<{ title?: string; triggerPrompt?: string; requiredFlags?: string[]; minTurn?: number | null }>;
      cfsm?: Array<{ actorId?: string; axis?: string; to?: string; reason?: string }>;
      stats?: Array<{ actorId?: string; key?: string; op?: "set" | "add"; value?: number | string | boolean; reason?: string }>;
      inventory?: Array<{ actorId?: string; item?: string; delta?: number; note?: string }>;
      clocks?: Array<{ clockId?: string; label?: string; delta?: number; max?: number }>;
      physical?: Array<{ actorId?: string; attire?: string; condition?: string; holding?: string; position?: string }>;
      flags?: Record<string, boolean>;
      conditions?: Array<{ actorId?: string; label?: string; action?: "add" | "remove"; effect?: string; durationTurns?: number | null }>;
      spatialNotes?: string | null;
      agendas?: Array<{ actorId?: string; goal?: string; currentActivity?: string; etaTurns?: number | null }>;
      pairBonds?: Array<{ actorA?: string; actorB?: string; stance?: string; tension?: number; note?: string }>;
      commitments?: Array<{ id?: string; actor?: string; target?: string; promise?: string; dueTurn?: number | null; dueLabel?: string; status?: "active" | "fulfilled" | "broken" }>;
      factions?: Array<{ name?: string; standing?: number; heat?: number; stance?: string; note?: string }>;
      consequences?: Array<{ id?: string; choice?: string; consequence?: string; entities?: string[]; weight?: "low" | "medium" | "high"; status?: "pending" | "resolved" }>;
    }>(rawText);
    if (!parsed) {
      state.lastSidecarStatus = { turn: state.turn, ok: false, summary: "failed to parse sidecar JSON" };
      return 0;
    }

    // Stale-branch guard (strict CAS): if user exited RP, switched cards, rewound, moved to another branch,
    // or advanced the leaf while sidecar ran, discard cleanly!
    if (isStale?.()) {
      return 0;
    }
    const liveState = getState ? getState() : state;
    if (!liveState.active || liveState.turn !== startTurn || liveState.cardSlug !== startCardSlug) {
      return 0;
    }
    if (startLeafId) {
      const currentLeafId = ctx.sessionManager?.getLeafId?.() ?? null;
      if (currentLeafId !== startLeafId) {
        return 0;
      }
      if (typeof ctx.sessionManager?.getBranch === "function") {
        const currentBranch = ctx.sessionManager.getBranch();
        if (currentBranch.length > 0 && !currentBranch.some((e) => e.id === startLeafId)) {
          return 0;
        }
      }
    }

    let committed = 0;
    const commit = (tx: RpTxEntry) => {
      if (commitTx) {
        commitTx(tx);
      } else {
        pi.appendEntry(RP_ENTRY_TYPE, tx);
        applyRpTx(state, tx);
      }
      committed++;
    };

    // 1. Spatio-temporal updates
    const nextLocation = typeof parsed.location === "string" && parsed.location.trim() ? parsed.location.trim() : null;
    const nextPresent = Array.isArray(parsed.presentNpcs)
      ? parsed.presentNpcs.map((x) => String(x).trim()).filter(Boolean)
      : null;
    if (
      (nextLocation && nextLocation !== state.location) ||
      (nextPresent && nextPresent.join("|") !== state.presentNpcs.join("|"))
    ) {
      commit({
        kind: "location_set",
        location: nextLocation ?? state.location,
        presentNpcs: nextPresent ?? state.presentNpcs,
      });
    }

    if (
      typeof parsed.worldTimeLabel === "string" &&
      parsed.worldTimeLabel.trim() &&
      parsed.worldTimeLabel.trim() !== state.worldTimeLabel
    ) {
      commit({ kind: "clock_tick", beatDelta: 0, worldTimeLabel: parsed.worldTimeLabel.trim() });
    }

    if (
      typeof parsed.sceneObjective === "string" &&
      parsed.sceneObjective.trim() &&
      parsed.sceneObjective.trim() !== state.sceneObjective
    ) {
      commit({ kind: "scene_objective_set", objective: parsed.sceneObjective.trim() });
    }

    // 2. Non-destructive invalidation of superseded facts
    for (const inv of parsed.invalidatedFactIds ?? []) {
      const factId = typeof inv.id === "string" ? inv.id.trim() : "";
      if (!factId) continue;
      const existing = state.facts.get(factId);
      if (!existing || existing.validUntilTurn !== null) continue;
      commit({
        kind: "fact_invalidate",
        factId,
        validUntilTurn: state.turn,
        reason: typeof inv.reason === "string" && inv.reason.trim() ? `sidecar:${inv.reason.trim()}` : "sidecar:superseded",
      });
    }

    // 3. New bi-temporal facts (includes both validFromTurn and ingestedAtTurn + eventTimeLabel!)
    for (const f of parsed.facts ?? []) {
      if (!f.statement?.trim()) continue;
      const explicitWitnesses = Array.isArray(f.witnesses)
        ? Array.from(new Set(f.witnesses.map((w) => String(w).trim()).filter(Boolean)))
        : [];
      const witnessIds: string[] | "public" =
        f.public === false
          ? explicitWitnesses.length > 0
            ? explicitWitnesses
            : ["player"]
          : "public";
      const fact: BiTemporalFact = {
        id: `fact_t${state.turn}_${committed}`,
        statement: f.statement.trim(),
        entities: Array.isArray(f.entities) ? f.entities.map(String) : [],
        validFromTurn: state.turn,
        validUntilTurn: null,
        ingestedAtTurn: state.turn,
        eventTimeLabel: state.worldTimeLabel || undefined,
        witnessIds,
      };
      commit({ kind: "fact_add", fact });
    }

    // 4. RoleMemo DualMem beliefs & subjective insights
    for (const b of parsed.beliefs ?? []) {
      if (!b.actorId?.trim() || !b.belief?.trim()) continue;
      commit({
        kind: "belief_update",
        id: `belief_t${state.turn}_${committed}`,
        actorId: b.actorId.trim(),
        target: b.target?.trim() || state.currentPersona.name,
        activatingEvent: b.activatingEvent?.trim() || "recent scene",
        belief: b.belief.trim(),
        subjectiveInsight: typeof b.subjectiveInsight === "string" && b.subjectiveInsight.trim() ? b.subjectiveInsight.trim() : undefined,
        emotionalTone: typeof b.emotionalTone === "string" && b.emotionalTone.trim() ? b.emotionalTone.trim() : undefined,
        turn: state.turn,
      });
    }

    // 5. Foresights (plant new + auto-payoff resolved hooks)
    for (const h of parsed.foresights ?? []) {
      if (!h.summary?.trim()) continue;
      commit({
        kind: "foresight_upsert",
        hook: {
          id: `hook_t${state.turn}_${committed}`,
          summary: h.summary.trim(),
          triggerHint: h.triggerHint?.trim() || "",
          entities: Array.isArray(h.entities) ? h.entities.map(String) : [],
          plantedTurn: state.turn,
          status: "open",
        },
      });
    }
    for (const hookId of parsed.paidOffForesightIds ?? []) {
      const existing = typeof hookId === "string" ? state.foresights.get(hookId.trim()) : undefined;
      if (existing && existing.status === "open") {
        commit({ kind: "foresight_upsert", hook: { ...existing, status: "paid_off" } });
      }
    }

    // 5a. Flags & active conditions (Buff/Debuff)
    if (parsed.flags && typeof parsed.flags === "object" && !Array.isArray(parsed.flags)) {
      for (const [fKey, fVal] of Object.entries(parsed.flags)) {
        const cleanKey = fKey.trim();
        if (!cleanKey || typeof fVal !== "boolean") continue;
        if (state.flags[cleanKey] !== fVal) {
          commit({ kind: "flag_set", flag: cleanKey, value: fVal });
        }
      }
    }
    for (const cond of parsed.conditions ?? []) {
      const actorId = cond.actorId?.trim();
      const label = cond.label?.trim();
      if (!actorId || !label) continue;
      const condId = `${actorId.toLowerCase()}::${label.toLowerCase()}`;
      if (cond.action === "remove") {
        let targetId: string | undefined = state.conditions[condId] ? condId : undefined;
        if (!targetId) {
          targetId = Object.values(state.conditions).find(
            (c) =>
              c.actorId.toLowerCase() === actorId.toLowerCase() &&
              c.label.toLowerCase() === label.toLowerCase(),
          )?.id;
        }
        if (!targetId) {
          targetId = Object.values(state.conditions).find(
            (c) => c.label.toLowerCase() === label.toLowerCase(),
          )?.id;
        }
        if (targetId) {
          commit({ kind: "condition_remove", id: targetId, reason: "sidecar" });
        }
      } else {
        const rem =
          typeof cond.durationTurns === "number" && Number.isFinite(cond.durationTurns) && cond.durationTurns > 0
            ? Math.trunc(cond.durationTurns)
            : null;
        commit({
          kind: "condition_upsert",
          condition: {
            id: condId,
            actorId,
            label,
            effect: cond.effect?.trim() || undefined,
            remainingTurns: rem,
            appliedTurn: state.turn,
          },
        });
      }
    }

    // 5b. Storylet completion (auto-applies postEffects!) & dynamic new storylets
    for (const sid of parsed.completedStoryletIds ?? []) {
      const existing = typeof sid === "string" ? state.storylets.get(sid.trim()) : undefined;
      if (existing && existing.status !== "completed") {
        commit({ kind: "storylet_upsert", storylet: { ...existing, status: "completed" } });
      }
    }
    for (const ns of parsed.newStorylets ?? []) {
      if (!ns.title?.trim() || !ns.triggerPrompt?.trim()) continue;
      const gate: Record<string, unknown> = {};
      if (Array.isArray(ns.requiredFlags) && ns.requiredFlags.length > 0) {
        gate.requiredFlags = ns.requiredFlags.map((x) => String(x).trim()).filter(Boolean);
      }
      if (typeof ns.minTurn === "number" && ns.minTurn > 0) {
        gate.minTurn = Math.trunc(ns.minTurn);
      }
      commit({
        kind: "storylet_upsert",
        storylet: {
          id: `st_t${state.turn}_${committed}`,
          title: ns.title.trim(),
          triggerPrompt: ns.triggerPrompt.trim(),
          gate: Object.keys(gate).length > 0 ? (gate as any) : undefined,
          oneTime: true,
          status: "armed",
          createdTurn: state.turn,
        },
      });
    }

    // 6. CFSM transitions (strictly validated against adjacent transitions)
    for (const c of parsed.cfsm ?? []) {
      if (!c.actorId?.trim() || !c.axis?.trim() || !c.to?.trim()) continue;
      const check = validateCfsmTransition(state, c.actorId.trim(), c.axis.trim(), c.to.trim());
      if (!check.ok) continue;
      const from = state.cfsmStates[c.actorId.trim()]?.[c.axis.trim()]?.state ?? "initial";
      commit({
        kind: "cfsm_transition",
        actorId: c.actorId.trim(),
        axis: c.axis.trim(),
        from,
        to: c.to.trim(),
        reason: c.reason?.trim() ? `sidecar:${c.reason.trim()}` : "sidecar",
        turn: state.turn,
      });
    }

    // 7. Module-gated & bounds-checked stats / inventory / clocks
    if (state.modules.stats) {
      for (const s of parsed.stats ?? []) {
        const actorId = s.actorId?.trim() || "player";
        const rawKey = s.key?.trim();
        if (!rawKey || s.value === undefined) continue;
        const key = resolveCanonicalStatKey(state, actorId, rawKey);
        const op = s.op === "add" ? "add" : "set";
        const check = computeCheckedStatValue(state, actorId, key, op, s.value);
        if (!check.ok) continue;
        commit({ kind: "stat_patch", actorId, key, op, value: s.value, reason: s.reason?.trim() ? `sidecar:${s.reason.trim()}` : "sidecar" });
      }
    }

    if (state.modules.inventory) {
      for (const inv of parsed.inventory ?? []) {
        const actorId = inv.actorId?.trim() || "player";
        const item = inv.item?.trim();
        const delta = typeof inv.delta === "number" ? Math.trunc(inv.delta) : 0;
        if (!item || delta === 0) continue;
        const check = validateInventoryPatch(state, actorId, item, delta);
        if (!check.ok) continue;
        commit({ kind: "inventory_patch", actorId, item, delta, note: inv.note?.trim() ? `sidecar:${inv.note.trim()}` : "sidecar" });
      }
    }

    if (state.modules.clocks) {
      for (const ck of parsed.clocks ?? []) {
        const clockId = ck.clockId?.trim();
        const delta = typeof ck.delta === "number" ? Math.trunc(ck.delta) : 0;
        if (!clockId || delta === 0) continue;
        const max = typeof ck.max === "number" && ck.max > 0 ? Math.trunc(ck.max) : state.clocks[clockId]?.max ?? 4;
        commit({ kind: "progress_clock", clockId, label: ck.label?.trim() || clockId, delta, max });
      }
    }

    // 8. Dynamic Scene Physical State (attire / wounds / holding / position / spatialNotes)
    const nextSpatial = typeof parsed.spatialNotes === "string" && parsed.spatialNotes.trim() ? parsed.spatialNotes.trim() : undefined;
    let emittedAnyPhysical = false;
    for (const ph of parsed.physical ?? []) {
      const actorId = typeof ph.actorId === "string" ? ph.actorId.trim() : "";
      if (!actorId) continue;
      const attire = typeof ph.attire === "string" && ph.attire.trim() ? ph.attire.trim() : undefined;
      const condition = typeof ph.condition === "string" && ph.condition.trim() ? ph.condition.trim() : undefined;
      const holding = typeof ph.holding === "string" && ph.holding.trim() ? ph.holding.trim() : undefined;
      const position = typeof ph.position === "string" && ph.position.trim() ? ph.position.trim() : undefined;
      if (!attire && !condition && !holding && !position) continue;
      const snapshot: PhysicalSnapshot = { actorId, updatedTurn: state.turn };
      if (attire) snapshot.attire = attire;
      if (condition) snapshot.condition = condition;
      if (holding) snapshot.holding = holding;
      if (position) snapshot.position = position;
      commit({
        kind: "physical_patch",
        snapshot,
        spatialNotes: nextSpatial,
        reason: "sidecar",
      });
      emittedAnyPhysical = true;
    }
    if (nextSpatial && !emittedAnyPhysical && nextSpatial !== state.spatialNotes) {
      commit({
        kind: "physical_patch",
        snapshot: { actorId: "", updatedTurn: state.turn },
        spatialNotes: nextSpatial,
        reason: "sidecar",
      });
    }

    // 9. Off-Screen NPC Agendas
    for (const ag of parsed.agendas ?? []) {
      const actorId = typeof ag.actorId === "string" ? ag.actorId.trim() : "";
      const goal = typeof ag.goal === "string" ? ag.goal.trim() : "";
      const currentActivity = typeof ag.currentActivity === "string" ? ag.currentActivity.trim() : "";
      if (!actorId || (!goal && !currentActivity)) continue;
      commit({
        kind: "agenda_upsert",
        agenda: {
          actorId,
          goal: goal || currentActivity,
          currentActivity: currentActivity || goal,
          etaTurns: typeof ag.etaTurns === "number" && Number.isFinite(ag.etaTurns) ? Math.max(0, Math.round(ag.etaTurns)) : null,
          updatedTurn: state.turn,
        },
      });
    }

    // 10. NPC<->NPC Pair Bonds
    for (const pb of parsed.pairBonds ?? []) {
      const actorA = typeof pb.actorA === "string" ? pb.actorA.trim() : "";
      const actorB = typeof pb.actorB === "string" ? pb.actorB.trim() : "";
      const stance = typeof pb.stance === "string" ? pb.stance.trim() : "";
      if (!actorA || !actorB || actorA === actorB || !stance) continue;
      const [a, b] = [actorA, actorB].sort();
      commit({
        kind: "pair_bond_upsert",
        bond: {
          id: `${a}::${b}`,
          actorA: a!,
          actorB: b!,
          stance,
          tension: typeof pb.tension === "number" && Number.isFinite(pb.tension) ? pb.tension : 0,
          note: typeof pb.note === "string" ? pb.note.trim() : "",
          updatedTurn: state.turn,
        },
      });
    }

    // 11. Commitments / Promises
    for (const cm of parsed.commitments ?? []) {
      const existing = typeof cm.id === "string" && cm.id.trim() ? state.commitments.get(cm.id.trim()) : undefined;
      const status: "active" | "fulfilled" | "broken" =
        cm.status === "fulfilled" || cm.status === "broken" ? cm.status : "active";
      if (existing) {
        commit({
          kind: "commitment_upsert",
          commitment: {
            ...existing,
            status,
            ...(typeof cm.dueTurn === "number" && Number.isFinite(cm.dueTurn) ? { dueTurn: Math.trunc(cm.dueTurn) } : {}),
            ...(typeof cm.dueLabel === "string" && cm.dueLabel.trim() ? { dueLabel: cm.dueLabel.trim() } : {}),
          },
        });
        continue;
      }
      const actor = cm.actor?.trim();
      const target = cm.target?.trim();
      const promise = cm.promise?.trim();
      if (!actor || !target || !promise) continue;
      commit({
        kind: "commitment_upsert",
        commitment: {
          id: `prom_t${state.turn}_${committed}`,
          actor,
          target,
          promise,
          dueTurn: typeof cm.dueTurn === "number" && Number.isFinite(cm.dueTurn) ? Math.trunc(cm.dueTurn) : undefined,
          dueLabel: typeof cm.dueLabel === "string" && cm.dueLabel.trim() ? cm.dueLabel.trim() : undefined,
          createdTurn: state.turn,
          status,
        },
      });
    }

    // 12. Factions / Standing & Heat
    for (const fac of parsed.factions ?? []) {
      const name = fac.name?.trim();
      if (!name) continue;
      const prev = state.factions[name];
      const standing = typeof fac.standing === "number" && Number.isFinite(fac.standing) ? fac.standing : (prev?.standing ?? 0);
      const heat = typeof fac.heat === "number" && Number.isFinite(fac.heat) ? fac.heat : (prev?.heat ?? 0);
      const stance =
        fac.stance?.trim() ||
        (standing <= -50 ? "敌对" : standing <= -15 ? "戒备" : standing >= 50 ? "盟友" : standing >= 15 ? "友善" : "中立");
      commit({
        kind: "faction_upsert",
        faction: {
          name,
          standing,
          heat,
          stance,
          note: fac.note?.trim() || prev?.note,
          updatedTurn: state.turn,
        },
      });
    }

    // 13. Consequence Echoes
    for (const ec of parsed.consequences ?? []) {
      const existing = typeof ec.id === "string" && ec.id.trim() ? state.consequences.get(ec.id.trim()) : undefined;
      if (existing) {
        const nextStatus = ec.status === "resolved" ? "resolved" : existing.status;
        commit({
          kind: "consequence_upsert",
          echo: {
            ...existing,
            status: nextStatus,
            ...(nextStatus === "resolved" ? { echoedTurn: state.turn } : {}),
          },
        });
        continue;
      }
      const choice = ec.choice?.trim();
      const consequence = ec.consequence?.trim();
      if (!choice || !consequence) continue;
      const weight = ec.weight === "low" || ec.weight === "high" ? ec.weight : "medium";
      const entities = Array.isArray(ec.entities)
        ? ec.entities.map((e) => String(e).trim()).filter(Boolean)
        : [...state.presentNpcs.slice(0, 3), ...(state.location ? [state.location] : [])];
      commit({
        kind: "consequence_upsert",
        echo: {
          id: `echo_t${state.turn}_${committed}`,
          choice,
          consequence,
          entities,
          weight,
          plantedTurn: state.turn,
          status: ec.status === "resolved" ? "resolved" : "pending",
          ...(ec.status === "resolved" ? { echoedTurn: state.turn } : {}),
        },
      });
    }

    state.lastSidecarStatus = {
      turn: state.turn,
      ok: true,
      summary: committed > 0 ? `committed ${committed} update(s)` : "no state changes",
    };
    return committed;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.lastSidecarStatus = {
      turn: state.turn,
      ok: false,
      summary: `error: ${msg.slice(0, 120)}`,
    };
    return 0;
  }
}
