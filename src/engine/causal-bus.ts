/**
 * Deterministic Cross-System Causal Cascade Bus (`src/engine/causal-bus.ts`).
 *
 * Unifies Tavern Next's 22+ subsystems into a single cohesive reactive loop:
 *  - Every committed `RpTxEntry` passes through cycle-guarded (`maxDepth=3`) pure cascade rules.
 *  - Child `RpTxEntry` mutations are persisted explicitly via `emitChild`, keeping `replayBranchState`
 *    100% pure & deterministic and preserving reversible undo integrity.
 */

import type { EntityRegistry } from "../memory/entity-registry.js";
import type { RpTxEntry, SessionRpState } from "../types.js";
import { resolveCanonicalStatKey, validateCfsmTransition } from "./cfsm.js";
import { makeRouteId } from "./world-sim.js";
import { parseTimeSpan } from "./temporal.js";
import { findSupersededFactsForStatement } from "../memory/bitemporal.js";
import { canonicalizeActorName } from "./entity-hygiene.js";
import { makePairBondKey } from "./state-replay.js";

export interface CausalBusContext {
  registry?: EntityRegistry;
  maxDepth?: number;
}

export interface CausalRuleResult {
  derived: RpTxEntry[];
}

/**
 * Evaluate deterministic secondary ripples after `tx` has already been applied to `state`.
 * `prevLocation` / `prevStatVal` etc. are captured before `applyRpTx` runs.
 */
