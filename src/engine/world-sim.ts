/**
 * Pure-Text World Simulation Engine (v6.5):
 *  1. Spatial Memory Graph (LLM-MapRepair 2026): incremental 1-hop local location topology.
 *  2. NPC Commitments / Promises Ledger (Craft 2026 gap): prevents NPCs from forgetting promises.
 *  3. Dynamic Rumor & Epistemic Propagation (IEEE ToG 2026): bonded NPCs share witnessed secrets.
 *  4. Faction Standing & Heat (Blades in the Dark): political pushback & entanglements.
 *  5. Lightweight Pure-Text Tactical Encounter Frame: stakes, round, and positions only during clashes.
 */

import type {
  ActiveEncounter,
  FactionStanding,
  LocationEdge,
  NpcCommitment,
  RpTxEntry,
  SessionRpState,
} from "../types.js";
import type { EntityRegistry } from "../memory/entity-registry.js";

export function normalizePlaceName(raw: string): string {
  return raw.replace(/[（(][^）)]*[）)]/g, "").trim();
}

export function makeRouteId(from: string, to: string): string {
  const a = normalizePlaceName(from).toLowerCase();
  const b = normalizePlaceName(to).toLowerCase();
  return [a, b].sort().join("<->");
}

/** Format ONLY the 1-hop spatial neighborhood of the current location (LLM-MapRepair local context). */
export function formatLocalTopology(state: SessionRpState): string | null {
  const cur = normalizePlaceName(state.location);
  if (!cur) return null;
  const curLow = cur.toLowerCase();
  const neighbors: string[] = [];
  for (const edge of Object.values(state.locationGraph)) {
    const aLow = normalizePlaceName(edge.from).toLowerCase();
    const bLow = normalizePlaceName(edge.to).toLowerCase();
    if (aLow === curLow) {
      neighbors.push(`${edge.to}${edge.travelNote ? `(${edge.travelNote})` : ""}`);
    } else if (bLow === curLow && !edge.oneWay) {
      neighbors.push(`${edge.from}${edge.travelNote ? `(${edge.travelNote})` : ""}`);
    }
  }
  if (neighbors.length === 0) return null;
  return neighbors.slice(0, 6).join(", ");
}

/**
 * Select active commitments that should be visible to the AI right now:
 *  - Due/overdue (`dueTurn <= state.turn`)
 *  - Freshly created (`state.turn - createdTurn <= 1`) so manual panel commitments work immediately
 *  - Involves any present NPC (alias-aware) or the player/persona
 *  - Mentioned orally in `recentText` (actor, target, or promise keywords)
 */
export function selectDueCommitments(
  state: SessionRpState,
  recentText = "",
  registry?: EntityRegistry,
): NpcCommitment[] {
  const norm = (n: string) => (registry ? registry.resolveCanonical(n).toLowerCase() : n.trim().toLowerCase());
  const presentSet = new Set(state.presentNpcs.map(norm));
  const personaLow = norm(state.currentPersona?.name ?? "");
  const recentLow = recentText.toLowerCase();
  const out: NpcCommitment[] = [];

  for (const c of state.commitments.values()) {
    if (c.status !== "active") continue;
    const actorNorm = norm(c.actor);
    const targetNorm = norm(c.target);
    const overdue = c.dueTurn !== undefined && state.turn >= c.dueTurn;
    const freshlyCreated = state.turn - c.createdTurn <= 1;
    const involvesPresentOrPlayer =
      presentSet.has(actorNorm) ||
      presentSet.has(targetNorm) ||
      actorNorm === "player" ||
      (Boolean(personaLow) && actorNorm === personaLow);
    const mentioned =
      Boolean(recentLow) &&
      ((c.actor.length >= 2 && recentLow.includes(c.actor.toLowerCase())) ||
        (c.target.length >= 2 && recentLow.includes(c.target.toLowerCase())) ||
        (c.promise.match(/[\u4e00-\u9fff]{2,4}|[a-zA-Z]{4,}/g) ?? []).some((kw) =>
          recentLow.includes(kw.toLowerCase()),
        ));

    if (overdue || freshlyCreated || involvesPresentOrPlayer || mentioned) {
      out.push(c);
    }
  }
  return out.slice(0, 6);
}

const SILENCE_OR_SURVEILLANCE_RE =
  /(?:窃听|监听|监视|禁声|肃静|不得交谈|隔音|沉默|戒严|密探|surveillance|eavesdrop|silence|quiet|monitored|watched|no\s+talking)/i;
const WHISPERING_RE = /(?:低语|耳语|私语|密谈|传音|whisper|hushed)/i;

/**
 * Deterministic zero-LLM Epistemic Propagation:
 * When an NPC who witnessed a non-player-only secret shares the current scene with another NPC
 * with whom they have a strong positive pair bond (tension >= 40), propagate knowledge naturally.
 * Uses EntityRegistry alias matching when available, respects silence/surveillance spatial notes,
 * and avoids leaking player-related secrets in front of the player unless deeply bonded (>= 70) or whispering.
 */
