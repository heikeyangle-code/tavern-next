/**
 * Epistemic Projection (`PCView` / `DirectorView`) & Deterministic Scene Register Classifier.
 *
 * Guarantees strict information-theoretic separation between:
 *  - `PCView` (`mode: "pc"`): Zero-spoiler player-character projection used by `actionIdeas`,
 *    `actionImpersonate`, and default `actionSidePrompt`. Physically excludes unwitnessed secrets,
 *    off-screen `npcAgendas`, hidden `storylets`, and `beliefs.subjectiveInsight`.
 *  - `DirectorView` (`mode: "director"`): Omniscient Fabula projection used by `actionInterlude`
 *    and explicit director-mode `actionSidePrompt`. Includes blind spots, agendas, pair bonds,
 *    factions, CFSM ladders, voice anchors, foresights, consequences, and working context pins/mutes.
 */

import type {
  ActiveCondition,
  ActiveEncounter,
  BiTemporalFact,
  DreamBelief,
  ConsequenceEcho,
  CompiledCard,
  FactionStanding,
  ForesightHook,
  NpcAgenda,
  NpcCommitment,
  NpcPairBond,
  PersonaDisguise,
  PersonaSkill,
  PhysicalSnapshot,
  ProgressClock,
  SessionRpState,
  StoryletEntry,
  VoiceAnchor,
  WorkingContextPin,
} from "../types.js";
import { isFactVisibleToActor } from "../engine/gates.js";
import { getActiveFacts } from "../memory/bitemporal.js";
import type { EntityRegistry } from "../memory/entity-registry.js";

export type SceneRegister =
  | "intimate_banter"
  | "tactical_crisis"
  | "investigation"
  | "court_intrigue"
  | "exploration";

const CRISIS_RE =
  /(?:战斗|搏斗|厮杀|袭击|伏击|追杀|逃亡|爆炸|中箭|流血|拔剑|拔刀|开枪|包围|危机|血泊|倒计时|引爆|抢救|attack|ambush|fight|combat|shoot|blade|blood|chase|escape|explosion|danger|critical|weapon|hostage)/i;
const INVESTIGATION_RE =
  /(?:线索|证据|尸体|现场|调查|侦查|推理|嫌疑|脚印|血迹|密室|密码|档案|日记|目击|查明|真相|异常|clue|evidence|corpse|investigate|inspect|suspect|mystery|fingerprint|secret|witness|trace|forensic|alibi)/i;
const INTRIGUE_RE =
  /(?:朝堂|宫廷|谈判|交易|筹码|密谋|派系|势力|盟约|背叛|勒索|施压|试探|博弈|条件|使节|贵族|权谋|议会|court|negotiate|leverage|bargain|scheme|faction|treaty|betray|blackmail|noble|envoy|diplomacy|conspiracy|politics)/i;
const EXPLORATION_RE =
  /(?:启程|赶路|探索|荒野|森林|山脉|遗迹|地牢|迷宫|渡口|航行|地图|前路|营地|翻越|穿越|旅途|explore|travel|journey|wilderness|forest|ruins|dungeon|cave|road|harbor|map|camp|expedition|frontier)/i;
const BANTER_RE =
  /(?:喝茶|咖啡|微笑|轻笑|闲聊|晚饭|散步|日常|安静|温柔|靠在|打趣|调侃|发呆|夕阳|雨声|coffee|tea|smile|laugh|banter|quiet|gentle|dinner|walk|whisper|tease|cozy|relax)/i;
const HOSTILE_CFSM_RE =
  /(?:guarded|wary|hostile|suspicious|cold|distrust|antagonistic|resentful|敌对|戒备|警惕|怀疑|敌意|防备|冷淡|愤恨)/i;
const WARM_CFSM_RE =
  /(?:warm|trust|intimate|affection|fond|close|friendly|devoted|信任|亲密|好感|依赖|温和|友善|亲近|爱慕)/i;

