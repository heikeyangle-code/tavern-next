/**
 * 100% Session-Only Deterministic Event Sourcing Replay for Pi Session Tree (JSONL DAG).
 *
 * v3 Enhancements:
 *  - Full event-sourced replay for Memory Books (`memory_book_upsert/delete`),
 *    Dynamic Storylets (`storylet_upsert/delete`), Scene Objective (`scene_objective_set`),
 *    Fact updates (`fact_update`), DualMem Beliefs (`belief_update/remove`),
 *    and Inner Monologue / Preset Sampling toggles.
 *  - Automatic CFSM adjacent transition enforcement via `normalizeCfsmAxisDef`.
 *  - Deterministic reversible Audit Log (`state.auditLog`, last 24 records with exact `undoTx`)
 *    so any AI/Sidecar mutation can be reverted with 1 click!
 */

import * as crypto from "node:crypto";
import { makeRouteId, normalizePlaceName } from "./world-sim.js";
import type {
  PersonaProfile,
  PhysicalSnapshot,
  PiMessage,
  PiSessionEntry,
  RpTxEntry,
  SessionRpState,
  TxAuditRecord,
} from "../types.js";
import { computeCheckedStatValue, normalizeCfsmAxisDef } from "./cfsm.js";
import { evaluateGate } from "./gates.js";
import { canonicalizeActorName, canonicalizePairBondActors, sanitizeNpcList } from "./entity-hygiene.js";

export const RP_ENTRY_TYPE = "rp:tx";

/** Canonical symmetric pair-bond key (`a::b`, sorted lowercase). */
export function makePairBondKey(actorA: string, actorB: string): string {
  const a = actorA.trim().toLowerCase();
  const b = actorB.trim().toLowerCase();
  return a <= b ? `${a}::${b}` : `${b}::${a}`;
}
const MAX_AUDIT_LOG = 24;

const auditSeqMap = new WeakMap<SessionRpState, number>();

function nextAuditSeq(state: SessionRpState): number {
  const next = (auditSeqMap.get(state) ?? 0) + 1;
  auditSeqMap.set(state, next);
  return next;
}


/**
 * Deterministic Cascade Engine:
 * Automatically promotes armed Storylets whose gate conditions just became satisfied
 * without spending any extra LLM tokens.
 */
function getHygieneCtx(state: SessionRpState) {
  const known = new Set<string>();
  for (const c of state.activeCharacters) if (c.trim()) known.add(c.trim());
  for (const a of Object.keys(state.voiceAnchors)) if (a.trim()) known.add(a.trim());
  for (const a of Object.keys(state.cfsmDefs)) if (a.trim()) known.add(a.trim());
  for (const a of Object.keys(state.cfsmStates)) if (a.trim()) known.add(a.trim());
  return {
    knownCharacterNames: known,
    personaName: state.currentPersona?.name,
  };
}

function runStoryletCascade(state: SessionRpState, recordAudit: boolean): void {
  for (const [id, st] of state.storylets.entries()) {
    if (st.status !== "armed") continue;
    if (!st.gate) continue;
    if (evaluateGate(st.gate, state)) {
      state.storylets.set(id, { ...st, status: "triggered" });
      if (recordAudit) {
        pushAudit(state, {
          summary: `🎬 剧情解锁: ${st.title}`,
          source: "system",
        });
      }
    }
  }
}

export function isUndoTx(tx: RpTxEntry): boolean {
  const rec = tx as { reason?: string; note?: string };
  return rec.reason === "undo" || rec.note === "undo";
}

function isSamePersona(a: PersonaProfile, b: PersonaProfile): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.description === b.description &&
    (a.title ?? "") === (b.title ?? "") &&
    (a.pronouns ?? "") === (b.pronouns ?? "") &&
    (a.appearance ?? "") === (b.appearance ?? "") &&
    (a.defaultAttire ?? "") === (b.defaultAttire ?? "") &&
    (a.voiceStyle ?? "") === (b.voiceStyle ?? "") &&
    JSON.stringify(a.skills ?? []) === JSON.stringify(b.skills ?? [])
  );
}

function markAuditEntryUndone(state: SessionRpState, tx: RpTxEntry): void {
  const txJson = JSON.stringify(tx);
  for (let i = state.auditLog.length - 1; i >= 0; i--) {
    const rec = state.auditLog[i]!;
    if (!rec.undone && rec.undoTx && JSON.stringify(rec.undoTx) === txJson) {
      rec.undone = true;
      rec.undoTx = undefined;
      return;
    }
  }
  for (let i = state.auditLog.length - 1; i >= 0; i--) {
    const rec = state.auditLog[i]!;
    if (!rec.undone && rec.undoTx && rec.undoTx.kind === tx.kind) {
      rec.undone = true;
      rec.undoTx = undefined;
      return;
    }
  }
}

const DEFAULT_PERSONA: PersonaProfile = {
  id: "default",
  name: "旅人",
  description: "",
};

/** Compute a deterministic fingerprint for a PiMessage so `/rp hide` works on AgentMessage[] without entryId. */
export function computeMessageFingerprint(msg: Pick<PiMessage, "role" | "content" | "timestamp">): string {
  const text =
    typeof msg.content === "string"
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content
            .filter((b): b is { type: "text"; text: string } => Boolean(b && b.type === "text" && typeof b.text === "string"))
            .map((b) => b.text)
            .join("")
        : "";
  const head = text.trim().slice(0, 160);
  const ts = typeof msg.timestamp === "number" ? String(msg.timestamp) : "";
  return crypto.createHash("sha1").update(`${msg.role}|${ts}|${head}`).digest("hex").slice(0, 16);
}

export function createInitialRpState(): SessionRpState {
  return {
    active: false,
    cardId: null,
    cardSlug: null,
    cardSource: null,
    worldDir: null,
    greetingIndex: 0,
    activeCharacters: [],
    presetId: null,
    rawPassthrough: false,
    hudMode: "minimal",
    settlementMode: "sidecar-light",
    pacingMode: "balanced",
    responseLength: "standard",
    narrativePov: "auto",
    bannedPhrases: [],
    loreTokenBudget: 4000,
    sidecarModel: undefined,
    innerMonologue: false,
    applyPresetSampling: true,
    initialPersona: null,
    currentPersona: { ...DEFAULT_PERSONA },
    personaChangedMidSession: false,
    archetype: "companion",
    modules: { stats: true, inventory: true, clocks: true, stages: false },
    turn: 0,
    beat: 0,
    day: 1,
    worldTimeLabel: "",
    phase: "",
    era: "",
    sceneObjective: "",
    milestones: new Set<string>(),
    flags: {},
    location: "",
    presentNpcs: [],
    stats: {},
    statBounds: {},
    inventory: {},
    cfsmDefs: {},
    cfsmStates: {},
    clocks: {},
    facts: new Map(),
    beliefs: [],
    memoryBooks: new Map(),
    storylets: new Map(),
    foresights: new Map(),
    consequences: new Map(),
    objectiveUpdatedTurn: 0,
    locationGraph: {},
    commitments: new Map(),
    factions: {},
    encounter: null,
    notes: [],
    hiddenEntryIds: new Set<string>(),
    hiddenFingerprints: new Set<string>(),
    systemHiddenEntryIds: new Set<string>(),
    systemHiddenFingerprints: new Set<string>(),
    loreOverrides: {},
    loreSticky: {},
    loreCooldown: {},
    loreConsumedOneShots: new Set<string>(),
    lastMeaningfulProgressTurn: 0,
    initialLocation: "",
    voiceAnchors: {},
    physicalState: {},
    spatialNotes: "",
    npcAgendas: {},
    pairBonds: {},
    auditLog: [],
    antiGodmoding: true,
    sceneTension: 3,
    slopCounts: {},
    conditions: {},
    lastRoll: null,
    cyoaChoices: false,
    workingContextPins: [],
    workingContextMutes: {},
  };
}

