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

  // 2. `stat_patch` -> automatic adjacent CFSM stage progression when a stat matches a CFSM axis
  if (tx.kind === "stat_patch" && typeof tx.value === "number") {
    const actorDefs = state.cfsmDefs[tx.actorId];
    const actorStates = state.cfsmStates[tx.actorId];
    const bounds = state.statBounds[tx.actorId]?.[tx.key];
    if (actorDefs && actorStates && bounds && typeof bounds.max === "number") {
      const min = typeof bounds.min === "number" ? bounds.min : 0;
      const span = bounds.max - min;
      if (span > 0) {
        const canonKey = resolveCanonicalStatKey(state, tx.actorId, tx.key).toLowerCase();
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
          const ratio = Math.max(0, Math.min(0.9999, (tx.value - min) / span));
          const targetIdx = Math.floor(ratio * def.states.length);
          const targetState = def.states[targetIdx];
          if (targetState && targetState !== curRec.state) {
            const check = validateCfsmTransition(state as SessionRpState, tx.actorId, axis, targetState);
            if (check.ok) {
              derived.push({
                kind: "cfsm_transition",
                actorId: tx.actorId,
                axis,
                from: curRec.state,
                to: targetState,
                reason: `causal_stat:${tx.key}=${tx.value}`,
                turn: state.turn,
              });
            }
          }
        }
      }
    }
  }

  // 3. `faction_upsert` with extreme Heat (>= 5) -> auto-arm a faction entanglement storylet
  if (tx.kind === "faction_upsert" && tx.faction.heat >= 5) {
    const storyletId = `st_fac_heat_${tx.faction.name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_")}`;
    const existing = state.storylets.get(storyletId);
    if (!existing || existing.status === "completed") {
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

  // 5. Broken commitment ripple (commitment_broken_ripple): spawns consequence echo + betrayed belief + tension bump
  if (tx.kind === "commitment_upsert" && tx.commitment.status === "broken") {
    const c = tx.commitment;
    const echoId = `echo_broken_${c.id}`;
    // Idempotent guard: only fire ripple once per broken commitment ID
    if (!state.consequences.has(echoId)) {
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
  }

  // 6. Unify physicalState.condition -> mechanical state.conditions so injuries/restraints affect rolls & encounters
  if (tx.kind === "physical_patch" && tx.snapshot.condition?.trim()) {
    const condLabel = tx.snapshot.condition.trim();
    if (/^(?:正常|健康|良好|无恙|无异常|无|normal|healthy|fine|ok|none|unharmed)$/i.test(condLabel)) {
      return derived;
    }
    const condId = `phys_${tx.snapshot.actorId.toLowerCase()}_${condLabel.slice(0, 12)}`;
    if (!state.conditions[condId]) {
      derived.push({
        kind: "condition_upsert",
        condition: {
          id: condId,
          actorId: tx.snapshot.actorId,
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