/**
 * Deterministically classify the active scene's dramatic register from live world state + recent text.
 */
export function classifySceneRegister(state: SessionRpState, recentText = ""): SceneRegister {
  if (state.encounter) {
    return "tactical_crisis";
  }

  const scores: Record<SceneRegister, number> = {
    intimate_banter: 0,
    tactical_crisis: 0,
    investigation: 0,
    court_intrigue: 0,
    exploration: 0,
  };

  // 0. Elevated sceneTension nudges tactical/intrigue salience
  if (typeof state.sceneTension === "number" && state.sceneTension >= 7) {
    scores.tactical_crisis += (state.sceneTension - 6) * 0.6;
  }

  // 1. Archetype priors (gentle, easily overridden by concrete live signals)
  switch (state.archetype) {
    case "mystery":
      scores.investigation += 2.2;
      break;
    case "rpg-sandbox":
      scores.exploration += 1.4;
      scores.tactical_crisis += 0.8;
      break;
    case "epic-saga":
      scores.court_intrigue += 1.5;
      scores.exploration += 1.0;
      break;
    case "ensemble":
      scores.court_intrigue += 1.0;
      scores.intimate_banter += 1.0;
      break;
    case "slice-of-life":
    case "companion":
    default:
      scores.intimate_banter += 1.8;
      break;
  }

  // 2. Faction pressure / heat -> court_intrigue or tactical_crisis
  for (const fac of Object.values(state.factions)) {
    if (fac.heat >= 5 || fac.standing <= -70) {
      scores.tactical_crisis += 2.2;
      scores.court_intrigue += 1.4;
    } else if (fac.heat >= 3 || fac.standing <= -35) {
      scores.court_intrigue += 1.8;
    }
  }

  // 3. Active clocks pressure
  for (const clk of Object.values(state.clocks)) {
    if (clk.completed) continue;
    const ratio = clk.max > 0 ? clk.value / clk.max : 0;
    if (ratio >= 0.75) {
      scores.tactical_crisis += 1.8;
    } else if (ratio >= 0.5) {
      scores.tactical_crisis += 0.8;
      scores.investigation += 0.5;
    }
    if (INVESTIGATION_RE.test(clk.label)) scores.investigation += 1.2;
    if (CRISIS_RE.test(clk.label)) scores.tactical_crisis += 1.4;
    if (INTRIGUE_RE.test(clk.label)) scores.court_intrigue += 1.2;
  }

  // 4. Present NPC CFSM stances
  const presentLower = new Set(state.presentNpcs.map((n) => n.toLowerCase()));
  for (const [actor, axes] of Object.entries(state.cfsmStates)) {
    if (presentLower.size > 0 && !presentLower.has(actor.toLowerCase())) continue;
    for (const rec of Object.values(axes)) {
      if (HOSTILE_CFSM_RE.test(rec.state)) {
        scores.court_intrigue += 1.1;
        scores.tactical_crisis += 0.6;
      } else if (WARM_CFSM_RE.test(rec.state)) {
        scores.intimate_banter += 1.1;
      }
    }
  }

  // 5. Scene objective & recent text cues
  const signalText = `${state.sceneObjective || ""}\n${state.location || ""}\n${recentText.slice(-1600)}`;
  const countMatches = (re: RegExp) => {
    const g = new RegExp(re.source, "gi");
    return (signalText.match(g) ?? []).length;
  };
  scores.tactical_crisis += Math.min(5, countMatches(CRISIS_RE) * 1.6);
  scores.investigation += Math.min(5, countMatches(INVESTIGATION_RE) * 1.5);
  scores.court_intrigue += Math.min(5, countMatches(INTRIGUE_RE) * 1.4);
  scores.exploration += Math.min(4.5, countMatches(EXPLORATION_RE) * 1.3);
  scores.intimate_banter += Math.min(4.5, countMatches(BANTER_RE) * 1.2);

  if (state.pacingMode === "relaxed") scores.intimate_banter += 1.0;
  if (state.pacingMode === "dramatic") scores.tactical_crisis += 0.8;

  const order: SceneRegister[] = [
    "tactical_crisis",
    "investigation",
    "court_intrigue",
    "exploration",
    "intimate_banter",
  ];
  let best: SceneRegister = "intimate_banter";
  let bestScore = -Infinity;
  for (const reg of order) {
    if (scores[reg] > bestScore) {
      bestScore = scores[reg];
      best = reg;
    }
  }
  return best;
}