export function propagateSecretsOnScene(
  state: SessionRpState,
  commitTx: (tx: RpTxEntry) => void,
  registry?: EntityRegistry,
): number {
  if (state.presentNpcs.length < 2) return 0;
  const spatial = state.spatialNotes ?? "";
  if (spatial && SILENCE_OR_SURVEILLANCE_RE.test(spatial)) return 0;

  const same = (a: string, b: string) =>
    registry ? registry.sameEntity(a, b) : a.trim().toLowerCase() === b.trim().toLowerCase();
  const personaName = state.currentPersona?.name ?? "";
  const isPlayerName = (n: string) => {
    const low = n.trim().toLowerCase();
    if (low === "player" || low === "user") return true;
    return Boolean(personaName) && same(n, personaName);
  };
  const isWhispering = Boolean(spatial) && WHISPERING_RE.test(spatial);

  // Build positive bond adjacency among present NPCs (threshold: tension >= 40)
  const trustedNeighbors = new Map<string, Array<{ name: string; tension: number }>>();
  const findPresent = (actor: string): string | undefined =>
    state.presentNpcs.find((p) => same(p, actor));

  for (const bond of Object.values(state.pairBonds)) {
    if (bond.tension < 40) continue;
    const aName = findPresent(bond.actorA);
    const bName = findPresent(bond.actorB);
    if (aName && bName && !same(aName, bName)) {
      const aKey = (registry ? registry.resolveCanonical(aName) : aName).toLowerCase();
      const bKey = (registry ? registry.resolveCanonical(bName) : bName).toLowerCase();
      if (!trustedNeighbors.has(aKey)) trustedNeighbors.set(aKey, []);
      if (!trustedNeighbors.has(bKey)) trustedNeighbors.set(bKey, []);
      trustedNeighbors.get(aKey)!.push({ name: bName, tension: bond.tension });
      trustedNeighbors.get(bKey)!.push({ name: aName, tension: bond.tension });
    }
  }
  if (trustedNeighbors.size === 0) return 0;

  let propagated = 0;
  for (const fact of state.facts.values()) {
    if (fact.validUntilTurn !== null || fact.witnessIds === "public") continue;
    if (state.turn - fact.validFromTurn < 2) continue; // Wait at least 2 turns before gossip spreads

    const involvesPlayer = fact.entities.some((ent) => isPlayerName(ent));
    const newRecipients: string[] = [];

    for (const w of fact.witnessIds) {
      if (isPlayerName(w)) continue;
      const wKey = (registry ? registry.resolveCanonical(w) : w).toLowerCase();
      const allies = trustedNeighbors.get(wKey) ?? [];
      for (const ally of allies) {
        if (involvesPlayer && !isWhispering && ally.tension < 70) continue;
        const alreadyWitness = fact.witnessIds.some((ew) => same(ew, ally.name));
        const alreadyQueued = newRecipients.some((nr) => same(nr, ally.name));
        if (!alreadyWitness && !alreadyQueued) {
          newRecipients.push(ally.name);
        }
      }
    }

    if (newRecipients.length > 0) {
      commitTx({
        kind: "fact_spread",
        factId: fact.id,
        newWitnesses: newRecipients,
        via: "bonded_scene",
      });
      propagated += newRecipients.length;
      if (propagated >= 3) break; // Cap per turn to keep world dynamics organic
    }
  }
  return propagated;
}

/**
 * Select factions with high Heat (>=4) or hostile standing (<=-50) for <rp_drama_beat>.
 * Fires immediately when newly crossed (`state.turn === lastPressureTurn`) and again
 * once cooldown (`>= 3` turns) has elapsed, rather than going permanently silent.
 */
export function selectFactionPressures(state: SessionRpState): FactionStanding[] {
  const out: FactionStanding[] = [];
  for (const f of Object.values(state.factions)) {
    if (f.heat < 4 && f.standing > -50) continue;
    if (f.lastPressureTurn !== undefined) {
      const elapsed = state.turn - f.lastPressureTurn;
      if (elapsed > 0 && elapsed < 3) continue;
    }
    out.push(f);
  }
  return out.slice(0, 2);
}

/** Format lightweight pure-text tactical encounter frame when an encounter is active. */
export function formatEncounterFrame(enc: ActiveEncounter | null, conditions?: SessionRpState["conditions"]): string | null {
  if (!enc) return null;
  const lines = [
    `<rp_encounter>`,
    `Active Encounter: ${enc.title} (Round ${enc.round}) | Stakes: ${enc.stakes || "survive / prevail"}`,
    ...(enc.combatants.length > 0
      ? [
          `Positions & Status: ${enc.combatants
            .map((c) => {
              const conds = conditions
                ? Object.values(conditions)
                    .filter((cd) => cd.actorId.toLowerCase() === c.name.toLowerCase())
                    .map((cd) => cd.label)
                : [];
              const merged = [c.status, ...conds].filter(Boolean).join(", ");
              return `${c.name}[${c.position || "engaged"}${merged ? ` · ${merged}` : ""}]`;
            })
            .join(" | ")}`,
        ]
      : []),
    `Keep action crisp with clear position, effect, and cost (update \`encounter:\` or \`encounter_end\` in [[RP_DELTA]]).`,
    `</rp_encounter>`,
  ];
  return lines.join("\n");
}
