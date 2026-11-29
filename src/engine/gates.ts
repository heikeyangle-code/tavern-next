/**
 * Physical Era / Milestone Gates (NCP-Bench / TimeChara) & Epistemic Visibility Filter (FANToM).
 * Upgraded with EntityRegistry alias canonicalization + CFSM, Faction, and Inventory gates!
 */

import type { BiTemporalFact, GateCondition, SessionRpState } from "../types.js";
import type { EntityRegistry } from "../memory/entity-registry.js";

function actorsMatch(a: string, b: string, registry?: EntityRegistry): boolean {
  if (a.trim().toLowerCase() === b.trim().toLowerCase()) return true;
  if (registry) return registry.sameEntity(a, b);
  return false;
}

export function evaluateGate(
  gate: GateCondition | undefined,
  state: SessionRpState,
  registry?: EntityRegistry,
): boolean {
  if (!gate) return true;

  if (gate.minTurn !== undefined && state.turn < gate.minTurn) {
    return false;
  }
  if (gate.everyNTurns !== undefined && gate.everyNTurns > 0) {
    if (state.turn === 0 || state.turn % gate.everyNTurns !== 0) {
      return false;
    }
  }
  if (gate.requiredEra !== undefined && state.era !== gate.requiredEra) {
    return false;
  }
  if (gate.requiredMilestones && gate.requiredMilestones.length > 0) {
    for (const m of gate.requiredMilestones) {
      if (!state.milestones.has(m) && !state.flags[m]) return false;
    }
  }
  if (gate.requiredFlags && gate.requiredFlags.length > 0) {
    for (const f of gate.requiredFlags) {
      if (!state.flags[f]) return false;
    }
  }
  if (gate.forbiddenFlags && gate.forbiddenFlags.length > 0) {
    for (const f of gate.forbiddenFlags) {
      if (state.flags[f]) return false;
    }
  }
  if (gate.requiredLocations && gate.requiredLocations.length > 0) {
    const loc = state.location.toLowerCase();
    const matched = gate.requiredLocations.some((req) => loc.includes(req.toLowerCase()));
    if (!matched) return false;
  }
  if (gate.requiredNpcPresent && gate.requiredNpcPresent.length > 0) {
    const norm = (n: string) => (registry ? registry.resolveCanonical(n).toLowerCase() : n.toLowerCase());
    const present = new Set(state.presentNpcs.map(norm));
    const allPresent = gate.requiredNpcPresent.every((req) => present.has(norm(req)));
    if (!allPresent) return false;
  }
  if (gate.statChecks && gate.statChecks.length > 0) {
    for (const check of gate.statChecks) {
      const targetKey = check.key.toLowerCase();
      let matchedVal: number | undefined;
      if (check.actorId) {
        for (const [actor, stats] of Object.entries(state.stats)) {
          if (!actorsMatch(actor, check.actorId, registry)) continue;
          for (const [k, v] of Object.entries(stats)) {
            if (k.toLowerCase() === targetKey && typeof v === "number") {
              matchedVal = v;
              break;
            }
          }
          if (matchedVal !== undefined) break;
        }
      } else {
        for (const stats of Object.values(state.stats)) {
          for (const [k, v] of Object.entries(stats)) {
            if (k.toLowerCase() === targetKey && typeof v === "number") {
              matchedVal = v;
              break;
            }
          }
          if (matchedVal !== undefined) break;
        }
      }
      if (matchedVal === undefined) return false;
      if (check.gte !== undefined && matchedVal < check.gte) return false;
      if (check.lte !== undefined && matchedVal > check.lte) return false;
    }
  }
  if (gate.cfsmChecks && gate.cfsmChecks.length > 0) {
    for (const check of gate.cfsmChecks) {
      const targetAxis = check.axis.trim().toLowerCase();
      const allowedStates = new Set(check.inStates.map((s) => s.trim().toLowerCase()).filter(Boolean));
      if (!targetAxis || allowedStates.size === 0) continue;
      let matched = false;
      for (const [actor, axes] of Object.entries(state.cfsmStates)) {
        if (check.actorId && !actorsMatch(actor, check.actorId, registry)) continue;
        for (const [axisKey, rec] of Object.entries(axes)) {
          if (axisKey.trim().toLowerCase() === targetAxis) {
            if (allowedStates.has(rec.state.trim().toLowerCase())) {
              matched = true;
              break;
            }
          }
        }
        if (matched) break;
      }
      if (!matched) return false;
    }
  }
  if (gate.factionChecks && gate.factionChecks.length > 0) {
    for (const check of gate.factionChecks) {
      const targetName = check.name.trim();
      if (!targetName) continue;
      let fac = state.factions[targetName];
      if (!fac) {
        for (const [fName, fVal] of Object.entries(state.factions)) {
          if (actorsMatch(fName, targetName, registry)) {
            fac = fVal;
            break;
          }
        }
      }
      if (!fac) return false;
      if (check.minStanding !== undefined && fac.standing < check.minStanding) return false;
      if (check.maxStanding !== undefined && fac.standing > check.maxStanding) return false;
      if (check.minHeat !== undefined && fac.heat < check.minHeat) return false;
      if (check.maxHeat !== undefined && fac.heat > check.maxHeat) return false;
    }
  }
  if (gate.hasItems && gate.hasItems.length > 0) {
    const personaName = state.currentPersona?.name ?? "";
    for (const check of gate.hasItems) {
      const targetItem = check.item.trim().toLowerCase();
      if (!targetItem) continue;
      const minQty = check.minQty ?? 1;
      let totalQty = 0;
      for (const [actor, inv] of Object.entries(state.inventory)) {
        if (check.actorId) {
          const isPlayerTarget =
            check.actorId.trim().toLowerCase() === "player" ||
            (Boolean(personaName) && actorsMatch(check.actorId, personaName, registry));
          const isPlayerActor =
            actor.trim().toLowerCase() === "player" ||
            (Boolean(personaName) && actorsMatch(actor, personaName, registry));
          if (!(actorsMatch(actor, check.actorId, registry) || (isPlayerTarget && isPlayerActor))) {
            continue;
          }
        }
        for (const [itemName, qty] of Object.entries(inv)) {
          if (itemName.trim().toLowerCase() === targetItem && typeof qty === "number" && qty > 0) {
            totalQty += qty;
          }
        }
      }
      if (totalQty < minQty) return false;
    }
  }

  return true;
}