export function evaluateCausalCascades(args: {
  tx: RpTxEntry;
  prevLocation: string;
  state: Readonly<SessionRpState>;
  ctx?: CausalBusContext;
}): RpTxEntry[] {
  const { tx, prevLocation, state, ctx } = args;
  const registry = ctx?.registry;
  const derived: RpTxEntry[] = [];

  // 1. `location_set` -> travel time from `locationGraph` -> `clock_tick` + arriving `npcAgendas`
  if (tx.kind === "location_set" && prevLocation && tx.location && prevLocation !== tx.location) {
    const edgeId = makeRouteId(prevLocation, tx.location);
    const edge = state.locationGraph[edgeId];
    if (edge?.travelNote) {
      const span = parseTimeSpan(edge.travelNote);
      if (span.dayDelta > 0) {
        derived.push({
          kind: "clock_tick",
          beatDelta: 0,
          dayDelta: span.dayDelta,
        });
      }
    }
    // Check if any off-screen NPCs with etaTurns === 0 have arrived at the new location (batched into one location_set!)
    const nextLocLow = tx.location.toLowerCase();
    const arrivingActors: string[] = [];
    for (const ag of Object.values(state.npcAgendas)) {
      if (ag.etaTurns === 0) {
        const agText = `${ag.goal} ${ag.currentActivity}`.toLowerCase();
        if (agText.includes(nextLocLow)) {
          const alreadyPresent = state.presentNpcs.some((n) =>
            registry ? registry.sameEntity(n, ag.actorId) : n.toLowerCase() === ag.actorId.toLowerCase(),
          );
          if (!alreadyPresent) arrivingActors.push(ag.actorId);
          derived.push({ kind: "agenda_delete", actorId: ag.actorId });
        }
      }
    }
    if (arrivingActors.length > 0) {
      derived.push({
        kind: "location_set",
        location: tx.location,
        presentNpcs: Array.from(new Set([...state.presentNpcs, ...arrivingActors])),
      });
    }
  }

  // 1b. `clock_tick` -> auto-arrive off-screen NPCs whose agenda reached etaTurns === 0 at current location
  if (tx.kind === "clock_tick" && tx.beatDelta > 0 && state.location) {
    const curLocLow = state.location.toLowerCase();
    const arrivingActors: string[] = [];
    for (const ag of Object.values(state.npcAgendas)) {
      if (ag.etaTurns === 0) {
        const agText = `${ag.goal} ${ag.currentActivity}`.toLowerCase();
        if (agText.includes(curLocLow)) {
          const alreadyPresent = state.presentNpcs.some((n) =>
            registry ? registry.sameEntity(n, ag.actorId) : n.toLowerCase() === ag.actorId.toLowerCase(),
          );
          if (!alreadyPresent) arrivingActors.push(ag.actorId);
          derived.push({ kind: "agenda_delete", actorId: ag.actorId });
        }
      }
    }
    if (arrivingActors.length > 0) {
      derived.push({
        kind: "location_set",
        location: state.location,
        presentNpcs: Array.from(new Set([...state.presentNpcs, ...arrivingActors])),
      });
    }
  }

  // 2. `stat_patch` -> automatic adjacent CFSM stage progression when a stat matches a CFSM axis
  if (tx.kind === "stat_patch") {
    const findCIKey = <T>(obj: Record<string, T> | undefined, target: string): string | undefined => {
      if (!obj) return undefined;
      if (Object.prototype.hasOwnProperty.call(obj, target)) return target;
      const low = target.trim().toLowerCase();
      return Object.keys(obj).find(
        (k) => k.trim().toLowerCase() === low || (registry ? registry.sameEntity(k, target) : false),
      );
    };
    const statsActorKey = findCIKey(state.stats, tx.actorId);
    const statsKey = statsActorKey ? findCIKey(state.stats[statsActorKey], tx.key) : undefined;
    const currentVal = statsActorKey && statsKey ? state.stats[statsActorKey]?.[statsKey] : undefined;
    const defActorKey = findCIKey(state.cfsmDefs, tx.actorId);
    const stateActorKey = findCIKey(state.cfsmStates, tx.actorId);
    const boundsActorKey = findCIKey(state.statBounds, tx.actorId);
    const boundsKey = boundsActorKey ? findCIKey(state.statBounds[boundsActorKey], tx.key) : undefined;
    const actorDefs = defActorKey ? state.cfsmDefs[defActorKey] : undefined;
    const actorStates = stateActorKey ? state.cfsmStates[stateActorKey] : undefined;
    const bounds = boundsActorKey && boundsKey ? state.statBounds[boundsActorKey]?.[boundsKey] : undefined;
    if (typeof currentVal === "number" && Number.isFinite(currentVal) && actorDefs && actorStates && bounds && typeof bounds.max === "number") {
      const min = typeof bounds.min === "number" ? bounds.min : 0;
      const span = bounds.max - min;
      if (span > 0) {
        const targetActorId = defActorKey ?? tx.actorId;
        const canonKey = resolveCanonicalStatKey(state as SessionRpState, targetActorId, tx.key).toLowerCase();
        for (const [axis, def] of Object.entries(actorDefs)) {
          if (def.states.length < 2) continue;
          const axisLow = axis.toLowerCase();
          const keyMatchesAxis =
            axisLow === canonKey ||
            axisLow.includes(canonKey) ||
            canonKey.includes(axisLow);
          if (!keyMatchesAxis) continue;
          const curRec = actorStates[axis];
          if (!curRec) continue;
          const ratio = Math.max(0, Math.min(0.9999, (currentVal - min) / span));
          const targetIdx = Math.floor(ratio * def.states.length);
          const targetState = def.states[targetIdx];
          if (targetState && targetState !== curRec.state) {
            const check = validateCfsmTransition(state as SessionRpState, targetActorId, axis, targetState);
            if (check.ok) {
              derived.push({
                kind: "cfsm_transition",
                actorId: targetActorId,
                axis,
                from: curRec.state,
                to: targetState,
                reason: `causal_stat:${tx.key}=${currentVal}`,
                turn: state.turn,
              });
            }
          }
        }
      }
    }
  }

  // 3. `faction_upsert` with extreme Heat (>= 5) -> auto-arm a faction entanglement storylet (with cooldown)
  if (tx.kind === "faction_upsert" && tx.faction.heat >= 5) {
    const storyletId = `st_fac_heat_${tx.faction.name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_")}`;
    const existing = state.storylets.get(storyletId);
    const cooldownElapsed = !existing || (existing.status === "completed" && state.turn - existing.createdTurn >= 6);
    if (cooldownElapsed) {
      derived.push({
        kind: "storylet_upsert",
        storylet: {
          id: storyletId,
          title: `势力通缉：${tx.faction.name}施压`,
          triggerPrompt: `${tx.faction.name}的警觉/热力已达 ${tx.faction.heat}/6（当前立场：${tx.faction.stance}），其暗哨、执法者或外围眼线开始主动介入主角所在区域。`,
          status: "triggered",
          oneTime: true,
          createdTurn: state.turn,
        },
      });
    }
  }

  // 4. `fact_add` -> unified bi-temporal supersession check (covers tools + sidecar + inline-delta uniformly)
  if (tx.kind === "fact_add" && tx.fact.validUntilTurn === null) {
    const superseded = findSupersededFactsForStatement(state, tx.fact.statement, tx.fact.entities, registry);
    for (const oldFact of superseded) {
      if (oldFact.id === tx.fact.id) continue;
      derived.push({
        kind: "fact_invalidate",
        factId: oldFact.id,
        validUntilTurn: state.turn,
        supersededBy: tx.fact.id,
        reason: "causal_superseded",
      });
    }
  }

  // 5. Commitment ripples (broken -> penalty + echo + betrayed belief + tension; fulfilled -> bond/faction boost + trusting belief - tension)
  if (tx.kind === "commitment_upsert" && (tx as { reason?: string }).reason !== "undo") {
    const c = tx.commitment;
    const known = new Set<string>([
      ...state.activeCharacters,
      ...Object.keys(state.voiceAnchors),
      ...Object.keys(state.cfsmDefs),
      ...Object.keys(state.cfsmStates),
    ]);
    const hctx = { knownCharacterNames: known, personaName: state.currentPersona?.name };
    const actorCanon = canonicalizeActorName(c.actor, hctx) ?? c.actor.trim();
    const targetCanon = canonicalizeActorName(c.target, hctx) ?? c.target.trim();
    const bondKey = makePairBondKey(actorCanon, targetCanon);
    const existingBond = state.pairBonds[bondKey];
    const targetLow = c.target.trim().toLowerCase();
    const actorLow = c.actor.trim().toLowerCase();
    const matchedFacKey = Object.keys(state.factions).find(
      (fk) => fk.toLowerCase() === targetLow || fk.toLowerCase() === actorLow,
    );

    if (c.status === "broken") {
      const echoId = `echo_broken_${c.id}`;
      // Idempotent guard: only fire ripple once per broken commitment ID
      if (!state.consequences.has(echoId)) {
        if (existingBond) {
          const nextTension = Math.max(-100, Math.min(100, existingBond.tension - 15));
          derived.push({
            kind: "pair_bond_upsert",
            bond: { ...existingBond, tension: nextTension, updatedTurn: state.turn },
          });
        } else if (matchedFacKey) {
          const fac = state.factions[matchedFacKey]!;
          const nextStanding = Math.max(-100, Math.min(100, fac.standing - 10));
          const nextStance =
            nextStanding <= -50 ? "敌对" : nextStanding <= -15 ? "戒备" : nextStanding >= 50 ? "盟友" : nextStanding >= 15 ? "友善" : "中立";
          derived.push({
            kind: "faction_upsert",
            faction: { ...fac, standing: nextStanding, stance: nextStance, updatedTurn: state.turn },
          });
        }
        derived.push({
          kind: "consequence_upsert",
          echo: {
            id: echoId,
            choice: `${c.actor} 违背了对 ${c.target} 的约定：${c.promise}`,
            consequence: `${c.target} 对 ${c.actor} 产生猜忌或报复心理，后续交涉阻力上升`,
            entities: [c.actor, c.target].filter(Boolean),
            weight: "high",
            plantedTurn: state.turn,
            status: "pending",
          },
        });
        derived.push({
          kind: "belief_update",
          actorId: c.target,
          target: c.actor,
          activatingEvent: `违背承诺：${c.promise}`,
          belief: `对方不可轻信，曾当面失约。`,
          emotionalTone: "betrayed",
          turn: state.turn,
        });
        derived.push({
          kind: "tension_set",
          value: Math.min(10, (state.sceneTension ?? 3) + 2),
          reason: `broken_commitment:${c.id}`,
        });
      }
    } else if (c.status === "fulfilled") {
      const fulfilledBeliefId = `belief_fulfilled_${c.id}`;
      if (!state.beliefs.some((b) => b.id === fulfilledBeliefId)) {
        if (existingBond) {
          const nextTension = Math.max(-100, Math.min(100, existingBond.tension + 10));
          derived.push({
            kind: "pair_bond_upsert",
            bond: { ...existingBond, tension: nextTension, updatedTurn: state.turn },
          });
        } else if (matchedFacKey) {
          const fac = state.factions[matchedFacKey]!;
          const nextStanding = Math.max(-100, Math.min(100, fac.standing + 8));
          const nextStance =
            nextStanding <= -50 ? "敌对" : nextStanding <= -15 ? "戒备" : nextStanding >= 50 ? "盟友" : nextStanding >= 15 ? "友善" : "中立";
          derived.push({
            kind: "faction_upsert",
            faction: { ...fac, standing: nextStanding, stance: nextStance, updatedTurn: state.turn },
          });
        }
        derived.push({
          kind: "belief_update",
          id: fulfilledBeliefId,
          actorId: c.target,
          target: c.actor,
          activatingEvent: `履行承诺：${c.promise}`,
          belief: `对方言出必行，值得信赖。`,
          emotionalTone: "trusting",
          turn: state.turn,
        });
        derived.push({
          kind: "tension_set",
          value: Math.max(0, (state.sceneTension ?? 3) - 1),
          reason: `fulfilled_commitment:${c.id}`,
        });
      }
    }
  }

  // 6. Unify physicalState.condition -> mechanical state.conditions so injuries/restraints affect rolls & encounters
  if (tx.kind === "physical_patch" && tx.snapshot.actorId.trim() && tx.snapshot.condition !== undefined) {
    const actorClean = tx.snapshot.actorId.trim();
    const actorLow = actorClean.toLowerCase();
    const condLabel = tx.snapshot.condition.trim();
    const isHealthy =
      !condLabel ||
      /^(?:正常|健康|良好|无恙|无异常|无|normal|healthy|fine|ok|none|unharmed)$/i.test(condLabel);
    const targetCondId = isHealthy ? "" : `${actorLow}::${condLabel.toLowerCase()}`;

    for (const existing of Object.values(state.conditions)) {
      if (
        existing.actorId.toLowerCase() === actorLow &&
        existing.effect === "源自物理状态" &&
        existing.id !== targetCondId
      ) {
        derived.push({ kind: "condition_remove", id: existing.id, reason: "causal_physical_clear" });
      }
    }

    if (!isHealthy && !state.conditions[targetCondId]) {
      derived.push({
        kind: "condition_upsert",
        condition: {
          id: targetCondId,
          actorId: actorClean,
          label: condLabel,
          effect: "源自物理状态",
          remainingTurns: null,
          appliedTurn: state.turn,
        },
      });
    }
  }

  return derived;
}