export interface PcInventoryItem {
  item: string;
  qty: number;
  note?: string;
}

export interface ProjectedPersona {
  name: string;
  title?: string;
  pronouns?: string;
  description: string;
  appearance?: string;
  defaultAttire?: string;
  voiceStyle?: string;
  skills: PersonaSkill[];
  disguise?: PersonaDisguise;
}

export interface CfsmLadderView {
  actor: string;
  axis: string;
  current: string;
  ladder: string;
}

export interface EpistemicProjection {
  mode: "pc" | "director";
  register: SceneRegister;
  cardName: string;
  turn: number;
  era: string;
  worldTimeLabel: string;
  location: string;
  presentNpcs: string[];
  sceneObjective: string;
  spatialNotes: string;
  persona: ProjectedPersona;
  pcPhysicalState: PhysicalSnapshot | null;
  visiblePhysicalStates: PhysicalSnapshot[];
  pcInventory: PcInventoryItem[];
  pcStats: Record<string, number | string | boolean>;
  pcConditions: ActiveCondition[];
  pcKnownFacts: BiTemporalFact[];
  activeCommitments: NpcCommitment[];
  activeEncounter: ActiveEncounter | null;
  // Director-only fields (strictly undefined in mode === "pc")
  hiddenFacts?: Array<{ fact: BiTemporalFact; visibility: string }>;
  npcAgendas?: NpcAgenda[];
  pairBonds?: NpcPairBond[];
  factions?: FactionStanding[];
  cfsmLadders?: CfsmLadderView[];
  voiceAnchors?: VoiceAnchor[];
  foresights?: ForesightHook[];
  consequences?: ConsequenceEcho[];
  beliefs?: DreamBelief[];
  storylets?: StoryletEntry[];
  clocks?: ProgressClock[];
  activeFlags?: string[];
  allStats?: Record<string, Record<string, number | string | boolean>>;
  workingContextPins?: WorkingContextPin[];
  workingContextMutes?: Record<string, number>;
}

function findActorRecord<T>(
  map: Record<string, T> | undefined,
  actorIds: string[],
  registry?: EntityRegistry,
): T | undefined {
  if (!map) return undefined;
  for (const target of actorIds) {
    if (!target) continue;
    if (Object.prototype.hasOwnProperty.call(map, target)) return map[target];
    const tLow = target.toLowerCase();
    for (const [k, v] of Object.entries(map)) {
      if (k.toLowerCase() === tLow || (registry && registry.sameEntity(k, target))) {
        return v;
      }
    }
  }
  return undefined;
}