/** Check whether a specific NPC (or any of their aliases) can epistemically know a given fact. */
export function isFactVisibleToActor(
  fact: BiTemporalFact,
  actorId: string,
  registry?: EntityRegistry,
): boolean {
  if (fact.witnessIds === "public") return true;
  if (registry) {
    return fact.witnessIds.some((w) => registry.sameEntity(w, actorId));
  }
  const target = actorId.toLowerCase();
  return fact.witnessIds.some((w) => w.toLowerCase() === target);
}

/**
 * Partition active facts into:
 *  - `known`: public facts or facts witnessed by every present NPC (alias-aware!)
 *  - `blindSpots`: facts witnessed by someone else, annotated with which present NPCs DO NOT know them
 */
export function partitionEpistemicFacts(
  facts: BiTemporalFact[],
  presentNpcs: string[],
  registry?: EntityRegistry,
): {
  known: BiTemporalFact[];
  blindSpots: Array<{ fact: BiTemporalFact; ignorantNpcs: string[] }>;
} {
  const known: BiTemporalFact[] = [];
  const blindSpots: Array<{ fact: BiTemporalFact; ignorantNpcs: string[] }> = [];

  for (const fact of facts) {
    if (fact.witnessIds === "public" || presentNpcs.length === 0) {
      known.push(fact);
      continue;
    }
    const ignorant = presentNpcs.filter((npc) => !isFactVisibleToActor(fact, npc, registry));
    if (ignorant.length === 0) {
      known.push(fact);
    } else {
      blindSpots.push({ fact, ignorantNpcs: ignorant });
    }
  }

  return { known, blindSpots };
}