function resetWorldStateInPlace(state: SessionRpState): void {
  const fresh = createInitialRpState();
  Object.assign(state, fresh);
  auditSeqMap.set(state, 0);
}

function pushAudit(state: SessionRpState, rec: Omit<TxAuditRecord, "id" | "turn">): void {
  state.auditLog.push({
    id: `tx_${state.turn}_${nextAuditSeq(state)}`,
    turn: state.turn,
    ...rec,
  });
  if (state.auditLog.length > MAX_AUDIT_LOG) {
    state.auditLog.splice(0, state.auditLog.length - MAX_AUDIT_LOG);
  }
}

function inferSourceFromReason(reason?: string): TxAuditRecord["source"] {
  if (!reason) return "tool";
  if (reason.startsWith("sidecar")) return "sidecar";
  if (reason.startsWith("panel") || reason.startsWith("manual") || reason === "undo") return "user";
  if (reason.startsWith("salvaged") || reason.startsWith("profile") || reason.startsWith("llm_analyze")) return "system";
  return "tool";
}

export function applyRpTx(state: SessionRpState, tx: RpTxEntry): void {
  if (isUndoTx(tx)) {
    markAuditEntryUndone(state, tx);
  }
  switch (tx.kind) {
    case "bind": {
      const prevPersona = state.initialPersona ?? (state.currentPersona.id !== "default" ? state.currentPersona : null);
      resetWorldStateInPlace(state);
      state.active = true;
      state.cardId = tx.cardId;
      state.cardSlug = tx.cardSlug;
      state.cardSource = tx.cardSource;
      state.worldDir = tx.worldDir;
      state.greetingIndex = tx.greetingIndex;
      state.activeCharacters = [...tx.activeCharacters];
      if (tx.presetId !== undefined) state.presetId = tx.presetId;
      if (tx.rawPassthrough !== undefined) state.rawPassthrough = tx.rawPassthrough;
      const chosenPersona = tx.persona ?? prevPersona;
      if (chosenPersona) {
        state.initialPersona = { ...chosenPersona };
        state.currentPersona = { ...chosenPersona };
      }
      break;
    }

    case "unbind":
      resetWorldStateInPlace(state);
      break;

    case "preset_set":
      state.presetId = tx.presetId;
      break;

    case "config_patch":
      if (tx.hudMode !== undefined) state.hudMode = tx.hudMode;
      if (tx.settlementMode !== undefined) state.settlementMode = tx.settlementMode;
      if (tx.pacingMode !== undefined) state.pacingMode = tx.pacingMode;
      if (tx.responseLength !== undefined) state.responseLength = tx.responseLength;
      if (tx.narrativePov !== undefined) state.narrativePov = tx.narrativePov;
      if (tx.bannedPhrases !== undefined) state.bannedPhrases = [...tx.bannedPhrases];
      if (tx.rawPassthrough !== undefined) state.rawPassthrough = tx.rawPassthrough;
      if (tx.loreTokenBudget !== undefined) state.loreTokenBudget = tx.loreTokenBudget;
      if (tx.sidecarModel !== undefined) state.sidecarModel = tx.sidecarModel || undefined;
      if (tx.innerMonologue !== undefined) state.innerMonologue = tx.innerMonologue;
      if (tx.applyPresetSampling !== undefined) state.applyPresetSampling = tx.applyPresetSampling;
      if (tx.cyoaChoices !== undefined) state.cyoaChoices = tx.cyoaChoices;
      if (tx.exposeWriteTools !== undefined) state.exposeWriteTools = tx.exposeWriteTools;
      if (tx.trueDepthInjection !== undefined) state.trueDepthInjection = tx.trueDepthInjection;
      break;

    case "persona_set":
      if (state.initialPersona === null && state.turn === 0) {
        state.initialPersona = { ...tx.persona };
        state.personaChangedMidSession = false;
      } else if (state.initialPersona) {
        state.personaChangedMidSession = !isSamePersona(state.initialPersona, tx.persona);
      } else if (state.initialPersona === null && state.turn > 0) {
        state.initialPersona = { ...state.currentPersona };
        state.personaChangedMidSession = !isSamePersona(state.initialPersona, tx.persona);
      }
      state.currentPersona = { ...tx.persona };
      break;

    case "note_set": {
      const idx = state.notes.findIndex((n) => n.id === tx.note.id);
      if (idx >= 0) {
        state.notes[idx] = { ...tx.note };
      } else {
        state.notes.push({ ...tx.note });
      }
      break;
    }

    case "note_clear":
      if (tx.noteId) {
        state.notes = state.notes.filter((n) => n.id !== tx.noteId);
      } else {
        state.notes = [];
      }
      break;

    case "hide_toggle": {
      const isSystem = Boolean(tx.reason && tx.reason !== "user");
      for (const id of tx.entryIds) {
        if (tx.hidden) {
          state.hiddenEntryIds.add(id);
          if (isSystem) state.systemHiddenEntryIds.add(id);
        } else {
          state.hiddenEntryIds.delete(id);
          state.systemHiddenEntryIds.delete(id);
        }
      }
      for (const fp of tx.fingerprints ?? []) {
        if (tx.hidden) {
          state.hiddenFingerprints.add(fp);
          if (isSystem) state.systemHiddenFingerprints.add(fp);
        } else {
          state.hiddenFingerprints.delete(fp);
          state.systemHiddenFingerprints.delete(fp);
        }
      }
      break;
    }

    case "world_snapshot_clear": {
      state.stats = {};
      state.statBounds = {};
      state.inventory = {};
      state.inventoryNotes = {};
      state.flags = {};
      state.clocks = {};
      state.cfsmDefs = {};
      state.cfsmStates = {};
      state.facts.clear();
      state.beliefs = [];
      state.foresights.clear();
      state.storylets.clear();
      state.memoryBooks.clear();
      state.conditions = {};
      state.factions = {};
      state.commitments.clear();
      state.consequences.clear();
      state.npcAgendas = {};
      state.pairBonds = {};
      state.locationGraph = {};
      state.physicalState = {};
      state.notes = [];
      state.workingContextPins = [];
      state.workingContextMutes = {};
      state.encounter = null;
      state.turn = 0;
      state.day = 1;
      break;
    }

    case "state_checkpoint": {
      if (tx.turn > state.turn) state.turn = tx.turn;
      if (tx.day > state.day) state.day = tx.day;
      if (!state.location && tx.location) state.location = tx.location;
      if (!state.era && tx.era) state.era = tx.era;
      if (!state.worldTimeLabel && tx.worldTimeLabel) state.worldTimeLabel = tx.worldTimeLabel;
      if (state.presentNpcs.length === 0 && tx.presentNpcs.length > 0) state.presentNpcs = [...tx.presentNpcs];
      for (const [k, v] of Object.entries(tx.flags ?? {})) {
        if (!(k in state.flags)) state.flags[k] = v;
      }
      for (const [actor, smap] of Object.entries(tx.stats ?? {})) {
        if (!state.stats[actor]) state.stats[actor] = { ...smap };
      }
      break;
    }

    case "cast_set":
      state.activeCharacters = [...tx.slugs];
      break;

    case "lore_toggle":
      state.loreOverrides[tx.entryId] = tx.enabled;
      break;

    case "clock_tick":
      if (tx.beatDelta > 0) {
        state.turn += 1;
        state.beat += tx.beatDelta;
        state.notes = state.notes
          .map((n) => (n.remainingTurns === null ? n : { ...n, remainingTurns: n.remainingTurns - 1 }))
          .filter((n) => n.remainingTurns === null || n.remainingTurns > 0);
        for (const ag of Object.values(state.npcAgendas)) {
          if (typeof ag.etaTurns === "number") {
            if (ag.etaTurns > 0) {
              ag.etaTurns = Math.max(0, ag.etaTurns - 1);
              if (ag.etaTurns === 0) {
                state.lastMeaningfulProgressTurn = state.turn;
                pushAudit(state, {
                  summary: `🕸 幕后日程达成: ${ag.actorId}「${ag.goal.slice(0, 22)}」`,
                  source: "system",
                });
              }
            } else if (ag.etaTurns === 0) {
              ag.etaTurns = -1;
            }
          }
        }
        // Auto-tick active encounter round
        if (state.encounter) {
          state.encounter = { ...state.encounter, round: state.encounter.round + 1 };
        }
        // Auto-tick & expire timed conditions (Buff/Debuff); skip conditions applied for this/future turn
        for (const [cid, cond] of Object.entries(state.conditions)) {
          if (cond.remainingTurns !== null) {
            if (cond.appliedTurn >= state.turn) continue;
            const nextRem = cond.remainingTurns - 1;
            if (nextRem <= 0) {
              delete state.conditions[cid];
              pushAudit(state, {
                summary: `✨ 状态解除: ${cond.actorId}·${cond.label}`,
                source: "system",
              });
            } else {
              state.conditions[cid] = { ...cond, remainingTurns: nextRem };
            }
          }
        }
        // Calm-turn sceneTension decay (-1 toward baseline 3 every 2 calm turns when no encounter is active)
        if (!state.encounter && state.turn % 2 === 0) {
          const curTension = state.sceneTension ?? 3;
          if (curTension > 3) {
            state.sceneTension = curTension - 1;
          }
        }
        // Auto-evict temporary Working Context pins & mutes (REM / memory governance TTL)
        if (state.workingContextPins && state.workingContextPins.length > 0) {
          state.workingContextPins = state.workingContextPins
            .map((p) => ({ ...p, remainingTurns: p.remainingTurns - 1 }))
            .filter((p) => p.remainingTurns > 0);
        }
        if (state.workingContextMutes) {
          for (const [mid, rem] of Object.entries(state.workingContextMutes)) {
            if (rem >= 999_000) continue; // session-long mute
            const nextRem = rem - 1;
            if (nextRem <= 0) delete state.workingContextMutes[mid];
            else state.workingContextMutes[mid] = nextRem;
          }
        }
      }
      if (tx.dayDelta) state.day += tx.dayDelta;
      if (tx.worldTimeLabel !== undefined) state.worldTimeLabel = tx.worldTimeLabel;
      else if (tx.dayDelta) state.worldTimeLabel = `第 ${state.day} 天`;
      if (tx.phase !== undefined) state.phase = tx.phase;
      if (tx.beatDelta > 0) runStoryletCascade(state, true);
      break;

    case "location_set": {
      const prevLoc = state.location;
      const prevNpcs = [...state.presentNpcs];
      if (!state.initialLocation && tx.location.trim()) {
        state.initialLocation = tx.location.trim();
      }
      state.location = tx.location;
      state.presentNpcs = sanitizeNpcList(tx.presentNpcs, getHygieneCtx(state));
      // Auto-record undirected spatial graph edge when transitioning between two distinct locations (LLM-MapRepair)
      const prevCleanPlace = normalizePlaceName(prevLoc);
      const nextCleanPlace = normalizePlaceName(tx.location);
      if (prevCleanPlace && nextCleanPlace && prevCleanPlace.toLowerCase() !== nextCleanPlace.toLowerCase()) {
        state.spatialNotes = "";
        const rid = makeRouteId(prevCleanPlace, nextCleanPlace);
        if (!state.locationGraph[rid]) {
          state.locationGraph[rid] = {
            id: rid,
            from: prevCleanPlace,
            to: nextCleanPlace,
            discoveredTurn: state.turn,
          };
        }
      }
      if (!isUndoTx(tx) && (prevLoc !== tx.location || prevNpcs.join("|") !== state.presentNpcs.join("|"))) {
        const isInitialHydration = state.turn === 0 && !prevLoc && prevNpcs.length === 0;
        if (!isInitialHydration) {
          state.lastMeaningfulProgressTurn = state.turn;
          pushAudit(state, {
            summary: `地点: ${tx.location || "(空)"}${state.presentNpcs.length ? ` [${state.presentNpcs.join("、")}]` : ""}`,
            source: "tool",
            undoTx: { kind: "location_set", location: prevLoc, presentNpcs: prevNpcs, reason: "undo" } as RpTxEntry,
          });
          runStoryletCascade(state, true);
        }
      }
      break;
    }

    case "scene_objective_set":
      if (state.sceneObjective !== tx.objective && tx.objective.trim()) {
        state.lastMeaningfulProgressTurn = state.turn;
      }
      state.sceneObjective = tx.objective;
      state.objectiveUpdatedTurn = state.turn;
      break;

    case "flag_set": {
      const hadPrev = Object.prototype.hasOwnProperty.call(state.flags, tx.flag);
      const prev = Boolean(state.flags[tx.flag]);
      state.flags[tx.flag] = tx.value;
      if (!isUndoTx(tx) && prev !== tx.value) {
        if (!(state.turn === 0 && !hadPrev)) {
          state.lastMeaningfulProgressTurn = state.turn;
          pushAudit(state, {
            summary: `Flag ${tx.flag} = ${tx.value ? "开" : "关"}`,
            source: "tool",
            undoTx: { kind: "flag_set", flag: tx.flag, value: prev, reason: "undo" } as RpTxEntry,
          });
          runStoryletCascade(state, true);
        }
      }
      break;
    }

    case "cfsm_define": {
      const normalized = normalizeCfsmAxisDef(tx.def);
      if (!state.cfsmDefs[tx.actorId]) state.cfsmDefs[tx.actorId] = {};
      state.cfsmDefs[tx.actorId]![normalized.axis] = normalized;
      if (!state.cfsmStates[tx.actorId]) state.cfsmStates[tx.actorId] = {};
      const existingRec = state.cfsmStates[tx.actorId]![normalized.axis];
      if (!existingRec || (normalized.states.length > 0 && !normalized.states.includes(existingRec.state))) {
        state.cfsmStates[tx.actorId]![normalized.axis] = {
          actorId: tx.actorId,
          axis: normalized.axis,
          state: normalized.initial,
          updatedTurn: state.turn,
        };
      }
      if (state.turn > 0) {
        pushAudit(state, {
          summary: `心态维度 ${tx.actorId}.${normalized.axis}: ${state.cfsmStates[tx.actorId]![normalized.axis]!.state}（${normalized.states.join("→")}）`,
          source: "user",
        });
      }
      break;
    }
    case "cfsm_delete": {
      if (state.cfsmDefs[tx.actorId]) delete state.cfsmDefs[tx.actorId]![tx.axis];
      if (state.cfsmStates[tx.actorId]) delete state.cfsmStates[tx.actorId]![tx.axis];
      break;
    }

    case "cfsm_transition": {
      if (!state.cfsmStates[tx.actorId]) state.cfsmStates[tx.actorId] = {};
      const prev = state.cfsmStates[tx.actorId]![tx.axis]?.state ?? tx.from;
      state.cfsmStates[tx.actorId]![tx.axis] = {
        actorId: tx.actorId,
        axis: tx.axis,
        state: tx.to,
        updatedTurn: tx.turn,
        reason: tx.reason,
      };
      if (!isUndoTx(tx)) {
        if (prev !== tx.to) state.lastMeaningfulProgressTurn = state.turn;
        pushAudit(state, {
          summary: `心态 ${tx.actorId}.${tx.axis}: ${prev} → ${tx.to}`,
          source: inferSourceFromReason(tx.reason),
          undoTx: {
            kind: "cfsm_transition",
            actorId: tx.actorId,
            axis: tx.axis,
            from: tx.to,
            to: prev,
            reason: "undo",
            turn: state.turn,
          },
        });
        runStoryletCascade(state, true);
      }
      break;
    }

    case "stat_patch": {
      if (!state.stats[tx.actorId]) state.stats[tx.actorId] = {};
      const hadPrev = Object.prototype.hasOwnProperty.call(state.stats[tx.actorId]!, tx.key);
      const prevVal = state.stats[tx.actorId]![tx.key];
      if (tx.min !== undefined || tx.max !== undefined) {
        if (!state.statBounds[tx.actorId]) state.statBounds[tx.actorId] = {};
        state.statBounds[tx.actorId]![tx.key] = {
          min: tx.min ?? state.statBounds[tx.actorId]![tx.key]?.min,
          max: tx.max ?? state.statBounds[tx.actorId]![tx.key]?.max,
        };
      }
      const checked = computeCheckedStatValue(state, tx.actorId, tx.key, tx.op, tx.value, tx.min, tx.max);
      if (checked.ok && checked.clampedValue !== undefined) {
        state.stats[tx.actorId]![tx.key] = checked.clampedValue;
        const src = inferSourceFromReason(tx.reason);
        if (src !== "system" && !isUndoTx(tx)) {
          if (!hadPrev || prevVal !== checked.clampedValue) {
            state.lastMeaningfulProgressTurn = state.turn;
          }
          pushAudit(state, {
            summary: `数值 ${tx.actorId}.${tx.key}: ${hadPrev ? String(prevVal) : "∅"} → ${String(checked.clampedValue)}`,
            source: src,
            undoTx: hadPrev
              ? { kind: "stat_patch", actorId: tx.actorId, key: tx.key, op: "set", value: prevVal!, reason: "undo" }
              : undefined,
          });
          // Vital threshold auto-condition cascade (HP/SAN <= 20% max -> auto-attach condition; > 30% -> auto-clear)
          const bounds = state.statBounds[tx.actorId]?.[tx.key];
          if (typeof checked.clampedValue === "number" && bounds?.max && bounds.max > 0) {
            const isHp = /^(?:hp|生命|生命值|血量|体力|体力值)$/i.test(tx.key);
            const isSan = /^(?:san|理智|理智值|精神|精神值)$/i.test(tx.key);
            if (isHp || isSan) {
              const condLabel = isHp ? "重伤濒危" : "理智动摇";
              const condId = `${tx.actorId.toLowerCase()}::${condLabel}`;
              const ratio = checked.clampedValue / bounds.max;
              if (ratio <= 0.2 && !state.conditions[condId]) {
                state.conditions[condId] = {
                  id: condId,
                  actorId: tx.actorId,
                  label: condLabel,
                  effect: `${tx.key} 跌破警戒线 (${checked.clampedValue}/${bounds.max})`,
                  remainingTurns: null,
                  appliedTurn: state.turn,
                };
                pushAudit(state, { summary: `⚡ 危机触发: ${tx.actorId}·${condLabel}`, source: "system" });
              } else if (ratio > 0.3 && state.conditions[condId]) {
                delete state.conditions[condId];
                pushAudit(state, { summary: `✨ 危机解除: ${tx.actorId}·${condLabel}`, source: "system" });
              }
            }
          }
          runStoryletCascade(state, true);
        }
      }
      break;
    }

    case "inventory_patch": {
      if (!state.inventory[tx.actorId]) state.inventory[tx.actorId] = {};
      const prevVal = state.inventory[tx.actorId]![tx.item] ?? 0;
      const nextVal = Math.max(0, prevVal + tx.delta);
      const appliedDelta = nextVal - prevVal;
      if (nextVal <= 0) {
        delete state.inventory[tx.actorId]![tx.item];
        if (state.inventoryNotes?.[tx.actorId]) delete state.inventoryNotes[tx.actorId]![tx.item];
      } else {
        state.inventory[tx.actorId]![tx.item] = nextVal;
        const cleanNote = (tx.note ?? "").trim();
        if (cleanNote && !["panel", "undo", "system", "sidecar", "inline_delta", "tool", "import_save"].includes(cleanNote.toLowerCase())) {
          if (!state.inventoryNotes) state.inventoryNotes = {};
          if (!state.inventoryNotes[tx.actorId]) state.inventoryNotes[tx.actorId] = {};
          state.inventoryNotes[tx.actorId]![tx.item] = cleanNote;
        }
      }
      const src = inferSourceFromReason(tx.note);
      if (src !== "system" && !isUndoTx(tx) && appliedDelta !== 0) {
        state.lastMeaningfulProgressTurn = state.turn;
        pushAudit(state, {
          summary: `物品 ${tx.actorId}·${tx.item} ${appliedDelta > 0 ? `+${appliedDelta}` : appliedDelta}`,
          source: src,
          undoTx: { kind: "inventory_patch", actorId: tx.actorId, item: tx.item, delta: -appliedDelta, note: "undo" },
        });
        runStoryletCascade(state, true);
      }
      break;
    }

    case "progress_clock": {
      const prev = state.clocks[tx.clockId];
      const prevVal = prev?.value ?? 0;
      const wasCompleted = Boolean(prev?.completed);
      const max = tx.max > 0 ? tx.max : prev?.max ?? 4;
      const val = Math.min(max, Math.max(0, prevVal + tx.delta));
      const appliedDelta = val - prevVal;
      const nowCompleted = tx.completed ?? val >= max;
      const onComplete = tx.onComplete ?? prev?.onComplete;
      const label = tx.label || prev?.label || tx.clockId;
      const completedTurn = nowCompleted
        ? (wasCompleted ? (prev?.completedTurn ?? state.turn) : state.turn)
        : undefined;
      state.clocks[tx.clockId] = {
        clockId: tx.clockId,
        label,
        value: val,
        max,
        completed: nowCompleted,
        ...(completedTurn !== undefined ? { completedTurn } : {}),
        ...(onComplete ? { onComplete } : {}),
      };
      if (!isUndoTx(tx) && appliedDelta !== 0 && !(state.turn === 0 && !prev)) {
        state.lastMeaningfulProgressTurn = state.turn;
        const cascadeNotes: string[] = [];
        if (!wasCompleted && nowCompleted) {
          if (onComplete?.setFlags) {
            for (const [fKey, fVal] of Object.entries(onComplete.setFlags)) {
              state.flags[fKey] = Boolean(fVal);
              cascadeNotes.push(`🚩${fKey}=${fVal ? "开" : "关"}`);
            }
          }
          if (onComplete?.triggerStoryletId) {
            const st = state.storylets.get(onComplete.triggerStoryletId);
            if (st && st.status === "armed") {
              state.storylets.set(st.id, { ...st, status: "triggered" });
              cascadeNotes.push(`🎬${st.title}`);
            }
          }
          for (const hook of state.foresights.values()) {
            if (hook.status === "open" && hook.dueClockId === tx.clockId) {
              cascadeNotes.push(`⚠伏笔到期:${hook.summary.slice(0, 16)}`);
            }
          }
          if (onComplete?.note) {
            cascadeNotes.push(onComplete.note);
          }
        }
        const suffix = cascadeNotes.length > 0 ? ` → ${cascadeNotes.join(" · ")}` : "";
        pushAudit(state, {
          summary: `时钟 ${label} ${val}/${max}${nowCompleted && !wasCompleted ? " 满格" : ""}${suffix}`,
          source: "tool",
          undoTx: {
            kind: "progress_clock",
            clockId: tx.clockId,
            label,
            delta: -appliedDelta,
            max,
            completed: wasCompleted,
            onComplete,
            reason: "undo",
          } as RpTxEntry,
        });
        if (!wasCompleted && nowCompleted) {
          runStoryletCascade(state, true);
        }
      }
      break;
    }

    case "fact_add": {
      const stamped = {
        ...tx.fact,
        entities: [...tx.fact.entities],
        ingestedAtTurn: tx.fact.ingestedAtTurn ?? state.turn,
        eventTimeLabel: tx.fact.eventTimeLabel ?? (state.worldTimeLabel || undefined),
      };
      state.facts.set(stamped.id, stamped);
      if (!isUndoTx(tx) && !stamped.id.startsWith("fact_init_")) {
        state.lastMeaningfulProgressTurn = state.turn;
        pushAudit(state, {
          summary: `+事实 ${stamped.statement.slice(0, 32)}`,
          source: stamped.id.startsWith("fact_manual") ? "user" : "sidecar",
          undoTx: { kind: "fact_invalidate", factId: stamped.id, validUntilTurn: state.turn, reason: "undo" },
        });
      }
      break;
    }

    case "fact_update": {
      const existing = state.facts.get(tx.factId);
      if (existing) {
        state.facts.set(tx.factId, {
          ...existing,
          statement: tx.statement !== undefined ? tx.statement : existing.statement,
          witnessIds: tx.witnessIds !== undefined ? tx.witnessIds : existing.witnessIds,
          entities: tx.entities !== undefined ? [...tx.entities] : existing.entities,
        });
      }
      break;
    }

    case "fact_invalidate": {
      const existing = state.facts.get(tx.factId);
      if (existing && existing.validUntilTurn === null) {
        state.facts.set(tx.factId, {
          ...existing,
          validUntilTurn: tx.validUntilTurn,
          supersededBy: tx.supersededBy,
        });
        if (!isUndoTx(tx)) {
          state.lastMeaningfulProgressTurn = state.turn;
          pushAudit(state, {
            summary: `失效事实 ${existing.statement.slice(0, 30)}`,
            source: inferSourceFromReason(tx.reason),
            undoTx: {
              kind: "fact_add",
              fact: { ...existing, validUntilTurn: null, supersededBy: undefined },
              reason: "undo",
            } as RpTxEntry,
          });
        }
      }
      break;
    }

    case "belief_update": {
      const existingById = tx.id ? state.beliefs.findIndex((b) => b.id && b.id === tx.id) : -1;
      const existingByPair =
        existingById < 0 && !tx.id
          ? state.beliefs.findIndex(
              (b) =>
                b.actorId.toLowerCase() === tx.actorId.toLowerCase() &&
                b.target.toLowerCase() === tx.target.toLowerCase(),
            )
          : -1;
      const existingIdx = existingById >= 0 ? existingById : existingByPair;
      const prevBelief = existingIdx >= 0 ? { ...state.beliefs[existingIdx]! } : undefined;
      const id =
        tx.id ??
        (existingIdx >= 0 && state.beliefs[existingIdx]?.id
          ? state.beliefs[existingIdx]!.id!
          : `belief_${tx.turn}_${state.beliefs.length}`);
      const record = {
        id,
        actorId: tx.actorId,
        target: tx.target,
        activatingEvent: tx.activatingEvent,
        belief: tx.belief,
        subjectiveInsight: tx.subjectiveInsight,
        emotionalTone: tx.emotionalTone,
        turn: tx.turn,
      };
      if (existingIdx >= 0) {
        state.beliefs[existingIdx] = record;
      } else {
        state.beliefs.push(record);
      }
      if (!isUndoTx(tx) && !id.startsWith("belief_init_")) {
        state.lastMeaningfulProgressTurn = state.turn;
        pushAudit(state, {
          summary: `印象 ${tx.actorId}→${tx.target}: ${tx.belief.slice(0, 26)}`,
          source: state.settlementMode === "tool-assisted" ? "tool" : "sidecar",
          undoTx: prevBelief
            ? ({ kind: "belief_update", ...prevBelief, reason: "undo" } as RpTxEntry)
            : ({ kind: "belief_remove", id, reason: "undo" } as RpTxEntry),
        });
      }
      break;
    }

    case "belief_remove": {
      if (tx.id) {
        state.beliefs = state.beliefs.filter((b) => b.id !== tx.id);
      } else if (typeof tx.index === "number" && tx.index >= 0 && tx.index < state.beliefs.length) {
        state.beliefs.splice(tx.index, 1);
      }
      break;
    }

    case "memory_book_upsert":
      state.memoryBooks.set(tx.entry.id, {
        ...tx.entry,
        entities: [...tx.entry.entities],
        keywords: [...tx.entry.keywords],
        turnRange: [tx.entry.turnRange[0], tx.entry.turnRange[1]],
      });
      break;

    case "memory_book_delete":
      state.memoryBooks.delete(tx.entryId);
      break;

    case "storylet_upsert": {
      const prevStorylet = state.storylets.get(tx.storylet.id);
      const nextStorylet = {
        ...tx.storylet,
        postEffects: tx.storylet.postEffects
          ? {
              setFlags: tx.storylet.postEffects.setFlags ? { ...tx.storylet.postEffects.setFlags } : undefined,
              nextObjective: tx.storylet.postEffects.nextObjective,
            }
          : undefined,
      };
      state.storylets.set(nextStorylet.id, nextStorylet);
      // Automatically apply Storylet postconditions upon transitioning into completed
      if (nextStorylet.status === "completed" && prevStorylet?.status !== "completed") {
        if (!isUndoTx(tx)) {
          state.lastMeaningfulProgressTurn = state.turn;
        }
        const pe = nextStorylet.postEffects;
        if (pe?.setFlags) {
          for (const [flag, val] of Object.entries(pe.setFlags)) {
            state.flags[flag] = val;
          }
        }
        if (pe?.nextObjective && pe.nextObjective.trim()) {
          state.sceneObjective = pe.nextObjective.trim();
        }
        if (nextStorylet.title.trim()) {
          state.milestones.add(nextStorylet.title.trim());
        }
        if (!isUndoTx(tx)) {
          pushAudit(state, {
            summary: `剧情卡完成: ${nextStorylet.title}`,
            source: state.settlementMode === "tool-assisted" ? "tool" : "sidecar",
            undoTx: prevStorylet
              ? ({ kind: "storylet_upsert", storylet: prevStorylet, reason: "undo" } as RpTxEntry)
              : undefined,
          });
          runStoryletCascade(state, true);
        }
      }
      break;
    }

    case "storylet_delete":
      state.storylets.delete(tx.storyletId);
      break;

    case "consequence_upsert": {
      const prev = state.consequences.get(tx.echo.id);
      state.consequences.set(tx.echo.id, { ...tx.echo });
      if (!isUndoTx(tx)) {
        state.lastMeaningfulProgressTurn = state.turn;
        pushAudit(state, {
          summary: `因果回响(${tx.echo.status === "resolved" ? "已兑现" : tx.echo.weight}): ${tx.echo.choice.slice(0, 22)}`,
          source: state.settlementMode === "tool-assisted" ? "tool" : "sidecar",
          undoTx: prev
            ? ({ kind: "consequence_upsert", echo: prev, reason: "undo" } as RpTxEntry)
            : ({ kind: "consequence_delete", echoId: tx.echo.id, reason: "undo" } as RpTxEntry),
        });
      }
      break;
    }

    case "consequence_delete": {
      const prev = state.consequences.get(tx.echoId);
      state.consequences.delete(tx.echoId);
      if (!isUndoTx(tx) && prev) {
        pushAudit(state, {
          summary: `删除因果回响: ${prev.choice.slice(0, 22)}`,
          source: "user",
          undoTx: { kind: "consequence_upsert", echo: prev, reason: "undo" } as RpTxEntry,
        });
      }
      break;
    }

    case "route_upsert": {
      const fromClean = normalizePlaceName(tx.edge.from);
      const toClean = normalizePlaceName(tx.edge.to);
      if (!fromClean || !toClean || fromClean.toLowerCase() === toClean.toLowerCase()) break;
      const rid = tx.edge.id || makeRouteId(fromClean, toClean);
      state.locationGraph[rid] = { ...tx.edge, id: rid, from: fromClean, to: toClean };
      break;
    }

    case "route_delete": {
      const prev = state.locationGraph[tx.routeId];
      delete state.locationGraph[tx.routeId];
      if (!isUndoTx(tx) && prev) {
        pushAudit(state, {
          summary: `删除路径: ${prev.from} ↔ ${prev.to}`,
          source: "user",
          undoTx: { kind: "route_upsert", edge: prev, reason: "undo" } as RpTxEntry,
        });
      }
      break;
    }

    case "commitment_upsert": {
      const prev = state.commitments.get(tx.commitment.id);
      state.commitments.set(tx.commitment.id, { ...tx.commitment });
      if (!isUndoTx(tx)) {
        state.lastMeaningfulProgressTurn = state.turn;
        pushAudit(state, {
          summary: `约定(${tx.commitment.status === "fulfilled" ? "已履约" : tx.commitment.status === "broken" ? "已违约" : "生效"}): ${tx.commitment.actor}→${tx.commitment.promise.slice(0, 18)}`,
          source: state.settlementMode === "tool-assisted" ? "tool" : "sidecar",
          undoTx: prev
            ? ({ kind: "commitment_upsert", commitment: prev, reason: "undo" } as RpTxEntry)
            : ({ kind: "commitment_delete", commitmentId: tx.commitment.id, reason: "undo" } as RpTxEntry),
        });
      }
      break;
    }

    case "commitment_delete": {
      const prev = state.commitments.get(tx.commitmentId);
      state.commitments.delete(tx.commitmentId);
      if (!isUndoTx(tx) && prev) {
        pushAudit(state, {
          summary: `删除约定: ${prev.actor}→${prev.promise.slice(0, 18)}`,
          source: "user",
          undoTx: { kind: "commitment_upsert", commitment: prev, reason: "undo" } as RpTxEntry,
        });
      }
      break;
    }

    case "faction_upsert": {
      const key = tx.faction.name.trim();
      if (!key) break;
      const prev = state.factions[key];
      const standing = Math.max(-100, Math.min(100, Math.round(tx.faction.standing)));
      const heat = Math.max(0, Math.min(6, Math.round(tx.faction.heat)));
      const wasPressured = prev ? (prev.heat >= 4 || prev.standing <= -50) : false;
      const nowPressured = heat >= 4 || standing <= -50;
      const pressureChanged = !prev || prev.heat !== heat || prev.standing !== standing;
      const lastPressureTurn = nowPressured
        ? (!wasPressured || pressureChanged ? state.turn : (prev?.lastPressureTurn ?? state.turn))
        : undefined;
      state.factions[key] = {
        ...tx.faction,
        name: key,
        standing,
        heat,
        ...(lastPressureTurn !== undefined ? { lastPressureTurn } : {}),
      };
      if (!isUndoTx(tx)) {
        state.lastMeaningfulProgressTurn = state.turn;
        pushAudit(state, {
          summary: `势力 ${key}: 声望 ${standing >= 0 ? `+${standing}` : standing} · 警戒 ${heat}/6`,
          source: state.settlementMode === "tool-assisted" ? "tool" : "sidecar",
          undoTx: prev
            ? ({ kind: "faction_upsert", faction: prev, reason: "undo" } as RpTxEntry)
            : ({ kind: "faction_delete", name: key, reason: "undo" } as RpTxEntry),
        });
        runStoryletCascade(state, true);
      }
      break;
    }

    case "faction_delete": {
      const prev = state.factions[tx.name];
      delete state.factions[tx.name];
      if (!isUndoTx(tx) && prev) {
        pushAudit(state, {
          summary: `移除势力: ${prev.name}`,
          source: "user",
          undoTx: { kind: "faction_upsert", faction: prev, reason: "undo" } as RpTxEntry,
        });
      }
      break;
    }

    case "fact_spread": {
      const fact = state.facts.get(tx.factId);
      if (!fact || fact.witnessIds === "public" || tx.newWitnesses.length === 0) break;
      const existingLow = new Set(fact.witnessIds.map((w) => w.toLowerCase()));
      const added = tx.newWitnesses.filter((w) => w.trim() && !existingLow.has(w.trim().toLowerCase()));
      if (added.length === 0) break;
      state.facts.set(fact.id, { ...fact, witnessIds: [...fact.witnessIds, ...added] });
      if (!isUndoTx(tx)) {
        pushAudit(state, {
          summary: `🗣 情报扩散: ${added.join("、")} 得知「${fact.statement.slice(0, 18)}」`,
          source: "system",
        });
      }
      break;
    }

    case "encounter_set": {
      const prevEnc = state.encounter;
      state.encounter = tx.encounter ? { ...tx.encounter } : null;
      if (!isUndoTx(tx)) {
        state.lastMeaningfulProgressTurn = state.turn;
        if (prevEnc && !tx.encounter) {
          state.sceneTension = Math.max(0, (state.sceneTension ?? 3) - 2);
        }
        pushAudit(state, {
          summary: tx.encounter ? `⚔ 遭遇战开始: ${tx.encounter.title}` : "⚔ 遭遇战结束",
          source: state.settlementMode === "tool-assisted" ? "tool" : "sidecar",
        });
      }
      break;
    }

    case "foresight_upsert": {
      const prevHook = state.foresights.get(tx.hook.id);
      state.foresights.set(tx.hook.id, { ...tx.hook, entities: [...tx.hook.entities] });
      if (!tx.hook.id.startsWith("hook_init_") || (prevHook && prevHook.status !== tx.hook.status)) {
        state.lastMeaningfulProgressTurn = state.turn;
      }
      if (tx.hook.status === "paid_off" && prevHook?.status !== "paid_off" && !isUndoTx(tx)) {
        const ms = tx.hook.summary.trim().slice(0, 32);
        if (ms) state.milestones.add(ms);
        pushAudit(state, { summary: `🔖 伏笔回收: ${tx.hook.summary.slice(0, 28)}`, source: "tool" });
        runStoryletCascade(state, true);
      }
      break;
    }

    case "era_advance":
      state.era = tx.toEra;
      state.modules.stages = true;
      state.lastMeaningfulProgressTurn = state.turn;
      for (const m of tx.milestoneUnlocked) {
        state.milestones.add(m);
      }
      runStoryletCascade(state, true);
      break;

    case "profile_apply":
      state.archetype = tx.archetype;
      state.modules = { ...tx.modules };
      if (tx.initialStage && !state.era) state.era = tx.initialStage;
      if (tx.initialTime && !state.worldTimeLabel) state.worldTimeLabel = tx.initialTime;
      break;

    case "voice_anchor_upsert": {
      const actor = tx.anchor.actorId.trim();
      if (!actor) break;
      state.voiceAnchors[actor] = {
        actorId: actor,
        speechSamples: tx.anchor.speechSamples.map((x) => x.trim()).filter(Boolean).slice(0, 4),
        backbone: tx.anchor.backbone.trim(),
        tabooBehaviors: tx.anchor.tabooBehaviors?.trim() || undefined,
      };
      break;
    }

    case "voice_anchor_delete":
      delete state.voiceAnchors[tx.actorId];
      break;

    case "physical_patch": {
      const actor = tx.snapshot.actorId.trim();
      if (actor) {
        const prev = state.physicalState[actor] ? { ...state.physicalState[actor]! } : undefined;
        const prevSpatial = state.spatialNotes;
        const cleanedSnapshot: Partial<PhysicalSnapshot> = {};
        for (const [k, v] of Object.entries(tx.snapshot)) {
          if (v !== undefined) {
            (cleanedSnapshot as Record<string, unknown>)[k] = v;
          }
        }
        const merged: PhysicalSnapshot = {
          ...(prev ?? { actorId: actor, updatedTurn: state.turn }),
          ...cleanedSnapshot,
          actorId: actor,
          updatedTurn: tx.snapshot.updatedTurn ?? state.turn,
        };
        state.physicalState[actor] = merged;
        if (tx.spatialNotes !== undefined) state.spatialNotes = tx.spatialNotes.trim();
        if (!isUndoTx(tx)) {
          const details = [merged.attire, merged.condition, merged.holding, merged.position].filter(Boolean).join(" / ");
          pushAudit(state, {
            summary: `状态外貌 ${actor}: ${details.slice(0, 42) || "更新"}`,
            source: inferSourceFromReason(tx.reason),
            undoTx: prev
              ? { kind: "physical_patch", snapshot: prev, spatialNotes: prevSpatial, reason: "undo" }
              : undefined,
          });
        }
      } else if (tx.spatialNotes !== undefined) {
        const prevSpatial = state.spatialNotes;
        const nextSpatial = tx.spatialNotes.trim();
        state.spatialNotes = nextSpatial;
        if (!isUndoTx(tx) && prevSpatial !== nextSpatial) {
          pushAudit(state, {
            summary: `空间备注: ${nextSpatial ? nextSpatial.slice(0, 32) : "(清空)"}`,
            source: inferSourceFromReason(tx.reason),
            undoTx: {
              kind: "physical_patch",
              snapshot: { actorId: "", updatedTurn: state.turn },
              spatialNotes: prevSpatial,
              reason: "undo",
            },
          });
        }
      }
      break;
    }

    case "agenda_upsert": {
      const actor = canonicalizeActorName(tx.agenda.actorId, getHygieneCtx(state));
      if (!actor || actor === "player") break;
      const prev = state.npcAgendas[actor] ? { ...state.npcAgendas[actor]! } : undefined;
      state.npcAgendas[actor] = { ...tx.agenda, actorId: actor };
      if (!isUndoTx(tx)) {
        state.lastMeaningfulProgressTurn = state.turn;
        pushAudit(state, {
          summary: `日程 ${actor}: ${tx.agenda.currentActivity.slice(0, 32)}`,
          source: state.settlementMode === "tool-assisted" ? "tool" : "sidecar",
          undoTx: prev
            ? ({ kind: "agenda_upsert", agenda: prev, reason: "undo" } as RpTxEntry)
            : ({ kind: "agenda_delete", actorId: actor, reason: "undo" } as RpTxEntry),
        });
      }
      break;
    }

    case "clock_delete":
      delete state.clocks[tx.clockId];
      break;

    case "agenda_delete":
      delete state.npcAgendas[tx.actorId];
      break;

    case "pair_bond_upsert": {
      const canon = canonicalizePairBondActors(tx.bond.actorA, tx.bond.actorB, getHygieneCtx(state));
      if (!canon) break;
      const { actorA, actorB } = canon;
      const id = makePairBondKey(actorA, actorB);
      const prev = state.pairBonds[id] ? { ...state.pairBonds[id]! } : undefined;
      const tension = Math.max(-100, Math.min(100, Math.round(tx.bond.tension)));
      const wasExtreme = prev ? Math.abs(prev.tension) >= 60 : false;
      const isExtreme = Math.abs(tension) >= 60;
      const tensionChanged = !prev || prev.tension !== tension;
      const lastCrisisTurn = isExtreme
        ? (!wasExtreme || tensionChanged ? state.turn : (prev?.lastCrisisTurn ?? state.turn))
        : undefined;
      state.pairBonds[id] = {
        ...tx.bond,
        id,
        actorA,
        actorB,
        tension,
        ...(lastCrisisTurn !== undefined ? { lastCrisisTurn } : {}),
      };
      if (!isUndoTx(tx)) {
        state.lastMeaningfulProgressTurn = state.turn;
        const bondEffects: string[] = [];
        const riftFlag = `关系破裂:${actorA}↔${actorB}`;
        const alliesFlag = `深度羁绊:${actorA}↔${actorB}`;
        if (tension <= -60 && !state.flags[riftFlag]) {
          state.flags[riftFlag] = true;
          state.flags[alliesFlag] = false;
          bondEffects.push(`🚩${riftFlag}`);
        } else if (tension >= 60 && !state.flags[alliesFlag]) {
          state.flags[alliesFlag] = true;
          state.flags[riftFlag] = false;
          bondEffects.push(`🚩${alliesFlag}`);
        }
        pushAudit(state, {
          summary: `关系 ${actorA}↔${actorB}: ${tx.bond.stance} (${tension})${bondEffects.length ? ` → ${bondEffects.join(" ")}` : ""}`,
          source: state.settlementMode === "tool-assisted" ? "tool" : "sidecar",
          undoTx: prev
            ? ({ kind: "pair_bond_upsert", bond: prev, reason: "undo" } as RpTxEntry)
            : ({ kind: "pair_bond_delete", id, reason: "undo" } as RpTxEntry),
        });
        if (bondEffects.length > 0) runStoryletCascade(state, true);
      }
      break;
    }

    case "pair_bond_delete":
      delete state.pairBonds[tx.id];
      break;

    case "lore_runtime":
      state.loreSticky = { ...tx.sticky };
      state.loreCooldown = { ...tx.cooldown };
      state.loreConsumedOneShots = new Set(tx.consumedOneShots);
      break;

    case "anti_godmoding_set":
      state.antiGodmoding = Boolean(tx.enabled);
      break;

    case "tension_set":
      if (typeof tx.value === "number" && Number.isFinite(tx.value)) {
        state.sceneTension = Math.max(0, Math.min(10, Math.round(tx.value)));
      }
      break;

    case "condition_upsert": {
      const id = tx.condition.id.trim();
      if (!id) break;
      const prev = state.conditions[id] ? { ...state.conditions[id]! } : undefined;
      state.conditions[id] = { ...tx.condition, id };
      if (!isUndoTx(tx)) {
        state.lastMeaningfulProgressTurn = state.turn;
        const ttl = tx.condition.remainingTurns !== null ? `(${tx.condition.remainingTurns}轮)` : "";
        pushAudit(state, {
          summary: `⚡ 状态 ${tx.condition.actorId}·${tx.condition.label}${ttl}`,
          source: "tool",
          undoTx: prev
            ? ({ kind: "condition_upsert", condition: prev, reason: "undo" } as RpTxEntry)
            : ({ kind: "condition_remove", id, reason: "undo" } as RpTxEntry),
        });
      }
      break;
    }

    case "condition_remove": {
      const prev = state.conditions[tx.id] ? { ...state.conditions[tx.id]! } : undefined;
      if (!prev) break;
      delete state.conditions[tx.id];
      if (!isUndoTx(tx)) {
        state.lastMeaningfulProgressTurn = state.turn;
        pushAudit(state, {
          summary: `✨ 解除状态 ${prev.actorId}·${prev.label}`,
          source: "tool",
          undoTx: { kind: "condition_upsert", condition: prev, reason: "undo" } as RpTxEntry,
        });
      }
      break;
    }

    case "roll_record": {
      state.lastRoll = { ...tx.roll, rolls: [...tx.roll.rolls], keptRolls: [...tx.roll.keptRolls] };
      if (!isUndoTx(tx)) {
        if (tx.roll.critical === "nat_min") {
          state.sceneTension = Math.min(10, (state.sceneTension ?? 3) + 2);
        } else if (tx.roll.critical === "nat_max") {
          state.sceneTension = Math.min(10, (state.sceneTension ?? 3) + 1);
        }
        const validDc = typeof tx.roll.dc === "number" && Number.isFinite(tx.roll.dc);
        if (!validDc && tx.roll.dc !== undefined && state.lastRoll) {
          state.lastRoll = { ...state.lastRoll, dc: undefined, success: undefined };
        }
        const badge =
          tx.roll.critical === "nat_max"
            ? "大成功★"
            : tx.roll.critical === "nat_min"
              ? "大失败✖"
              : validDc && tx.roll.success === true
                ? "成功✓"
                : validDc && tx.roll.success === false
                  ? "失败✗"
                  : "";
        pushAudit(state, {
          summary: `🎲 检定 ${tx.roll.expression}→${tx.roll.total}${validDc ? `/DC${tx.roll.dc}` : ""}${badge ? ` ${badge}` : ""}${tx.roll.reason ? ` (${tx.roll.reason.slice(0, 16)})` : ""}`,
          source: tx.roll.source === "manual" ? "user" : "tool",
        });
      }
      break;
    }

    case "working_context_pin": {
      if (!state.workingContextPins) state.workingContextPins = [];
      const cleaned = {
        ...tx.pin,
        title: tx.pin.title.trim(),
        text: tx.pin.text.trim(),
        remainingTurns: Math.max(1, Math.min(10, Math.round(tx.pin.remainingTurns))),
      };
      if (!cleaned.id || !cleaned.text) break;
      const idx = state.workingContextPins.findIndex((p) => p.id === cleaned.id);
      if (idx >= 0) state.workingContextPins[idx] = cleaned;
      else state.workingContextPins.push(cleaned);
      // Pinning an item overrides any active mute on that same ID
      if (state.workingContextMutes && state.workingContextMutes[cleaned.id]) {
        delete state.workingContextMutes[cleaned.id];
      }
      break;
    }

    case "working_context_unpin": {
      if (state.workingContextPins) {
        state.workingContextPins = state.workingContextPins.filter((p) => p.id !== tx.id);
      }
      break;
    }

    case "working_context_mute": {
      if (!state.workingContextMutes) state.workingContextMutes = {};
      if (tx.turns <= 0) {
        delete state.workingContextMutes[tx.id];
      } else {
        state.workingContextMutes[tx.id] = Math.round(tx.turns);
        // Muting an item also removes any active pin on that same ID
        if (state.workingContextPins) {
          state.workingContextPins = state.workingContextPins.filter((p) => p.id !== tx.id);
        }
      }
      break;
    }

    case "working_context_clear": {
      state.workingContextPins = [];
      state.workingContextMutes = {};
      break;
    }
  }
}

/**
 * Deterministically replay the full L1 world state strictly from THIS session's branch.
 * NEVER auto-activates from project-level config! Only explicit `bind` in this branch activates RP mode.
 */
export function replayBranchState(branch: PiSessionEntry[]): SessionRpState {
  const state = createInitialRpState();
  auditSeqMap.set(state, 0);

  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== RP_ENTRY_TYPE) continue;
    const data = entry.data as RpTxEntry | undefined;
    if (!data || typeof data !== "object" || typeof data.kind !== "string") continue;
    applyRpTx(state, data);
  }

  return state;
}