export function buildEpistemicProjection(options: {
  state: SessionRpState;
  card: CompiledCard;
  mode: "pc" | "director";
  registry?: EntityRegistry;
  recentText?: string;
}): EpistemicProjection {
  const { state, card, mode, registry, recentText = "" } = options;
  const persona = state.currentPersona;
  const pcAliases = ["player", persona.name, ...(persona.aliases ?? [])].filter(Boolean);
  const register = classifySceneRegister(state, recentText);

  // PC physical state & observable present NPC physical states
  const pcPhysicalState = findActorRecord(state.physicalState, pcAliases, registry) ?? null;
  const presentLower = new Set(state.presentNpcs.map((n) => n.toLowerCase()));
  const visiblePhysicalStates = Object.values(state.physicalState).filter((ps) => {
    const low = ps.actorId.toLowerCase();
    if (pcAliases.some((a) => a.toLowerCase() === low || (registry && registry.sameEntity(a, ps.actorId)))) {
      return false;
    }
    if (presentLower.size === 0) return false;
    return presentLower.has(low) || Boolean(registry && state.presentNpcs.some((n) => registry.sameEntity(n, ps.actorId)));
  });

  // PC inventory (merge "player" + persona.name without double counting)
  const invMerged = new Map<string, PcInventoryItem>();
  for (const [actor, invMap] of Object.entries(state.inventory)) {
    const isPc = pcAliases.some(
      (a) => a.toLowerCase() === actor.toLowerCase() || (registry && registry.sameEntity(a, actor)),
    );
    if (!isPc) continue;
    for (const [item, qty] of Object.entries(invMap)) {
      if (qty <= 0) continue;
      const note = state.inventoryNotes?.[actor]?.[item];
      const existing = invMerged.get(item);
      if (existing) {
        existing.qty += qty;
        if (!existing.note && note) existing.note = note;
      } else {
        invMerged.set(item, { item, qty, note });
      }
    }
  }
  const pcInventory = Array.from(invMerged.values());

  // PC stats
  const pcStats: Record<string, number | string | boolean> = {};
  for (const [actor, statMap] of Object.entries(state.stats)) {
    const isPc = pcAliases.some(
      (a) => a.toLowerCase() === actor.toLowerCase() || (registry && registry.sameEntity(a, actor)),
    );
    if (!isPc) continue;
    Object.assign(pcStats, statMap);
  }

  // PC conditions
  const pcConditions = Object.values(state.conditions).filter((c) =>
    pcAliases.some((a) => a.toLowerCase() === c.actorId.toLowerCase() || (registry && registry.sameEntity(a, c.actorId))),
  );

  // Active facts (getActiveFacts returns newest-first!)
  const allActiveFacts = getActiveFacts(state, registry);
  const pcKnownFacts = allActiveFacts
    .filter((f) => pcAliases.some((a) => isFactVisibleToActor(f, a, registry)))
    .slice(0, 14);

  // Active commitments: in PCView only expose commitments involving PC; DirectorView sees present NPCs too
  const activeCommitments = Array.from(state.commitments.values())
    .filter((c) => {
      if (c.status !== "active") return false;
      const matchesPc = (name: string) =>
        pcAliases.some((a) => a.toLowerCase() === name.toLowerCase() || (registry && registry.sameEntity(a, name)));
      if (mode === "pc") {
        return matchesPc(c.actor) || matchesPc(c.target);
      }
      const matchesPresent = (name: string) =>
        presentLower.has(name.toLowerCase()) ||
        (registry ? state.presentNpcs.some((n) => registry.sameEntity(n, name)) : false);
      return matchesPc(c.actor) || matchesPc(c.target) || matchesPresent(c.actor) || matchesPresent(c.target);
    })
    .slice(0, 8);

  const projectedPersona: ProjectedPersona = {
    name: persona.name,
    title: persona.title,
    pronouns: persona.pronouns,
    description: (persona.description || "").slice(0, 1200),
    appearance: persona.appearance,
    defaultAttire: persona.defaultAttire,
    voiceStyle: persona.voiceStyle,
    skills: persona.skills ?? [],
    disguise: persona.disguise?.active ? persona.disguise : undefined,
  };

  const base: EpistemicProjection = {
    mode,
    register,
    cardName: card.identity.name,
    turn: state.turn,
    era: state.era,
    worldTimeLabel: state.worldTimeLabel,
    location: state.location,
    presentNpcs: [...state.presentNpcs],
    sceneObjective: state.sceneObjective,
    spatialNotes: state.spatialNotes,
    persona: projectedPersona,
    pcPhysicalState,
    visiblePhysicalStates,
    pcInventory,
    pcStats,
    pcConditions,
    pcKnownFacts,
    activeCommitments,
    activeEncounter: state.encounter,
  };

  if (mode === "pc") {
    return base;
  }

  // DirectorView (Omniscient Fabula)
  const hiddenFacts = allActiveFacts
    .filter(
      (f) =>
        f.witnessIds !== "public" &&
        (!isFactVisibleToActor(f, "player", registry) ||
          state.presentNpcs.some((npc) => !isFactVisibleToActor(f, npc, registry))),
    )
    .slice(0, 14)
    .map((fact) => ({
      fact,
      visibility: fact.witnessIds === "public" ? "公开" : `仅:${fact.witnessIds.join(",")}`,
    }));

  const cfsmLadders: CfsmLadderView[] = [];
  for (const [actor, axes] of Object.entries(state.cfsmStates)) {
    for (const [axis, rec] of Object.entries(axes)) {
      const def = state.cfsmDefs[actor]?.[axis];
      const ladder =
        def && def.states.length >= 2
          ? def.states.map((s) => (s === rec.state ? `[${s}]` : s)).join(" → ")
          : `[${rec.state}]`;
      cfsmLadders.push({ actor, axis, current: rec.state, ladder });
    }
  }

  return {
    ...base,
    hiddenFacts,
    npcAgendas: Object.values(state.npcAgendas),
    pairBonds: Object.values(state.pairBonds),
    factions: Object.values(state.factions),
    cfsmLadders,
    voiceAnchors: Object.values(state.voiceAnchors),
    foresights: Array.from(state.foresights.values()).filter((h) => h.status === "open").slice(0, 10),
    consequences: Array.from(state.consequences.values()).filter((c) => c.status === "pending").slice(0, 8),
    beliefs: state.beliefs.slice(-10),
    storylets: Array.from(state.storylets.values()).filter((s) => s.status !== "completed").slice(0, 8),
    clocks: Object.values(state.clocks),
    activeFlags: Object.entries(state.flags)
      .filter(([, v]) => Boolean(v))
      .map(([k]) => k),
    allStats: state.stats,
    workingContextPins: (state.workingContextPins ?? []).filter((p) => p.remainingTurns > 0),
    workingContextMutes: state.workingContextMutes ? { ...state.workingContextMutes } : {},
  };
}

