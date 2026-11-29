/**
 * Unified Salience-Ranked Drama Director (`src/context/salience-director.ts`).
 *
 * Keeps ALL 22+ subsystems intact in state while solving Zone 3 attention dilution:
 *  - Normalizes all 9 dynamic narrative triggers (Storylets, Clocks, Dice Crits, Agendas,
 *    Commitments, Consequences, Foresights, Factions, Pair Bonds) into scored `SalienceCandidate`s.
 *  - Incorporates `state.sceneTension`, `SceneRegister`, scene entity overlap, and urgency.
 *  - Enforces MMR per-source diversity cap (max 2 beats from any single subsystem) so no
 *    accumulated ledger can starve critical beats (like a full Clock or Critical Failure).
 *  - Returns `surfacedIds` so `<rp_recalled_context>` & `<rp_living_world>` suppress exact
 *    duplicates, keeping Zone 3 crisp, high-signal, and zero-redundancy.
 */

import type { EntityRegistry } from "../memory/entity-registry.js";
import type { SessionRpState } from "../types.js";
import type { SceneRegister } from "./epistemic-projection.js";

export type SalienceSource =
  | "storylet"
  | "clock"
  | "dice_crit"
  | "agenda"
  | "commitment"
  | "consequence"
  | "foresight"
  | "faction"
  | "bond";

export interface SalienceCandidate {
  id: string;
  source: SalienceSource;
  entities: string[];
  /** Base urgency 0..10 (e.g. dice_crit=10, clock_full=9.5, hard_storylet=9, agenda_due=8.5, commitment=8) */
  urgency: number;
  renderedLine: string;
  /** Optional raw entity/hook/agenda ID to suppress duplicate emission in lower-priority Zone 3 sections */
  dedupId?: string;
}

export interface SalienceSelectionResult {
  beats: string[];
  selected: SalienceCandidate[];
  surfacedForesightIds: Set<string>;
  surfacedAgendaActors: Set<string>;
  droppedCount: number;
}

export function scoreSalienceCandidate(
  c: SalienceCandidate,
  state: SessionRpState,
  register: SceneRegister,
  recentEntities: Set<string>,
  registry?: EntityRegistry,
): number {
  let score = c.urgency;

  // 1. Scene entity overlap (present NPCs, current location, or mentioned in recent text)
  let hitCount = 0;
  for (const rawEnt of c.entities) {
    if (!rawEnt) continue;
    const canon = (registry ? registry.resolveCanonical(rawEnt) : rawEnt).toLowerCase();
    if (recentEntities.has(canon) || recentEntities.has(rawEnt.toLowerCase())) {
      hitCount += 1;
    }
  }
  score += Math.min(4.5, hitCount * 2.25);

  // 2. SceneRegister + sceneTension alignment (wires state.sceneTension into live direction!)
  const tension = typeof state.sceneTension === "number" ? state.sceneTension : 3;
  const tensionBoost = (tension - 3) * 0.25; // -0.75 .. +1.75
  if (register === "tactical_crisis" && (c.source === "dice_crit" || c.source === "clock" || c.source === "faction")) {
    score += 2.0 + tensionBoost;
  } else if (register === "court_intrigue" && (c.source === "faction" || c.source === "commitment" || c.source === "bond")) {
    score += 2.0;
  } else if (register === "investigation" && (c.source === "foresight" || c.source === "storylet" || c.source === "consequence")) {
    score += 1.8;
  } else if (register === "intimate_banter" && (c.source === "bond" || c.source === "commitment")) {
    score += 1.5;
  } else if (register === "intimate_banter" && c.source === "faction" && c.urgency < 8) {
    score -= 2.0; // Suppress low-heat faction noise during quiet emotional scenes
  }

  return score;
}

/**
 * Select Top-K highest-salience beats with MMR per-source diversity cap (default K=6, maxPerSource=2).
 */
export function selectSalientDramaBeats(options: {
  candidates: SalienceCandidate[];
  state: SessionRpState;
  register: SceneRegister;
  recentText: string;
  registry?: EntityRegistry;
  maxBeats?: number;
  maxPerSource?: number;
}): SalienceSelectionResult {
  const {
    candidates,
    state,
    register,
    recentText,
    registry,
    maxBeats = 6,
    maxPerSource = 2,
  } = options;

  if (candidates.length === 0) {
    return {
      beats: [],
      selected: [],
      surfacedForesightIds: new Set(),
      surfacedAgendaActors: new Set(),
      droppedCount: 0,
    };
  }

  const recentEntities = new Set<string>();
  const addEnt = (e: string) => {
    const clean = e.trim();
    if (!clean) return;
    recentEntities.add(clean.toLowerCase());
    if (registry) {
      recentEntities.add(registry.resolveCanonical(clean).toLowerCase());
    }
  };
  if (state.location) addEnt(state.location);
  for (const npc of state.presentNpcs) addEnt(npc);
  if (registry && recentText) {
    for (const ent of registry.scanEntities(recentText)) addEnt(ent);
  }

  const scored = candidates.map((c, idx) => ({
    candidate: c,
    score: scoreSalienceCandidate(c, state, register, recentEntities, registry),
    idx,
  }));

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);

  const selected: SalienceCandidate[] = [];
  const sourceCounts = new Map<SalienceSource, number>();
  const surfacedForesightIds = new Set<string>();
  const surfacedAgendaActors = new Set<string>();

  for (const item of scored) {
    if (selected.length >= maxBeats) break;
    const count = sourceCounts.get(item.candidate.source) ?? 0;
    if (count >= maxPerSource && item.candidate.urgency < 9.5) continue;
    sourceCounts.set(item.candidate.source, count + 1);
    selected.push(item.candidate);
    if (item.candidate.source === "foresight" && item.candidate.dedupId) {
      surfacedForesightIds.add(item.candidate.dedupId);
    }
    if (item.candidate.source === "agenda" && item.candidate.dedupId) {
      surfacedAgendaActors.add(item.candidate.dedupId.toLowerCase());
    }
  }

  return {
    beats: selected.map((s) => s.renderedLine),
    selected,
    surfacedForesightIds,
    surfacedAgendaActors,
    droppedCount: Math.max(0, candidates.length - selected.length),
  };
}