function formatPhysical(ps: PhysicalSnapshot): string {
  const effAttire = ps.attire || ps.outfit;
  const effPos = ps.position || ps.posture;
  return [
    effAttire ? `attire=${effAttire}` : null,
    ps.condition ? `condition=${ps.condition}` : null,
    ps.holding ? `holding=${ps.holding}` : null,
    effPos ? `position=${effPos}` : null,
  ]
    .filter(Boolean)
    .join(" | ");
}

/** Format an EpistemicProjection into a compact, LLM-ready context block. */
export function formatEpistemicProjection(proj: EpistemicProjection): string {
  const sections: string[] = [];

  sections.push(
    `Scene: ${[proj.era, proj.worldTimeLabel, proj.location, `Turn ${proj.turn}`].filter(Boolean).join(" · ") || "(unset)"} | Register: ${proj.register} | Present: ${proj.presentNpcs.join(", ") || "none"}`,
  );
  if (proj.sceneObjective) sections.push(`Objective: ${proj.sceneObjective}`);

  // Persona summary
  const p = proj.persona;
  const pParts = [
    `${p.name}${p.title ? ` (${p.title})` : ""}${p.pronouns ? ` [${p.pronouns}]` : ""}`,
    p.description ? `desc: ${p.description}` : null,
    p.appearance ? `appearance: ${p.appearance}` : null,
    p.voiceStyle ? `voiceStyle: ${p.voiceStyle}` : null,
    p.skills.length > 0
      ? `skills: ${p.skills.map((s) => `${s.name}${s.level ? `(${s.level})` : ""}${s.modifier !== undefined ? ` ${s.modifier >= 0 ? "+" : ""}${s.modifier}` : ""}`).join(", ")}`
      : null,
    p.disguise?.active
      ? `ACTIVE DISGUISE: coverName="${p.disguise.coverName}", coverIdentity="${p.disguise.coverIdentity}"${p.disguise.coverAppearance ? `, coverAppearance="${p.disguise.coverAppearance}"` : ""}`
      : null,
  ].filter(Boolean);
  sections.push(`Player Persona: ${pParts.join(" | ")}`);

  if (proj.pcPhysicalState) {
    const line = formatPhysical(proj.pcPhysicalState);
    if (line) sections.push(`Player Physical State: ${line}`);
  }
  if (proj.visiblePhysicalStates.length > 0) {
    const lines = proj.visiblePhysicalStates
      .slice(0, 6)
      .map((ps) => `- ${ps.actorId}: ${formatPhysical(ps)}`)
      .filter((l) => !l.endsWith(": "));
    if (lines.length > 0) sections.push(`Observable NPC States:\n${lines.join("\n")}`);
  }
  if (proj.spatialNotes) sections.push(`Space/Occlusion: ${proj.spatialNotes}`);
  if (proj.pcInventory.length > 0) {
    sections.push(
      `Player Inventory: ${proj.pcInventory.slice(0, 12).map((i) => `${i.item}×${i.qty}${i.note ? `(${i.note})` : ""}`).join(", ")}`,
    );
  }
  if (Object.keys(proj.pcStats).length > 0) {
    sections.push(
      `Player Stats: ${Object.entries(proj.pcStats).slice(0, 10).map(([k, v]) => `${k}=${String(v)}`).join(" | ")}`,
    );
  }
  if (proj.pcConditions.length > 0) {
    sections.push(
      `Player Conditions: ${proj.pcConditions.map((c) => `${c.label}${c.effect ? `(${c.effect})` : ""}`).join(", ")}`,
    );
  }
  if (proj.activeEncounter) {
    const enc = proj.activeEncounter;
    sections.push(
      `Active Encounter: ${enc.title} (Round ${enc.round}) | Stakes: ${enc.stakes || "high"}${enc.combatants.length ? ` | Combatants: ${enc.combatants.map((c) => `${c.name}[${c.position || "engaged"}${c.status ? `·${c.status}` : ""}]`).join(", ")}` : ""}`,
    );
  }
  if (proj.activeCommitments.length > 0) {
    sections.push(
      `Active Commitments:\n${proj.activeCommitments.map((c) => `- ${c.actor} → ${c.target}: ${c.promise}${c.dueLabel ? ` (${c.dueLabel})` : ""}`).join("\n")}`,
    );
  }
  if (proj.pcKnownFacts.length > 0) {
    sections.push(
      `Known Facts (Newest First):\n${proj.pcKnownFacts.slice(0, 10).map((f) => `- [T${f.validFromTurn}] ${f.statement}`).join("\n")}`,
    );
  }

  if (proj.mode === "director") {
    if (proj.hiddenFacts && proj.hiddenFacts.length > 0) {
      sections.push(
        `Hidden Facts & Epistemic Blind Spots:\n${proj.hiddenFacts.map((h) => `- [T${h.fact.validFromTurn}|${h.visibility}] ${h.fact.statement}`).join("\n")}`,
      );
    }
    if (proj.activeFlags && proj.activeFlags.length > 0) {
      sections.push(`Active Flags: ${proj.activeFlags.join(", ")}`);
    }
    if (proj.clocks && proj.clocks.length > 0) {
      sections.push(
        `Clocks: ${proj.clocks.map((c) => `${c.label}:${c.value}/${c.max}${c.completed ? "(done)" : ""}`).join(" | ")}`,
      );
    }
    if (proj.cfsmLadders && proj.cfsmLadders.length > 0) {
      sections.push(
        `Character CFSM Ladders:\n${proj.cfsmLadders.slice(0, 12).map((c) => `- ${c.actor}.${c.axis}: ${c.ladder}`).join("\n")}`,
      );
    }
    if (proj.voiceAnchors && proj.voiceAnchors.length > 0) {
      sections.push(
        `Voice & Backbone Anchors:\n${proj.voiceAnchors.slice(0, 6).map((v) => `- ${v.actorId}: ${v.backbone}${v.speechSamples.length ? ` | voice: ${v.speechSamples.slice(0, 2).join(" / ")}` : ""}${v.tabooBehaviors ? ` | never: ${v.tabooBehaviors}` : ""}`).join("\n")}`,
      );
    }
    if (proj.beliefs && proj.beliefs.length > 0) {
      sections.push(
        `Character Beliefs (DualMem):\n${proj.beliefs.map((b) => `- [T${b.turn}] ${b.actorId}→${b.target}: ${b.belief}${b.subjectiveInsight ? ` (subtext: ${b.subjectiveInsight})` : ""}`).join("\n")}`,
      );
    }
    if (proj.npcAgendas && proj.npcAgendas.length > 0) {
      sections.push(
        `Off-Screen NPC Agendas:\n${proj.npcAgendas.map((a) => `- ${a.actorId}${typeof a.etaTurns === "number" ? `(ETA ${a.etaTurns}t)` : ""}: ${a.currentActivity} (goal: ${a.goal})`).join("\n")}`,
      );
    }
    if (proj.pairBonds && proj.pairBonds.length > 0) {
      sections.push(
        `NPC Pair Bonds:\n${proj.pairBonds.map((b) => `- ${b.actorA}↔${b.actorB}: ${b.stance} (tension ${b.tension})${b.note ? ` — ${b.note}` : ""}`).join("\n")}`,
      );
    }
    if (proj.factions && proj.factions.length > 0) {
      sections.push(
        `Factions:\n${proj.factions.map((f) => `- ${f.name}: standing=${f.standing}, heat=${f.heat}/6${f.note ? ` (${f.note})` : ""}`).join("\n")}`,
      );
    }
    if (proj.foresights && proj.foresights.length > 0) {
      sections.push(
        `Open Foresights:\n${proj.foresights.map((h) => `- ${h.summary}${h.triggerHint ? ` (hint: ${h.triggerHint})` : ""}`).join("\n")}`,
      );
    }
    if (proj.consequences && proj.consequences.length > 0) {
      sections.push(
        `Pending Consequences:\n${proj.consequences.map((c) => `- [T${c.plantedTurn}] ${c.choice} → ${c.consequence}`).join("\n")}`,
      );
    }
    if (proj.storylets && proj.storylets.length > 0) {
      sections.push(
        `Armed/Triggered Storylets:\n${proj.storylets.map((s) => `- [${s.status}] ${s.title}: ${s.triggerPrompt}`).join("\n")}`,
      );
    }
    if (proj.allStats && Object.keys(proj.allStats).length > 0) {
      const flatStats: string[] = [];
      for (const [actor, rec] of Object.entries(proj.allStats)) {
        for (const [k, v] of Object.entries(rec)) flatStats.push(`${actor}.${k}=${String(v)}`);
      }
      if (flatStats.length > 0) sections.push(`All Stats: ${flatStats.slice(0, 24).join(" | ")}`);
    }
    if (proj.workingContextPins && proj.workingContextPins.length > 0) {
      sections.push(
        `Working Context Pins: ${proj.workingContextPins.map((pin) => `${pin.title}(${pin.remainingTurns}t)`).join(", ")}`,
      );
    }
    const mutedCount = proj.workingContextMutes ? Object.keys(proj.workingContextMutes).length : 0;
    if (mutedCount > 0) {
      sections.push(`Working Context Muted IDs: ${Object.keys(proj.workingContextMutes!).slice(0, 10).join(", ")}`);
    }
  }

  return sections.join("\n\n");
}
