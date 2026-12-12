/**
 * Seven RP-exclusive tools registered with `defaultActive: false` (0 tokens in dormant coding sessions).
 * All tools include narrative `renderCall` / `renderResult` TUI micro-cards and operate strictly
 * through deterministic L1 event sourcing (`rp:tx`).
 */

import type {
  BiTemporalFact,
  CompiledCard,
  CompiledLoreEntry,
  PhysicalSnapshot,
  PiExtensionAPI,
  PiToolDefinition,
  RpTxEntry,
  SessionRpState,
} from "../types.js";
import { RP_ENTRY_TYPE, applyRpTx } from "../engine/state-replay.js";
import { rollDiceCheck } from "../engine/dice.js";
import { computeCalendarAnchor, detectLifespanProfile } from "../engine/temporal.js";
import { computeCheckedStatValue, resolveCanonicalStatKey, validateCfsmTransition, validateInventoryPatch } from "../engine/cfsm.js";
import { recallLoreWithGraphPpr, tokenizeHybrid } from "../memory/graph-ppr.js";
import { getActiveFacts, getHistoricalFacts } from "../memory/bitemporal.js";
import {
  type HistoryRecallCooldown,
  type HistoryRecallTurnScope,
  createTurnRecallScope,
  extractCommittedRounds,
  recallHistory,
  renderHistoryRecall,
} from "../memory/history-recall.js";
import { rankBySemanticSimilarity, reciprocalRankFusion } from "../memory/embedding.js";
import { buildEntityRegistry } from "../memory/entity-registry.js";
import { recallCardKnowledge } from "../parser/card-knowledge.js";
import { loadUiPrefs } from "../ui/file-picker.js";
import { evaluateGate, isFactVisibleToActor } from "../engine/gates.js";
import { canCompleteWithRegistry, completeWithRegistryDetailed, resolveSidecarModel } from "../engine/llm-helper.js";
import { estimateTokens } from "../context/token-budget.js";
import { createLinesComponent, styleBold, styleDim, styleFg, wrapDisplayLine } from "../ui/renderers.js";

export const RP_TOOL_NAMES = [
  "rp_roll_check",
  "rp_state_patch",
  "rp_fact_commit",
  "rp_recall",
  "rp_history_recall",
  "rp_era_advance",
  "rp_npc_deliberate",
] as const;

export interface RpToolRuntime {
  getState(): SessionRpState;
  getCard(): CompiledCard | null;
  getExtraCastCards(): CompiledCard[];
  getAllActiveLoreEntries?(): CompiledLoreEntry[];
  commitTx(tx: RpTxEntry): void;
  refreshHud(ctx?: any): void;
  getHistoryRecallScope?(): HistoryRecallTurnScope;
  getHistoryRecallCooldowns?(): HistoryRecallCooldown[];
  setHistoryRecallCooldowns?(next: HistoryRecallCooldown[]): void;
}

type ExtendedPiToolDefinition = PiToolDefinition;

function registerExtendedTool(pi: PiExtensionAPI, tool: ExtendedPiToolDefinition): void {
  pi.registerTool({
    prepareArguments: (args) => unwrapNestedArgs(args),
    ...tool,
  });
}

/**
 * Unwrap DeepSeek / OpenAI-compatible vLLM proxy quirk where tool arguments arrive
 * nested as `{ arguments: "{\"action\":\"read\"...}" }` or `{ arguments: { ... } }`.
 */
export function unwrapNestedArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  let current = raw as Record<string, unknown>;
  for (let depth = 0; depth < 2; depth++) {
    const keys = Object.keys(current);
    if (keys.length !== 1 || keys[0] !== "arguments") break;
    const inner = current.arguments;
    if (typeof inner === "string") {
      const trimmed = inner.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            current = parsed as Record<string, unknown>;
            continue;
          }
        } catch {
          break;
        }
      }
      break;
    }
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      current = inner as Record<string, unknown>;
      continue;
    }
    break;
  }
  return current;
}

/** Monotonic module-level sequence counter so multiple `rp_fact_commit` calls in the same turn never collide. */
let nextCommitSeq = 0;

function allocateUniqueId(prefix: string, turn: number, existing: Map<string, unknown>): string {
  let candidate = `${prefix}_t${turn}_${nextCommitSeq++}`;
  while (existing.has(candidate)) {
    candidate = `${prefix}_t${turn}_${nextCommitSeq++}`;
  }
  return candidate;
}

/** Create a lightweight staging clone of the mutable state slices touched by `rp_state_patch` for two-phase validation. */
function cloneStagingState(state: SessionRpState): SessionRpState {
  const stats: SessionRpState["stats"] = {};
  for (const [actor, rec] of Object.entries(state.stats)) {
    stats[actor] = { ...rec };
  }
  const statBounds: SessionRpState["statBounds"] = {};
  for (const [actor, rec] of Object.entries(state.statBounds)) {
    statBounds[actor] = {};
    for (const [k, b] of Object.entries(rec)) {
      statBounds[actor]![k] = { ...b };
    }
  }
  const inventory: SessionRpState["inventory"] = {};
  for (const [actor, rec] of Object.entries(state.inventory)) {
    inventory[actor] = { ...rec };
  }
  const cfsmDefs: SessionRpState["cfsmDefs"] = {};
  for (const [actor, rec] of Object.entries(state.cfsmDefs)) {
    cfsmDefs[actor] = { ...rec };
  }
  const cfsmStates: SessionRpState["cfsmStates"] = {};
  for (const [actor, rec] of Object.entries(state.cfsmStates)) {
    cfsmStates[actor] = {};
    for (const [axis, s] of Object.entries(rec)) {
      cfsmStates[actor]![axis] = { ...s };
    }
  }
  const clocks: SessionRpState["clocks"] = {};
  for (const [cid, c] of Object.entries(state.clocks)) {
    clocks[cid] = { ...c };
  }
  const physicalState: SessionRpState["physicalState"] = {};
  for (const [actor, snap] of Object.entries(state.physicalState)) {
    physicalState[actor] = { ...snap };
  }

  const inventoryNotes: SessionRpState["inventoryNotes"] = {};
  for (const [actor, rec] of Object.entries(state.inventoryNotes ?? {})) {
    inventoryNotes[actor] = { ...rec };
  }
  return {
    ...state,
    presentNpcs: [...state.presentNpcs],
    flags: { ...state.flags },
    conditions: { ...state.conditions },
    storylets: new Map(state.storylets),
    milestones: new Set(state.milestones),
    foresights: new Map(state.foresights),
    npcAgendas: { ...state.npcAgendas },
    pairBonds: { ...state.pairBonds },
    beliefs: [...state.beliefs],
    stats,
    statBounds,
    inventory,
    inventoryNotes,
    cfsmDefs,
    cfsmStates,
    clocks,
    physicalState,
    auditLog: [...state.auditLog],
  };
}

function getAllLoreEntries(rt: RpToolRuntime): CompiledLoreEntry[] {
  if (typeof rt.getAllActiveLoreEntries === "function") {
    return rt.getAllActiveLoreEntries();
  }
  const primary = rt.getCard();
  if (!primary) return [];
  const list: CompiledLoreEntry[] = [];
  const state = rt.getState();
  if (Array.isArray(state.currentPersona?.loreEntries)) {
    for (const pe of state.currentPersona.loreEntries) {
      list.push(pe.scope ? pe : { ...pe, scope: "persona" });
    }
  }
  list.push(...primary.loreBook.entries);
  for (const extra of rt.getExtraCastCards()) {
    list.push(...extra.loreBook.entries);
  }
  return list;
}

export function registerRpTools(pi: PiExtensionAPI, rt: RpToolRuntime): void {
  // 1. rp_roll_check
  registerExtendedTool(pi, {
    name: "rp_roll_check",
    label: "RP 掷骰检定",
    description:
      "Deterministic dice/skill check ('1d20', '1d20+3', '2d20kh1', '2d6', '1d100'). Call BEFORE narrating risky/uncertain/contested actions; optionally pass stat_key to auto-add character stat bonus.",
    promptSnippet: "Roll dice for risky/uncertain skill, stealth, persuasion, or combat checks.",
    promptGuidelines: ["Call rp_roll_check before narrating outcomes of risky, contested, or uncertain actions; never invent dice results in prose."],
    defaultActive: false,
    executionMode: "sequential",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    parameters: {
      type: "object",
      properties: {
        expression: { type: "string", description: "Dice formula, e.g. '1d20', '1d20+3', '2d20kh1', '1d100'" },
        dc: { type: "number", description: "Optional target DC" },
        reason: { type: "string", description: "Action attempted" },
        actor: { type: "string", description: "Actor name" },
        stat_key: { type: "string", description: "Optional stat name to auto-lookup bonus from ledger (e.g. '敏捷', '魅力')" },
      },
      required: ["expression"],
    },
    renderCall(rawArgs, theme) {
      const args = unwrapNestedArgs(rawArgs);
      const expr = String(args.expression ?? "1d20");
      const dc = typeof args.dc === "number" && Number.isFinite(args.dc) ? ` vs DC ${args.dc}` : "";
      const reason = args.reason ? ` · ${String(args.reason)}` : "";
      return createLinesComponent(() => [
        `${styleFg(theme, "accent", "🎲 检定")} ${styleBold(theme, expr)}${dc}${styleDim(theme, reason)}`,
      ]);
    },
    renderResult(result, _options, theme) {
      const d = (result.details ?? {}) as {
        expression?: string;
        total?: number;
        dc?: number;
        success?: boolean;
        critical?: "nat_max" | "nat_min" | null;
        rolls?: number[];
        keptRolls?: number[];
        reason?: string;
      };
      if (result.isError || typeof d.total !== "number") {
        const msg = result.content?.[0] && "text" in result.content[0] ? String(result.content[0].text) : "检定失败";
        return createLinesComponent(() => [styleFg(theme, "error", `🎲 ${msg}`)]);
      }
      const badge =
        d.critical === "nat_max"
          ? { label: "大成功 ★", color: "success" }
          : d.critical === "nat_min"
            ? { label: "大失败 ✖", color: "error" }
            : d.success === true
              ? { label: "成功 ✓", color: "success" }
              : d.success === false
                ? { label: "失败 ✗", color: "warning" }
                : null;
      const rollsStr = d.rolls ? `[${d.rolls.join(",")}]` : "";
      const summary =
        `${styleFg(theme, "accent", "🎲")} ${d.expression ?? ""} → ${styleBold(theme, String(d.total))} ${styleDim(theme, rollsStr)}` +
        (typeof d.dc === "number" && Number.isFinite(d.dc) ? ` / DC ${d.dc}` : "") +
        (badge ? ` · ${styleFg(theme, badge.color, badge.label)}` : "");
      return createLinesComponent(() => [summary]);
    },
    async execute(_id, rawParams, _sig, _onUpdate, ctx) {
      const params = unwrapNestedArgs(rawParams);
      let expr = String(params.expression ?? "1d20").trim();
      const dc = typeof params.dc === "number" && Number.isFinite(params.dc) ? params.dc : undefined;
      const reason = typeof params.reason === "string" ? params.reason : undefined;
      const actor = typeof params.actor === "string" ? params.actor : undefined;
      const statKey = typeof params.stat_key === "string" && params.stat_key.trim() ? params.stat_key.trim() : undefined;
      let statBonus: number | undefined;

      const curState = rt.getState();
      const bonusNotes: string[] = [];
      let totalAutoBonus = 0;

      if (statKey && curState.active) {
        const targetKey = statKey.toLowerCase();
        const actorPools = actor
          ? Object.entries(curState.stats).filter(([a]) => a.toLowerCase() === actor.toLowerCase())
          : Object.entries(curState.stats);
        for (const [poolActor, statsMap] of actorPools.length > 0 ? actorPools : Object.entries(curState.stats)) {
          for (const [k, v] of Object.entries(statsMap)) {
            if (k.toLowerCase() === targetKey && typeof v === "number" && Number.isFinite(v)) {
              const bounds = curState.statBounds[poolActor]?.[k];
              if ((bounds?.max !== undefined && bounds.max >= 50) || v > 20) {
                statBonus = Math.floor((v - 50) / 10);
                bonusNotes.push(`stat ${k}=${v} -> ${statBonus >= 0 ? "+" : ""}${statBonus}`);
              } else {
                statBonus = Math.trunc(v);
                bonusNotes.push(`stat ${k} ${statBonus >= 0 ? "+" : ""}${statBonus}`);
              }
              totalAutoBonus += statBonus;
              break;
            }
          }
          if (statBonus !== undefined) break;
        }
      }

      // Factor Persona v2 skills modifier when rolling for player
      const personaNameLow = (curState.currentPersona?.name ?? "").toLowerCase();
      const isPlayerRoll =
        !actor ||
        actor.toLowerCase() === "player" ||
        (Boolean(personaNameLow) && actor.toLowerCase() === personaNameLow);
      if (curState.active && isPlayerRoll && curState.currentPersona?.skills?.length) {
        const searchHay = `${statKey ?? ""} ${reason ?? ""}`.toLowerCase();
        if (searchHay.trim()) {
          const matchedSkill = curState.currentPersona.skills.find(
            (sk) =>
              typeof sk.modifier === "number" &&
              Number.isFinite(sk.modifier) &&
              sk.modifier !== 0 &&
              sk.name.trim().length > 0 &&
              searchHay.includes(sk.name.trim().toLowerCase()),
          );
          if (matchedSkill && matchedSkill.modifier) {
            const mod = Math.trunc(matchedSkill.modifier);
            totalAutoBonus += mod;
            bonusNotes.push(`skill ${matchedSkill.name} ${mod >= 0 ? "+" : ""}${mod}`);
          }
        }
      }

      // Factor active impairing conditions (-2 penalty)
      if (curState.active) {
        const IMPAIR_RE = /重伤|濒危|虚弱|中毒|束缚|眩晕|疲惫|瘫痪|wounded|injured|weakened|poisoned|restrained|stunned|exhausted/i;
        const targetActors = new Set<string>();
        if (actor) targetActors.add(actor.toLowerCase());
        if (isPlayerRoll) {
          targetActors.add("player");
          if (personaNameLow) targetActors.add(personaNameLow);
        }
        const impairing = Object.values(curState.conditions).find(
          (c) => targetActors.has(c.actorId.toLowerCase()) && IMPAIR_RE.test(c.label),
        );
        if (impairing) {
          totalAutoBonus -= 2;
          bonusNotes.push(`condition ${impairing.label} -2`);
        }
      }

      if (totalAutoBonus !== 0) {
        const trailMatch = /([+-])\s*(\d+)\s*$/.exec(expr);
        if (trailMatch) {
          const existingMod = (trailMatch[1] === "-" ? -1 : 1) * parseInt(trailMatch[2]!, 10);
          const combined = existingMod + totalAutoBonus;
          const baseExpr = expr.slice(0, trailMatch.index).trimEnd();
          expr = combined === 0 ? baseExpr : `${baseExpr}${combined > 0 ? "+" : ""}${combined}`;
        } else {
          expr = `${expr}${totalAutoBonus > 0 ? "+" : ""}${totalAutoBonus}`;
        }
      }

      try {
        const res = rollDiceCheck({ expression: expr, dc });
        const outcomeLabel =
          res.critical === "nat_max"
            ? "CRITICAL_SUCCESS"
            : res.critical === "nat_min"
              ? "CRITICAL_FAILURE"
              : res.success === true
                ? "SUCCESS"
                : res.success === false
                  ? "FAILURE"
                  : null;
        if (curState.active) {
          rt.commitTx({
            kind: "roll_record",
            roll: {
              turn: curState.turn,
              actor,
              expression: res.expression,
              statKey,
              statBonus,
              rolls: res.rolls,
              keptRolls: res.keptRolls,
              modifier: res.modifier,
              total: res.total,
              dc,
              success: res.success,
              critical: res.critical ?? null,
              reason,
              source: "tool",
            },
          });
          rt.refreshHud(ctx);
        }
        const outcomeText = outcomeLabel ? ` -> ${outcomeLabel}${dc !== undefined ? ` (DC ${dc})` : ""}` : "";
        const keptInfo =
          res.keptRolls.length !== res.rolls.length ? ` kept [${res.keptRolls.join(", ")}]` : "";
        const statInfo = bonusNotes.length > 0 ? ` [${bonusNotes.join("; ")}]` : "";
        const summary = `Roll ${res.expression}${statInfo}${actor ? ` [${actor}]` : ""}${reason ? ` (${reason})` : ""}: rolls [${res.rolls.join(", ")}]${keptInfo}${res.modifier ? ` ${res.modifier >= 0 ? "+" : ""}${res.modifier}` : ""} = ${res.total}${outcomeText}`;
        return {
          content: [{ type: "text", text: summary }],
          details: { ...res, actor, reason, statKey, statBonus },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `Invalid dice expression: ${(err as Error).message}` }],
        };
      }
    },
  });

  // 2. rp_state_patch
  registerExtendedTool(pi, {
    name: "rp_state_patch",
    label: "RP 状态账本更新",
    description:
      "Atomically update world state (location, NPCs, scene objective, time label, stats, inventory, flags, clocks, CFSM, physical/spatial notes).",
    promptSnippet: "Patch world stats, inventory, location, objective, time, flags, clocks, CFSM.",
    promptGuidelines: ["Use rp_state_patch to atomically persist location, NPC presence, stats, inventory, clocks, flags, or CFSM changes when explicit tool mode is active."],
    defaultActive: false,
    executionMode: "sequential",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    parameters: {
      type: "object",
      properties: {
        location: { type: "string", description: "Scene location" },
        present_npcs: { type: "array", items: { type: "string" }, description: "Present NPC names" },
        scene_objective: { type: "string", description: "Current scene objective (empty string to clear)" },
        world_time_label: { type: "string", description: "Updated in-world time label (e.g. '次日清晨', '夜半')" },
        day_delta: { type: "integer", description: "Optional non-negative day increment when advancing calendar days" },
        delete_clocks: { type: "array", items: { type: "string" }, description: "Clock IDs to remove after resolution" },
        stats: {
          type: "array",
          items: {
            type: "object",
            properties: {
              actor: { type: "string" },
              key: { type: "string" },
              op: { type: "string", enum: ["set", "add"] },
              value: { anyOf: [{ type: "number" }, { type: "string" }, { type: "boolean" }], description: "Number, string, or boolean" },
              min: { type: "number" },
              max: { type: "number" },
              reason: { type: "string" },
            },
            required: ["actor", "key", "op", "value"],
          },
        },
        inventory: {
          type: "array",
          items: {
            type: "object",
            properties: {
              actor: { type: "string" },
              item: { type: "string" },
              delta: { type: "number" },
              note: { type: "string" },
            },
            required: ["actor", "item", "delta"],
          },
        },
        flags: {
          type: "object",
          additionalProperties: { type: "boolean" },
          description: "Boolean flags map",
        },
        clocks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              clockId: { type: "string" },
              label: { type: "string" },
              delta: { type: "number" },
              max: { type: "number" },
              on_complete_flags: {
                type: "object",
                additionalProperties: { type: "boolean" },
                description: "Optional flags auto-set when this clock fills",
              },
              on_complete_storylet: {
                type: "string",
                description: "Optional storylet ID auto-triggered when this clock fills",
              },
            },
            required: ["clockId", "delta"],
          },
        },
        conditions: {
          type: "array",
          description: "Add or remove timed/persistent Buff/Debuff conditions (e.g. poisoned, bleeding, disguised)",
          items: {
            type: "object",
            properties: {
              actor: { type: "string" },
              label: { type: "string" },
              action: { type: "string", enum: ["add", "remove"] },
              effect: { type: "string" },
              duration_turns: { type: "number", description: "Omit or null for persistent until cured" },
            },
            required: ["actor", "label"],
          },
        },
        storylets: {
          type: "array",
          description: "Create or update condition-gated Storylets (deferred plot beats / quests / confrontations)",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              trigger_prompt: { type: "string", description: "What happens when this Storylet triggers" },
              required_flags: { type: "array", items: { type: "string" } },
              min_turn: { type: "number" },
              post_flags: { type: "object", additionalProperties: { type: "boolean" } },
              next_objective: { type: "string" },
            },
            required: ["title", "trigger_prompt"],
          },
        },
        completed_storylets: {
          type: "array",
          items: { type: "string" },
          description: "IDs of active Storylets that were resolved/completed this turn (auto-applies postEffects)",
        },
        define_cfsm: {
          type: "array",
          items: {
            type: "object",
            properties: {
              actor: { type: "string" },
              axis: { type: "string" },
              states: { type: "array", items: { type: "string" } },
              initial: { type: "string" },
              transitions: {
                type: "object",
                additionalProperties: { type: "array", items: { type: "string" } },
                description: "Allowed transitions map",
              },
            },
            required: ["actor", "axis", "states", "initial"],
          },
        },
        cfsm: {
          type: "array",
          items: {
            type: "object",
            properties: {
              actor: { type: "string" },
              axis: { type: "string" },
              to: { type: "string" },
              reason: { type: "string" },
            },
            required: ["actor", "axis", "to"],
          },
        },
        physical: {
          type: "array",
          items: {
            type: "object",
            properties: {
              actor: { type: "string" },
              attire: { type: "string" },
              condition: { type: "string" },
              holding: { type: "string" },
              position: { type: "string" },
            },
            required: ["actor"],
          },
        },
        spatial_notes: { type: "string", description: "Layout/visibility/occlusion notes" },
      },
    },
    renderCall(rawArgs, theme) {
      const args = unwrapNestedArgs(rawArgs);
      const tags: string[] = [];
      if (typeof args.location === "string") tags.push(`地点→${args.location}`);
      if (Array.isArray(args.stats) && args.stats.length > 0) tags.push(`数值×${args.stats.length}`);
      if (Array.isArray(args.inventory) && args.inventory.length > 0) tags.push(`物品×${args.inventory.length}`);
      if (Array.isArray(args.clocks) && args.clocks.length > 0) tags.push(`时钟×${args.clocks.length}`);
      if (Array.isArray(args.cfsm) && args.cfsm.length > 0) tags.push(`心态×${args.cfsm.length}`);
      return createLinesComponent(() => [
        `${styleFg(theme, "accent", "✦ 状态账本")} ${styleDim(theme, tags.join(" · ") || "更新状态")}`,
      ]);
    },
    renderResult(result, options, theme) {
      const d = (result.details ?? {}) as { applied?: string[]; rejected?: string[] };
      const applied = d.applied ?? [];
      const rejected = d.rejected ?? [];
      return createLinesComponent((width) => {
        const summary = applied.length > 0 ? applied.join(" | ") : "无状态变更";
        const lines = wrapDisplayLine(`✦ 状态已更新: ${summary}`, Math.max(24, width - 2)).map((l, idx) =>
          idx === 0 ? styleFg(theme, "success", l) : styleDim(theme, `  ${l}`),
        );
        if (rejected.length > 0 && options?.expanded) {
          lines.push(styleFg(theme, "warning", `  ⚠ 拒绝: ${rejected.join("; ")}`));
        }
        return lines;
      });
    },
    async execute(_id, rawParams, _sig, _onUpdate, ctx) {
      const params = unwrapNestedArgs(rawParams);
      const state = rt.getState();
      if (!state.active) {
        return { isError: true, content: [{ type: "text", text: "RP mode is not active." }], details: undefined };
      }

      // Phase 1: Validate all operations against a staging copy before committing any `rp:tx`
      const staging = cloneStagingState(state);
      const pendingTxs: RpTxEntry[] = [];
      const applied: string[] = [];
      const rejected: string[] = [];

      const stageTx = (tx: RpTxEntry, summary: string) => {
        applyRpTx(staging, tx);
        pendingTxs.push(tx);
        applied.push(summary);
      };

      if ((typeof params.location === "string" && params.location.trim()) || Array.isArray(params.present_npcs)) {
        const loc = typeof params.location === "string" && params.location.trim() ? params.location.trim() : staging.location;
        const npcs = Array.isArray(params.present_npcs) ? params.present_npcs.map(String) : staging.presentNpcs;
        stageTx(
          { kind: "location_set", location: loc, presentNpcs: npcs },
          `location=${loc}${npcs.length ? ` [${npcs.join(", ")}]` : ""}`,
        );
      }

      if (typeof params.scene_objective === "string") {
        stageTx({ kind: "scene_objective_set", objective: params.scene_objective.trim() }, `objective=${params.scene_objective.trim() || "(cleared)"}`);
      }

      if (typeof params.world_time_label === "string" || (typeof params.day_delta === "number" && params.day_delta > 0)) {
        const dayDelta = typeof params.day_delta === "number" && Number.isFinite(params.day_delta) ? Math.max(0, Math.round(params.day_delta)) : 0;
        stageTx(
          {
            kind: "clock_tick",
            beatDelta: 0,
            dayDelta,
            worldTimeLabel: typeof params.world_time_label === "string" && params.world_time_label.trim() ? params.world_time_label.trim() : undefined,
          },
          `time=${typeof params.world_time_label === "string" ? params.world_time_label.trim() : `+${dayDelta}d`}`,
        );
      }

      if (Array.isArray(params.delete_clocks)) {
        for (const cid of params.delete_clocks) {
          const cleanId = String(cid ?? "").trim();
          if (cleanId) {
            stageTx({ kind: "clock_delete", clockId: cleanId }, `clock.del(${cleanId})`);
          }
        }
      }

      if (Array.isArray(params.stats)) {
        for (const s of params.stats as Array<Record<string, unknown>>) {
          const actorId = String(s.actor ?? "player");
          const rawKey = String(s.key ?? "");
          const key = resolveCanonicalStatKey(staging, actorId, rawKey);
          const op = s.op === "add" ? "add" : "set";
          const val = s.value as number | string | boolean;
          const min = typeof s.min === "number" ? s.min : undefined;
          const max = typeof s.max === "number" ? s.max : undefined;
          if (!key) continue;
          const checked = computeCheckedStatValue(staging, actorId, key, op, val, min, max);
          if (!checked.ok) {
            rejected.push(`${actorId}.${key}: ${checked.error ?? "invalid"}`);
            continue;
          }
          stageTx(
            {
              kind: "stat_patch",
              actorId,
              key,
              op,
              value: val,
              min,
              max,
              reason: typeof s.reason === "string" ? s.reason : undefined,
            },
            `${actorId}.${key}=${String(checked.clampedValue)}`,
          );
        }
      }

      if (Array.isArray(params.inventory)) {
        for (const item of params.inventory as Array<Record<string, unknown>>) {
          const actorId = String(item.actor ?? item.actorId ?? "player");
          const name = String(item.item ?? "");
          const delta = Number(item.delta ?? 0);
          if (!name || !Number.isFinite(delta) || delta === 0) continue;
          const invCheck = validateInventoryPatch(staging, actorId, name, delta);
          if (!invCheck.ok) {
            rejected.push(`${actorId}.inv[${name}]: ${invCheck.error ?? "insufficient"}`);
            continue;
          }
          stageTx(
            {
              kind: "inventory_patch",
              actorId,
              item: name,
              delta,
              note: typeof item.note === "string" ? item.note : undefined,
            },
            `${actorId}.inv[${name}] ${delta > 0 ? `+${delta}` : delta}`,
          );
        }
      }

      if (params.flags && typeof params.flags === "object" && !Array.isArray(params.flags)) {
        for (const [k, v] of Object.entries(params.flags as Record<string, unknown>)) {
          const cleanK = k.trim();
          if (!cleanK || cleanK === "__proto__" || cleanK === "constructor" || cleanK === "prototype") continue;
          stageTx({ kind: "flag_set", flag: cleanK, value: Boolean(v) }, `flag.${cleanK}=${Boolean(v)}`);
        }
      }

      if (Array.isArray(params.clocks)) {
        for (const c of params.clocks as Array<Record<string, unknown>>) {
          const clockId = String(c.clockId ?? "");
          const delta = Number(c.delta ?? 0);
          const rawMax = typeof c.max === "number" && Number.isFinite(c.max) && c.max > 0 ? Math.trunc(c.max) : undefined;
          const max = rawMax ?? staging.clocks[clockId]?.max ?? 4;
          const label = typeof c.label === "string" ? c.label : staging.clocks[clockId]?.label ?? clockId;
          if (!clockId || !Number.isFinite(delta)) continue;
          const setFlags =
            c.on_complete_flags && typeof c.on_complete_flags === "object" && !Array.isArray(c.on_complete_flags)
              ? Object.fromEntries(
                  Object.entries(c.on_complete_flags as Record<string, unknown>).map(([k, v]) => [k, Boolean(v)]),
                )
              : undefined;
          const triggerStoryletId =
            typeof c.on_complete_storylet === "string" && c.on_complete_storylet.trim()
              ? c.on_complete_storylet.trim()
              : undefined;
          const onComplete = setFlags || triggerStoryletId ? { setFlags, triggerStoryletId } : undefined;
          const tx: RpTxEntry = { kind: "progress_clock", clockId, label, delta, max, ...(onComplete ? { onComplete } : {}) };
          applyRpTx(staging, tx);
          pendingTxs.push(tx);
          const now = staging.clocks[clockId];
          applied.push(`clock[${label}]=${now?.value ?? 0}/${now?.max ?? max}`);
        }
      }

      if (Array.isArray(params.conditions)) {
        for (const cond of params.conditions as Array<Record<string, unknown>>) {
          const actorId = String(cond.actor ?? "").trim();
          const label = String(cond.label ?? "").trim();
          if (!actorId || !label) continue;
          const condId = `${actorId.toLowerCase()}::${label.toLowerCase()}`;
          if (cond.action === "remove") {
            let targetId: string | undefined = staging.conditions[condId] ? condId : undefined;
            if (!targetId) {
              targetId = Object.values(staging.conditions).find(
                (c) =>
                  c.actorId.toLowerCase() === actorId.toLowerCase() &&
                  c.label.toLowerCase() === label.toLowerCase(),
              )?.id;
            }
            // Strictly scope condition removal to the requested actor (never delete another actor's condition by label alone)
            if (targetId) {
              stageTx({ kind: "condition_remove", id: targetId, reason: "tool" }, `condition-${actorId}.${label}`);
            }
          } else {
            const rem =
              typeof cond.duration_turns === "number" && Number.isFinite(cond.duration_turns) && cond.duration_turns > 0
                ? Math.trunc(cond.duration_turns)
                : null;
            stageTx(
              {
                kind: "condition_upsert",
                condition: {
                  id: condId,
                  actorId,
                  label,
                  effect: typeof cond.effect === "string" && cond.effect.trim() ? cond.effect.trim() : undefined,
                  remainingTurns: rem,
                  appliedTurn: staging.turn,
                },
              },
              `condition+${actorId}.${label}${rem !== null ? `(${rem}t)` : ""}`,
            );
          }
        }
      }

      if (Array.isArray(params.storylets)) {
        for (const ns of params.storylets as Array<Record<string, unknown>>) {
          const title = String(ns.title ?? "").trim();
          const triggerPrompt = String(ns.trigger_prompt ?? "").trim();
          if (!title || !triggerPrompt) continue;
          const sid =
            typeof ns.id === "string" && ns.id.trim()
              ? ns.id.trim()
              : allocateUniqueId("st", staging.turn, staging.storylets);
          const gate: Record<string, unknown> = {};
          if (Array.isArray(ns.required_flags)) {
            const rf = ns.required_flags.map((x) => String(x).trim()).filter(Boolean);
            if (rf.length > 0) gate.requiredFlags = rf;
          }
          if (typeof ns.min_turn === "number" && Number.isFinite(ns.min_turn) && ns.min_turn > 0) {
            gate.minTurn = Math.trunc(ns.min_turn);
          }
          const postFlags =
            ns.post_flags && typeof ns.post_flags === "object" && !Array.isArray(ns.post_flags)
              ? Object.fromEntries(
                  Object.entries(ns.post_flags as Record<string, unknown>).map(([k, v]) => [k, Boolean(v)]),
                )
              : undefined;
          const nextObjective =
            typeof ns.next_objective === "string" && ns.next_objective.trim() ? ns.next_objective.trim() : undefined;
          stageTx(
            {
              kind: "storylet_upsert",
              storylet: {
                id: sid,
                title,
                triggerPrompt,
                gate: Object.keys(gate).length > 0 ? (gate as any) : undefined,
                postEffects: postFlags || nextObjective ? { setFlags: postFlags, nextObjective } : undefined,
                oneTime: true,
                status: Object.keys(gate).length > 0 ? "armed" : "triggered",
                createdTurn: staging.turn,
              },
            },
            `storylet+${title}`,
          );
        }
      }

      if (Array.isArray(params.completed_storylets)) {
        for (const rawId of params.completed_storylets) {
          const sid = String(rawId ?? "").trim();
          if (!sid) continue;
          const existing = staging.storylets.get(sid);
          if (existing && existing.status !== "completed") {
            stageTx(
              { kind: "storylet_upsert", storylet: { ...existing, status: "completed" } },
              `storylet.done(${existing.title})`,
            );
          }
        }
      }

      if (Array.isArray(params.define_cfsm)) {
        for (const d of params.define_cfsm as Array<Record<string, unknown>>) {
          const actorId = String(d.actor ?? "");
          const axis = String(d.axis ?? "");
          const states = Array.isArray(d.states) ? d.states.map(String) : [];
          const initial = String(d.initial ?? states[0] ?? "");
          if (!actorId || !axis || states.length === 0 || !initial) continue;
          stageTx(
            {
              kind: "cfsm_define",
              actorId,
              def: {
                axis,
                states,
                initial,
                transitions:
                  d.transitions && typeof d.transitions === "object"
                    ? (d.transitions as Record<string, string[]>)
                    : undefined,
              },
            },
            `cfsm.define(${actorId}.${axis}=${initial})`,
          );
        }
      }

      if (Array.isArray(params.cfsm)) {
        for (const t of params.cfsm as Array<Record<string, unknown>>) {
          const actorId = String(t.actor ?? "");
          const axis = String(t.axis ?? "");
          const to = String(t.to ?? "");
          const reason = String(t.reason ?? "");
          const check = validateCfsmTransition(staging, actorId, axis, to);
          if (!check.ok) {
            rejected.push(`cfsm ${actorId}.${axis}->${to}: ${check.error ?? "invalid"}`);
            continue;
          }
          const from = staging.cfsmStates[actorId]?.[axis]?.state ?? "initial";
          stageTx(
            { kind: "cfsm_transition", actorId, axis, from, to, reason, turn: staging.turn },
            `cfsm ${actorId}.${axis}: ${from}->${to}`,
          );
        }
      }

      const spatialNote = typeof params.spatial_notes === "string" ? params.spatial_notes.trim() : undefined;
      let appliedPhysicalCount = 0;
      if (Array.isArray(params.physical)) {
        for (const ph of params.physical as Array<Record<string, unknown>>) {
          const actorId = String(ph.actor ?? "").trim();
          if (!actorId) continue;
          const snapshot: PhysicalSnapshot = { actorId, updatedTurn: staging.turn };
          if (typeof ph.attire === "string" && ph.attire.trim()) snapshot.attire = ph.attire.trim();
          if (typeof ph.condition === "string" && ph.condition.trim()) snapshot.condition = ph.condition.trim();
          if (typeof ph.holding === "string" && ph.holding.trim()) snapshot.holding = ph.holding.trim();
          if (typeof ph.position === "string" && ph.position.trim()) snapshot.position = ph.position.trim();
          stageTx(
            {
              kind: "physical_patch",
              snapshot,
              spatialNotes: spatialNote,
              reason: "tool",
            },
            `physical[${actorId}]`,
          );
          appliedPhysicalCount++;
        }
      }
      if (appliedPhysicalCount === 0 && spatialNote !== undefined) {
        stageTx(
          {
            kind: "physical_patch",
            snapshot: { actorId: "", updatedTurn: staging.turn },
            spatialNotes: spatialNote,
            reason: "tool",
          },
          "spatial_notes",
        );
      }

      // Phase 2: Atomic commit — abort all transactions if any validation failed
      if (rejected.length > 0) {
        return {
          isError: true,
          content: [{ type: "text", text: `Rejected (no changes committed): ${rejected.join("; ")}` }],
          details: { applied: [], rejected },
        };
      }

      for (const tx of pendingTxs) {
        rt.commitTx(tx);
      }

      rt.refreshHud(ctx);
      return {
        content: [{ type: "text", text: applied.length ? `Applied: ${applied.join("; ")}` : "No state changes applied." }],
        details: { applied, rejected: [] },
      };
    },
  });

  // 3. rp_fact_commit
  registerExtendedTool(pi, {
    name: "rp_fact_commit",
    label: "RP 事实与伏笔归档",
    description:
      "Commit/invalidate bi-temporal facts (with witnesses), DREAM beliefs, foresights, agendas, or pair bonds.",
    promptSnippet: "Commit/invalidate facts, beliefs, foresights, or agendas.",
    promptGuidelines: ["Use rp_fact_commit to record witnessed bi-temporal facts, invalidate outdated facts, or update character beliefs and foresights."],
    defaultActive: false,
    executionMode: "sequential",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    parameters: {
      type: "object",
      properties: {
        add_facts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              statement: { type: "string" },
              entities: { type: "array", items: { type: "string" } },
              witnesses: {
                type: "array",
                items: { type: "string" },
                description: "Witness names or [\"public\"]",
              },
              causeEvent: { type: "string" },
            },
            required: ["statement"],
          },
        },
        invalidate_facts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              factId: { type: "string" },
              supersededBy: { type: "string" },
              reason: { type: "string" },
            },
            required: ["factId"],
          },
        },
        beliefs: {
          type: "array",
          items: {
            type: "object",
            properties: {
              actor: { type: "string" },
              target: { type: "string" },
              activatingEvent: { type: "string" },
              belief: { type: "string" },
              subjectiveInsight: { type: "string", description: "Character inner subtext" },
              emotionalTone: { type: "string", description: "Emotional tone" },
            },
            required: ["actor", "target", "activatingEvent", "belief"],
          },
        },
        foresights: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              summary: { type: "string" },
              entities: { type: "array", items: { type: "string" } },
              triggerHint: { type: "string" },
              dueClockId: { type: "string" },
              status: { type: "string", enum: ["open", "paid_off", "expired"] },
            },
            required: ["summary"],
          },
        },
        agendas: {
          type: "array",
          items: {
            type: "object",
            properties: {
              actor: { type: "string" },
              goal: { type: "string" },
              currentActivity: { type: "string" },
              etaTurns: { type: "number" },
            },
            required: ["actor", "currentActivity"],
          },
        },
        pair_bonds: {
          type: "array",
          items: {
            type: "object",
            properties: {
              actorA: { type: "string" },
              actorB: { type: "string" },
              stance: { type: "string" },
              tension: { type: "number" },
              note: { type: "string" },
            },
            required: ["actorA", "actorB", "stance"],
          },
        },
        delete_agendas: {
          type: "array",
          items: { type: "string" },
          description: "Actor names whose resolved/obsolete off-screen agendas should be removed",
        },
        delete_bonds: {
          type: "array",
          items: { type: "string" },
          description: "Pair bond IDs to remove when obsolete",
        },
      },
    },
    renderCall(rawArgs, theme) {
      const args = unwrapNestedArgs(rawArgs);
      const counts: string[] = [];
      if (Array.isArray(args.add_facts) && args.add_facts.length) counts.push(`+事实×${args.add_facts.length}`);
      if (Array.isArray(args.invalidate_facts) && args.invalidate_facts.length) counts.push(`失效×${args.invalidate_facts.length}`);
      if (Array.isArray(args.beliefs) && args.beliefs.length) counts.push(`信念×${args.beliefs.length}`);
      if (Array.isArray(args.foresights) && args.foresights.length) counts.push(`伏笔×${args.foresights.length}`);
      if (Array.isArray(args.agendas) && args.agendas.length) counts.push(`日程×${args.agendas.length}`);
      if (Array.isArray(args.pair_bonds) && args.pair_bonds.length) counts.push(`关系×${args.pair_bonds.length}`);
      return createLinesComponent(() => [
        `${styleFg(theme, "accent", "🧠 记忆归档")} ${styleDim(theme, counts.join(" · ") || "记录事件")}`,
      ]);
    },
    renderResult(result, _options, theme) {
      const d = (result.details ?? {}) as { log?: string[]; previews?: string[] };
      const previews = d.previews ?? [];
      if (previews.length === 0) {
        return createLinesComponent(() => [styleFg(theme, "muted", `🧠 已写入 ${d.log?.length ?? 0} 条记忆记录`)]);
      }
      return createLinesComponent((width) =>
        previews.slice(0, 4).flatMap((line, i) =>
          wrapDisplayLine(i === 0 ? `🧠 ${line}` : `  · ${line}`, Math.max(24, width - 2)).map((l) =>
            styleFg(theme, "muted", l),
          ),
        ),
      );
    },
    async execute(_id, rawParams, _sig, _onUpdate, ctx) {
      const params = unwrapNestedArgs(rawParams);
      const state = rt.getState();
      if (!state.active) {
        return { isError: true, content: [{ type: "text", text: "RP mode is not active." }], details: undefined };
      }

      const log: string[] = [];
      const previews: string[] = [];

      if (Array.isArray(params.add_facts)) {
        for (const f of params.add_facts as Array<Record<string, unknown>>) {
          const statement = String(f.statement ?? "").trim();
          if (!statement) continue;

          let witnessIds: string[] | "public" = "public";
          if (f.witnesses === "public") {
            witnessIds = "public";
          } else if (typeof f.witnesses === "string") {
            const w = f.witnesses.trim();
            witnessIds = !w || w.toLowerCase() === "public" ? "public" : [w];
          } else if (Array.isArray(f.witnesses)) {
            const cleaned = f.witnesses.map((x) => String(x).trim()).filter(Boolean);
            witnessIds = cleaned.length === 1 && cleaned[0]!.toLowerCase() === "public" ? "public" : cleaned;
          }

          const fact: BiTemporalFact = {
            id:
              typeof f.id === "string" && f.id.trim()
                ? f.id.trim()
                : allocateUniqueId("fact", state.turn, state.facts),
            statement,
            entities: Array.isArray(f.entities) ? f.entities.map(String) : [],
            validFromTurn: state.turn,
            validUntilTurn: null,
            ingestedAtTurn: state.turn,
            eventTimeLabel: state.worldTimeLabel || undefined,
            witnessIds,
            causeEvent: typeof f.causeEvent === "string" ? f.causeEvent : undefined,
          };
          rt.commitTx({ kind: "fact_add", fact });
          log.push(`+fact(${fact.id})`);
          previews.push(`事实：${statement.slice(0, 48)}`);
        }
      }

      if (Array.isArray(params.invalidate_facts)) {
        for (const inv of params.invalidate_facts as Array<Record<string, unknown>>) {
          const factId = String(inv.factId ?? "").trim();
          if (!factId) continue;
          rt.commitTx({
            kind: "fact_invalidate",
            factId,
            validUntilTurn: state.turn,
            supersededBy: typeof inv.supersededBy === "string" ? inv.supersededBy : undefined,
            reason: typeof inv.reason === "string" ? inv.reason : "superseded",
          });
          log.push(`-fact(${factId})`);
        }
      }

      if (Array.isArray(params.beliefs)) {
        for (const b of params.beliefs as Array<Record<string, unknown>>) {
          const actorStr = String(b.actor ?? "").trim();
          const targetStr = String(b.target ?? "").trim();
          const beliefStr = String(b.belief ?? "").trim();
          if (!actorStr || !targetStr || !beliefStr) continue;
          rt.commitTx({
            kind: "belief_update",
            actorId: actorStr,
            target: targetStr,
            activatingEvent: String(b.activatingEvent ?? "").trim(),
            belief: beliefStr,
            subjectiveInsight: typeof b.subjectiveInsight === "string" ? b.subjectiveInsight.trim() || undefined : undefined,
            emotionalTone: typeof b.emotionalTone === "string" ? b.emotionalTone.trim() || undefined : undefined,
            turn: state.turn,
          });
          log.push(`belief(${String(b.actor)}->${String(b.target)})`);
          previews.push(`信念 ${String(b.actor)}→${String(b.target)}：${String(b.belief ?? "").slice(0, 40)}`);
        }
      }

      if (Array.isArray(params.foresights)) {
        for (const h of params.foresights as Array<Record<string, unknown>>) {
          const summary = String(h.summary ?? "").trim();
          if (!summary) continue;
          const id =
            typeof h.id === "string" && h.id.trim()
              ? h.id.trim()
              : allocateUniqueId("hook", state.turn, state.foresights);
          const status = h.status === "paid_off" || h.status === "expired" ? h.status : "open";
          rt.commitTx({
            kind: "foresight_upsert",
            hook: {
              id,
              summary,
              entities: Array.isArray(h.entities) ? h.entities.map(String) : [],
              plantedTurn: state.turn,
              triggerHint: typeof h.triggerHint === "string" ? h.triggerHint : "",
              dueClockId: typeof h.dueClockId === "string" ? h.dueClockId : undefined,
              status,
            },
          });
          log.push(`foresight(${id}:${status})`);
          previews.push(`伏笔：${summary.slice(0, 44)}`);
        }
      }

      if (Array.isArray(params.agendas)) {
        for (const ag of params.agendas as Array<Record<string, unknown>>) {
          const actorId = String(ag.actor ?? "").trim();
          const currentActivity = String(ag.currentActivity ?? "").trim();
          const goal = String(ag.goal ?? currentActivity).trim();
          if (!actorId || !currentActivity) continue;
          const etaTurns = typeof ag.etaTurns === "number" && Number.isFinite(ag.etaTurns) ? Math.max(0, Math.round(ag.etaTurns)) : null;
          rt.commitTx({ kind: "agenda_upsert", agenda: { actorId, goal, currentActivity, etaTurns, updatedTurn: state.turn } });
          log.push(`agenda(${actorId})`);
          previews.push(`日程 ${actorId}：${currentActivity.slice(0, 40)}`);
        }
      }

      if (Array.isArray(params.pair_bonds)) {
        for (const pb of params.pair_bonds as Array<Record<string, unknown>>) {
          const actorA = String(pb.actorA ?? "").trim();
          const actorB = String(pb.actorB ?? "").trim();
          const stance = String(pb.stance ?? "").trim();
          if (!actorA || !actorB || actorA === actorB || !stance) continue;
          const [a, b] = [actorA, actorB].sort();
          const tension = typeof pb.tension === "number" && Number.isFinite(pb.tension) ? pb.tension : 0;
          const note = String(pb.note ?? "").trim();
          rt.commitTx({ kind: "pair_bond_upsert", bond: { id: `${a}::${b}`, actorA: a!, actorB: b!, stance, tension, note, updatedTurn: state.turn } });
          log.push(`bond(${a}<->${b})`);
          previews.push(`关系 ${a}↔${b}：${stance}`);
        }
      }

      if (Array.isArray(params.delete_agendas)) {
        for (const a of params.delete_agendas) {
          const actorId = String(a ?? "").trim();
          if (actorId) {
            rt.commitTx({ kind: "agenda_delete", actorId });
            log.push(`agenda.del(${actorId})`);
          }
        }
      }

      if (Array.isArray(params.delete_bonds)) {
        for (const bid of params.delete_bonds) {
          const id = String(bid ?? "").trim();
          if (id) {
            rt.commitTx({ kind: "pair_bond_delete", id });
            log.push(`bond.del(${id})`);
          }
        }
      }

      if (log.length > 0 && ctx) {
        rt.refreshHud(ctx);
      }

      return {
        content: [{ type: "text", text: log.length ? `Committed: ${log.join(", ")}` : "Nothing committed." }],
        details: { log, previews },
      };
    },
  });

  // 4. rp_recall (Unified worldbook list/read/search + memory books/facts/foresights)
  registerExtendedTool(pi, {
    name: "rp_recall",
    label: "RP 深度世界书检索",
    description:
      "Search/list/read worldbook & card chapters, or inspect full off-screen world state (action='search'|'list'|'read'|'state').",
    promptSnippet: "Search, list, or read worldbook, memory books & facts.",
    promptGuidelines: ["Use rp_recall when you need verbatim details from worldbook entries, character chapters, memory books, or off-screen world state."],
    defaultActive: false,
    executionMode: "parallel",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["search", "list", "read", "state"], description: "'search' (default), 'list', 'read', or 'state' (inspect full off-screen factions/agendas/bonds/commitments/clocks/clues)" },
        query: { type: "string", description: "Keywords or entry title (for search/read)" },
        offset: { type: "number", description: "List/read offset (default 0)" },
        limit: { type: "number", description: "Max list titles (default 30, max 100)" },
        token_budget: { type: "number", description: "Max search tokens (default 900)" },
      },
    },
    renderCall(rawArgs, theme) {
      const args = unwrapNestedArgs(rawArgs);
      const act = String(args.action ?? "search");
      const label = act === "list" ? "浏览目录" : act === "read" ? `读取「${String(args.query ?? "")}」` : `“${String(args.query ?? "")}”`;
      return createLinesComponent(() => [
        `${styleFg(theme, "accent", "📜 档案检索")} ${styleDim(theme, label)}`,
      ]);
    },
    renderResult(result, _options, theme) {
      const d = (result.details ?? {}) as { loreCount?: number; factCount?: number; mode?: string; total?: number };
      if (d.mode === "list") {
        return createLinesComponent(() => [styleFg(theme, "muted", `📜 世界书目录（共 ${d.total ?? 0} 条）`)]);
      }
      return createLinesComponent(() => [
        styleFg(theme, "muted", `📜 检索命中 ${d.loreCount ?? 0} 条设定 · ${d.factCount ?? 0} 条事实`),
      ]);
    },
    async execute(_id, rawParams) {
      const params = unwrapNestedArgs(rawParams);
      const state = rt.getState();
      const card = rt.getCard();
      if (!state.active || !card) {
        return { isError: true, content: [{ type: "text", text: "RP mode is not active." }], details: undefined };
      }
      const action = params.action === "list" || params.action === "read" || params.action === "state" ? params.action : "search";
      const query = String(params.query ?? "").trim();
      const registry = buildEntityRegistry({ card, extraCastCards: rt.getExtraCastCards(), state });
      const allLore = getAllLoreEntries(rt);
      // Enforce spoiler gates across list, read, search, and semantic embedding search (alias-aware)
      const visibleLore = allLore.filter(
        (e) => (state.loreOverrides[e.id] ?? e.enabled) && e.content.trim().length > 0 && evaluateGate(e.gate, state, registry),
      );

      // Mode S: Full off-screen & ledger state inspection (`state`) — O(1) access to all 22+ subsystems
      if (action === "state") {
        const qLow = query.toLowerCase();
        const matchQ = (txt: string) => !qLow || txt.toLowerCase().includes(qLow);
        const sections: string[] = [];

        const facs = Object.values(state.factions).filter((f) => matchQ(`${f.name} ${f.stance} ${f.note ?? ""}`));
        if (facs.length > 0) {
          sections.push("## Factions\n" + facs.map((f) => `- ${f.name}: standing=${f.standing}, heat=${f.heat}/6, stance=${f.stance}${f.note ? ` (${f.note})` : ""}`).join("\n"));
        }
        const presentSet = new Set(state.presentNpcs.map((n) => n.toLowerCase()));
        const personaLow = (state.currentPersona?.name ?? "").toLowerCase();
        const isPresentOrPc = (n: string) => {
          const low = n.toLowerCase();
          return low === "player" || (Boolean(personaLow) && low === personaLow) || presentSet.has(low);
        };
        const bonds = Object.values(state.pairBonds).filter(
          (b) => (isPresentOrPc(b.actorA) || isPresentOrPc(b.actorB)) && matchQ(`${b.actorA} ${b.actorB} ${b.stance} ${b.note}`),
        );
        if (bonds.length > 0) {
          sections.push("## Visible NPC Pair Bonds\n" + bonds.map((b) => `- ${b.actorA} <-> ${b.actorB}: ${b.stance} (tension ${b.tension}) ${b.note}`).join("\n"));
        }
        const commits = Array.from(state.commitments.values()).filter(
          (c) => c.status === "active" && (isPresentOrPc(c.actor) || isPresentOrPc(c.target)) && matchQ(`${c.actor} ${c.target} ${c.promise}`),
        );
        if (commits.length > 0) {
          sections.push("## Active Commitments\n" + commits.map((c) => `- [${c.id}] ${c.actor} -> ${c.target}: ${c.promise}`).join("\n"));
        }
        // Off-screen NPC agendas and pending consequence echoes are DirectorView-only and excluded from IC recall.
        const clues = Array.from(state.facts.values()).filter(
          (f) =>
            f.validUntilTurn === null &&
            (isFactVisibleToActor(f, "player", registry) ||
              (Boolean(state.currentPersona?.name) && isFactVisibleToActor(f, state.currentPersona.name, registry))) &&
            (f.statement.startsWith("[线索]") || f.entities.includes("线索")) &&
            matchQ(f.statement),
        );
        if (clues.length > 0) {
          sections.push("## Mystery Clues\n" + clues.map((c) => `- [${c.id} | T${c.validFromTurn}] ${c.statement}`).join("\n"));
        }
        const routes = Object.values(state.locationGraph).filter((r) => matchQ(`${r.from} ${r.to} ${r.travelNote ?? ""}`));
        if (routes.length > 0) {
          sections.push("## Known Routes\n" + routes.slice(0, 20).map((r) => `- ${r.from} <-> ${r.to}${r.travelNote ? ` (${r.travelNote})` : ""}`).join("\n"));
        }
        const conds = Object.values(state.conditions).filter((c) => matchQ(`${c.actorId} ${c.label}`));
        if (conds.length > 0) {
          sections.push("## Active Conditions\n" + conds.map((c) => `- ${c.actorId}: ${c.label}${c.remainingTurns != null ? ` (${c.remainingTurns}t)` : ""}`).join("\n"));
        }
        return {
          content: [{ type: "text", text: sections.length > 0 ? sections.join("\n\n") : `No world state entries matched "${query}".` }],
          details: { mode: "state", loreCount: 0, factCount: clues.length },
        };
      }

      // Mode A: Paginated title directory (`list`) ported from dsh-tavern worldbook-files.js
      if (action === "list") {
        const offset = Math.max(0, Math.floor(Number(params.offset) || 0));
        const limit = Math.min(100, Math.max(1, Math.floor(Number(params.limit) || 30)));
        const listChapters =
          card.knowledgeIndex && (card.knowledgeIndex.dualTrackActive || card.knowledgeIndex.chapters.length >= 2)
            ? card.knowledgeIndex.chapters
            : [];
        const combinedItems: Array<{ label: string }> = [
          ...visibleLore.map((e) => ({
            label: `[${e.constant ? "常驻" : "动态"}] ${e.title}${e.keys.length ? ` (${e.keys.slice(0, 4).join("/")})` : ""}`,
          })),
          ...listChapters.map((ch) => ({
            label: `[卡体章节] ${ch.path} (~${ch.tokens}t)`,
          })),
        ];
        const sliceCombined = combinedItems.slice(offset, offset + limit);
        const lines = sliceCombined.map((item, i) => `${offset + i + 1}. ${item.label}`);
        const nextOffset = offset + limit < combinedItems.length ? offset + limit : null;
        return {
          content: [
            {
              type: "text",
              text:
                `Worldbook & Card Knowledge Directory (${offset + 1}-${offset + sliceCombined.length} / ${combinedItems.length}):\n` +
                lines.join("\n") +
                (nextOffset !== null ? `\n(More entries available: pass offset=${nextOffset})` : ""),
            },
          ],
          details: { mode: "list", total: combinedItems.length, offset, nextOffset },
        };
      }

      // Mode B: Exact-title-first ranked full-text reader (`read`) ported from dsh-tavern worldbook-files.js
      if (action === "read") {
        if (!query) {
          return { isError: true, content: [{ type: "text", text: "query is required for action='read'." }], details: undefined };
        }
        const norm = (v: string) => v.normalize("NFKC").trim().toLowerCase();
        const qNorm = norm(query);
        let bestRank = Infinity;
        let matches: CompiledLoreEntry[] = [];
        for (const e of visibleLore) {
          const titleNorm = norm(e.title);
          const keysNorm = e.keys.map(norm);
          const rank =
            titleNorm === qNorm
              ? 0
              : keysNorm.some((k) => k === qNorm)
                ? 1
                : titleNorm.includes(qNorm) || keysNorm.some((k) => k.includes(qNorm))
                  ? 2
                  : Infinity;
          if (!Number.isFinite(rank) || rank > bestRank) continue;
          if (rank < bestRank) {
            matches = [];
            bestRank = rank;
          }
          matches.push(e);
        }
        if (matches.length === 0) {
          matches = visibleLore.filter((e) => norm(e.content).includes(qNorm));
        }
        if (matches.length === 0 && card.knowledgeIndex?.chapters.length) {
          const chMatches = card.knowledgeIndex.chapters.filter(
            (ch) => norm(ch.path).includes(qNorm) || norm(ch.title).includes(qNorm),
          );
          if (chMatches.length === 1) {
            const ch = chMatches[0]!;
            const fullChText = card.knowledgeIndex.passages
              .filter((p) => p.chapterId === ch.id)
              .map((p) => p.text)
              .join("\n\n");
            const offset = Math.max(0, Math.floor(Number(params.offset) || 0));
            const chars = Array.from(fullChText);
            const end = Math.min(offset + 12000, chars.length);
            const text = chars.slice(offset, end).join("");
            const nextOffset = end < chars.length ? end : null;
            return {
              content: [
                {
                  type: "text",
                  text: `### 卡体章节：${ch.path}\n${text}${nextOffset !== null ? `\n\n[Truncated: call with offset=${nextOffset} to continue]` : ""}`,
                },
              ],
              details: { mode: "read", loreCount: 1, title: ch.path, nextOffset },
            };
          }
          if (chMatches.length > 1) {
            const cands = chMatches.slice(0, 10).map((c, i) => `${i + 1}. ${c.path}`).join("\n");
            return {
              content: [{ type: "text", text: `Multiple card chapters matched "${query}" (${chMatches.length} total). Call rp_recall(action="read", query="<exact chapter path>") with one of:\n${cands}` }],
              details: { mode: "read", loreCount: chMatches.length },
            };
          }
        }
        if (matches.length === 0) {
          return { content: [{ type: "text", text: `No worldbook entry or card chapter matched "${query}".` }], details: { mode: "read", loreCount: 0 } };
        }
        if (matches.length > 1) {
          const cands = matches.slice(0, 10).map((e, i) => `${i + 1}. ${e.title}`).join("\n");
          return {
            content: [{ type: "text", text: `Multiple worldbook entries matched "${query}" (${matches.length} total). Call rp_recall(action="read", query="<exact title>") with one of:\n${cands}` }],
            details: { mode: "read", loreCount: matches.length },
          };
        }
        const entry = matches[0]!;
        const offset = Math.max(0, Math.floor(Number(params.offset) || 0));
        const chars = Array.from(entry.content);
        const end = Math.min(offset + 8000, chars.length);
        const text = chars.slice(offset, end).join("");
        const nextOffset = end < chars.length ? end : null;
        return {
          content: [
            {
              type: "text",
              text: `### ${entry.title}\n${text}${nextOffset !== null ? `\n\n[Truncated: call with offset=${nextOffset} to continue]` : ""}`,
            },
          ],
          details: { mode: "read", loreCount: 1, title: entry.title, nextOffset },
        };
      }

      if (!query) {
        return { isError: true, content: [{ type: "text", text: "query is required for action='search'." }], details: undefined };
      }
      const budget = typeof params.token_budget === "number" ? Math.min(8000, Math.max(300, params.token_budget)) : 2400;

      const loreRes = recallLoreWithGraphPpr({
        entries: visibleLore,
        state,
        recentText: query,
        tokenBudget: budget,
        manualQuery: query,
        registry,
      });
      const cardKbRes = recallCardKnowledge({
        knowledgeIndex: card.knowledgeIndex,
        queryText: query,
        registry,
        tokenBudget: Math.min(3200, budget),
        maxPassages: 6,
        isManual: true,
        mutedIds: state.workingContextMutes,
      });

      const qLower = query.toLowerCase();
      const qTokens = new Set(tokenizeHybrid(qLower));
      const canSeeFactInScene = (f: BiTemporalFact) =>
        isFactVisibleToActor(f, "player", registry) ||
        (Boolean(state.currentPersona?.name) && isFactVisibleToActor(f, state.currentPersona.name, registry)) ||
        state.presentNpcs.some((npc) => isFactVisibleToActor(f, npc, registry));
      const matchedFacts = getActiveFacts(state, registry)
        .filter((f) => {
          if (!canSeeFactInScene(f)) return false;
          if (f.statement.toLowerCase().includes(qLower) || f.entities.some((e) => e.toLowerCase().includes(qLower))) {
            return true;
          }
          if (qTokens.size === 0) return false;
          const factTokens = tokenizeHybrid(`${f.statement} ${f.entities.join(" ")}`);
          let hits = 0;
          for (const t of factTokens) {
            if (qTokens.has(t)) hits++;
          }
          return hits >= Math.min(2, qTokens.size);
        })
        .slice(0, 6);

      const matchedBooks = Array.from(state.memoryBooks.values())
        .filter(
          (b) =>
            b.enabled &&
            (b.title.toLowerCase().includes(qLower) ||
              b.summary.toLowerCase().includes(qLower) ||
              b.keywords.some((k) => k.toLowerCase().includes(qLower)) ||
              b.entities.some((e) => e.toLowerCase().includes(qLower))),
        )
        .slice(0, 4);

      const matchedHooks = Array.from(state.foresights.values())
        .filter((h) => h.status === "open" && (h.summary.toLowerCase().includes(qLower) || h.triggerHint.toLowerCase().includes(qLower)))
        .slice(0, 4);

      // Optional Hybrid Semantic Embedding RRF boost for up to 500 worldbook entries
      const recallEmbCfg = loadUiPrefs().embeddingConfig;
      if (recallEmbCfg?.enabled && visibleLore.length > 0) {
        const pool = visibleLore.slice(0, 500);
        const loreDocs = pool.map((e) => `${e.title}: ${e.content.slice(0, 1500)}`);
        const semHits = await rankBySemanticSimilarity(recallEmbCfg, query, loreDocs, 0.28);
        if (semHits && semHits.length > 0) {
          const bmIds = loreRes.selected.map((e) => e.id);
          const semIds = semHits.slice(0, 10).map((h) => pool[h.index]!.id);
          const fused = reciprocalRankFusion(bmIds, semIds, 60);
          const byId = new Map(pool.map((e) => [e.id, e]));
          const nextSelected: CompiledLoreEntry[] = [];
          let usedTokens = 0;
          for (const item of fused) {
            const entry = byId.get(item.id);
            if (!entry) continue;
            const est = estimateTokens(entry.content);
            if (usedTokens + est > budget && nextSelected.length > 0) continue;
            nextSelected.push(entry);
            usedTokens += est;
          }
          if (nextSelected.length > 0) loreRes.selected = nextSelected;
        }
      }
      if (recallEmbCfg?.enabled && card.knowledgeIndex && card.knowledgeIndex.passages.length > 0) {
        const kbPool = card.knowledgeIndex.passages.slice(0, 400);
        const kbDocs = kbPool.map((p) => `${p.contextualPrefix} ${p.text.slice(0, 1200)}`);
        const semKbHits = await rankBySemanticSimilarity(recallEmbCfg, query, kbDocs, 0.28);
        if (semKbHits && semKbHits.length > 0) {
          const bmKbIds = cardKbRes.passages.map((p) => p.id);
          const semKbIds = semKbHits.slice(0, 10).map((h) => kbPool[h.index]!.id);
          const fusedKb = reciprocalRankFusion(bmKbIds, semKbIds, 60);
          const byKbId = new Map(kbPool.map((p) => [p.id, p]));
          const existingById = new Map(cardKbRes.passages.map((p) => [p.id, p]));
          const kbBudget = Math.min(3200, budget);
          const nextPassages: typeof cardKbRes.passages = [];
          let usedKbTokens = 0;
          for (const item of fusedKb) {
            if (nextPassages.length >= 6) break;
            const ex = existingById.get(item.id);
            const rawP = byKbId.get(item.id);
            if (!ex && !rawP) continue;
            const est = ex ? ex.tokens : estimateTokens(rawP!.text);
            if (usedKbTokens + est > kbBudget && nextPassages.length > 0) continue;
            nextPassages.push(
              ex ?? {
                id: rawP!.id,
                chapterId: rawP!.chapterId,
                chapterPath: rawP!.chapterPath,
                text: rawP!.text,
                score: Number((item.score * 100).toFixed(2)),
                reason: "semantic_rrf",
                matchedEntities: rawP!.entities ?? [],
                tokens: est,
              },
            );
            usedKbTokens += est;
          }
          if (nextPassages.length > 0) {
            cardKbRes.passages = nextPassages;
          }
        }
      }

      const parts: string[] = [];
      if (loreRes.selected.length > 0) {
        parts.push(`## Recalled Lore\n${loreRes.selected.map((e) => `### ${e.title}\n${e.content}`).join("\n\n")}`);
      }
      if (cardKbRes.passages.length > 0) {
        parts.push(`## Recalled Card Knowledge\n${cardKbRes.passages.map((p) => `### ${p.chapterPath}\n${p.text}`).join("\n\n")}`);
      }
      if (matchedBooks.length > 0) {
        parts.push(
          `## Matching Memory Books\n${matchedBooks
            .map((b) => `### ${b.title} (T${b.turnRange[0]}-T${b.turnRange[1]})\n${b.summary}`)
            .join("\n\n")}`,
        );
      }
      if (matchedFacts.length > 0) {
        parts.push(`## Matching Facts\n${matchedFacts.map((f) => `- [${f.id} | T${f.validFromTurn}] ${f.statement}`).join("\n")}`);
      } else {
        const histFacts = getHistoricalFacts(state, registry)
          .filter(
            (f) =>
              canSeeFactInScene(f) &&
              (f.statement.toLowerCase().includes(qLower) ||
                f.entities.some((e) => e.toLowerCase().includes(qLower))),
          )
          .slice(0, 4);
        if (histFacts.length > 0) {
          parts.push(
            `## Historical (Superseded) Facts\n${histFacts
              .map((f) => `- [${f.id} | T${f.validFromTurn}->T${f.validUntilTurn ?? "?"}] ${f.statement}`)
              .join("\n")}`,
          );
        }
      }
      if (matchedHooks.length > 0) {
        parts.push(`## Matching Foresights\n${matchedHooks.map((h) => `- [${h.id}] ${h.summary}`).join("\n")}`);
      }

      return {
        content: [{ type: "text", text: parts.length ? parts.join("\n\n") : `No records matched "${query}".` }],
        details: {
          loreCount: loreRes.selected.length,
          memoryBookCount: matchedBooks.length,
          factCount: matchedFacts.length,
        },
      };
    },
  });

  // 4b. rp_history_recall (Ported from dsh-tavern bm25.js + history-recall.js)
  registerExtendedTool(pi, {
    name: "rp_history_recall",
    label: "RP 历史原文召回",
    description:
      "Search/read past story turns verbatim via BM25. Pass `query` (keywords) OR `turn` (1-indexed) + optional `radius` (0-3). Max 6/turn.",
    promptSnippet: "Recall verbatim past turns by keyword or round #.",
    promptGuidelines: ["Use rp_history_recall to look up exact earlier dialogue or quotes by keyword or turn number instead of guessing."],
    defaultActive: false,
    executionMode: "parallel",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords (space-separated)" },
        turn: { type: "number", description: "1-indexed round to read verbatim" },
        radius: { type: "number", description: "Neighboring rounds (0-3, default 1)" },
        limit: { type: "number", description: "Max matches (1-8, default 5)" },
      },
    },
    renderCall(rawArgs, theme) {
      const args = unwrapNestedArgs(rawArgs);
      const detail = typeof args.query === "string" && args.query.trim()
        ? `搜索 “${args.query.trim()}”`
        : `读取第 ${String(args.turn ?? "?")} 轮`;
      return createLinesComponent(() => [
        `${styleFg(theme, "accent", "🕰 历史召回")} ${styleDim(theme, detail)}`,
      ]);
    },
    renderResult(result, _options, theme) {
      const d = (result.details ?? {}) as { mode?: string; matchCount?: number; roundCount?: number };
      const label = d.mode === "read" ? `读取 ${d.roundCount ?? 0} 轮原文` : `命中 ${d.matchCount ?? 0} 处历史片段`;
      return createLinesComponent(() => [styleFg(theme, "muted", `🕰 ${label}`)]);
    },
    async execute(_id, rawParams, _sig, _onUpdate, ctx) {
      const params = unwrapNestedArgs(rawParams);
      const state = rt.getState();
      if (!state.active) {
        return { isError: true, content: [{ type: "text", text: "RP mode is not active." }], details: undefined };
      }
      const branch = ctx?.sessionManager?.getBranch?.() ?? [];
      const scope = rt.getHistoryRecallScope?.() ?? createTurnRecallScope();
      const cooldowns = rt.getHistoryRecallCooldowns?.() ?? [];
      const cardForHist = rt.getCard();
      const histRegistry = cardForHist
        ? buildEntityRegistry({ card: cardForHist, extraCastCards: rt.getExtraCastCards(), state })
        : undefined;
      try {
        const recallOpts = {
          branch,
          query: typeof params.query === "string" ? params.query : undefined,
          turn: typeof params.turn === "number" ? params.turn : undefined,
          radius: typeof params.radius === "number" ? params.radius : undefined,
          limit: typeof params.limit === "number" ? params.limit : undefined,
          scope,
          cooldowns,
          cacheScopeId: state.cardSlug ?? "rp",
          hiddenEntryIds: state.hiddenEntryIds,
          hiddenFingerprints: state.hiddenFingerprints,
          registry: histRegistry,
        };
        const { result, nextCooldowns } = recallHistory(recallOpts as Parameters<typeof recallHistory>[0]);
        rt.setHistoryRecallCooldowns?.(nextCooldowns);

        // Optional Hybrid Semantic RRF fusion when Embedding endpoint is configured in Settings
        const embCfg = loadUiPrefs().embeddingConfig;
        if (result.mode === "search" && embCfg?.enabled && typeof params.query === "string" && params.query.trim()) {
          const allRounds = extractCommittedRounds(branch, { hiddenEntryIds: state.hiddenEntryIds, hiddenFingerprints: state.hiddenFingerprints });
          const docs = allRounds.map((r) => r.messages.map((m) => m.text).join("\n").slice(0, 1200));
          const semRanked = await rankBySemanticSimilarity(embCfg, params.query.trim(), docs, 0.28);
          if (semRanked && semRanked.length > 0) {
            const bm25Turns = result.matches.map((m) => m.turn);
            const semTurns = semRanked.slice(0, 8).map((x) => allRounds[x.index]!.turn);
            const fused = reciprocalRankFusion(bm25Turns, semTurns);
            const existingByTurn = new Map(result.matches.map((m) => [m.turn, m]));
            const maxOut = Math.min(8, Math.max(1, Number(params.limit) || 5));
            const mergedMatches = fused.slice(0, maxOut).map(({ id: t }) => {
              const ex = existingByTurn.get(t);
              if (ex) return ex;
              const round = allRounds.find((r) => r.turn === t);
              const snippet = round ? round.messages.map((m) => m.text).join(" ").replace(/\s+/g, " ").slice(0, 220) : "";
              return { turn: t, excerpt: `〔语义召回〕${snippet}` };
            });
            result.matches = mergedMatches;
            if (mergedMatches.length > 0) result.found = true;
          }
        }

        return {
          content: [{ type: "text", text: renderHistoryRecall(result) }],
          details: {
            mode: result.mode,
            found: result.found,
            matchCount: result.matches.length,
            roundCount: result.rounds.length,
          },
        };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: (err as Error).message }], details: undefined };
      }
    },
  });

  // 5. rp_era_advance
  registerExtendedTool(pi, {
    name: "rp_era_advance",
    label: "RP 幕次跃迁",
    description:
      "Advance the narrative era/act, unlock milestones, and optionally advance world time (days/time label) for a montage or chapter break.",
    promptSnippet: "Advance story era/act, unlock milestones, and skip world time.",
    promptGuidelines: ["Use rp_era_advance when transitioning to a new chapter, act, or major time skip."],
    defaultActive: false,
    executionMode: "sequential",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    parameters: {
      type: "object",
      properties: {
        to_era: { type: "string", description: "New era/act name (e.g. 'Act II')" },
        milestones: { type: "array", items: { type: "string" }, description: "Milestone IDs unlocked" },
        day_delta: { type: "number", description: "Optional days elapsed" },
        world_time_label: { type: "string", description: "Optional new time label" },
        montage_summary: { type: "string", description: "Brief summary of what elapsed" },
      },
      required: ["to_era"],
    },
    renderCall(rawArgs, theme) {
      const args = unwrapNestedArgs(rawArgs);
      return createLinesComponent(() => [
        `${styleFg(theme, "warning", "⏳ 幕次跃迁")} → ${styleBold(theme, String(args.to_era ?? ""))}`,
      ]);
    },
    renderResult(result, _options, theme) {
      const d = (result.details ?? {}) as { fromEra?: string; toEra?: string; milestones?: string[] };
      const ms = d.milestones?.length ? ` · 解锁: ${d.milestones.join(", ")}` : "";
      return createLinesComponent(() => [
        styleFg(theme, "warning", `⏳ ${d.fromEra ?? ""} → ${d.toEra ?? ""}${ms}`),
      ]);
    },
    async execute(_id, rawParams, _sig, _onUpdate, ctx) {
      const params = unwrapNestedArgs(rawParams);
      const state = rt.getState();
      if (!state.active) {
        return { isError: true, content: [{ type: "text", text: "RP mode is not active." }], details: undefined };
      }
      const fromEra = state.era;
      const prevWorldTimeLabel = state.worldTimeLabel;
      const toEra = String(params.to_era ?? state.era).trim() || state.era;
      const milestones = Array.isArray(params.milestones) ? params.milestones.map(String) : [];
      const montageSummary = typeof params.montage_summary === "string" ? params.montage_summary : "";

      // Compute calendar anchor using the BEFORE-tick `worldTimeLabel` prior to committing `clock_tick`
      let temporalNote = "";
      let autoWorldTimeLabel: string | undefined;
      let jumpYears = 0;
      let lifespanProfile: ReturnType<typeof detectLifespanProfile> | undefined;
      if (typeof params.day_delta === "number" && params.day_delta >= 365) {
        jumpYears = Math.round(params.day_delta / 365);
        const anchor = computeCalendarAnchor(prevWorldTimeLabel, jumpYears, params.day_delta);
        if (anchor) {
          temporalNote += ` | ${anchor.exactHint}`;
          if (anchor.targetEraLabel) autoWorldTimeLabel = anchor.targetEraLabel;
        }
        const card = rt.getCard();
        lifespanProfile = detectLifespanProfile(
          `${card?.frozen.description ?? ""} ${card?.frozen.scenario ?? ""} ${state.archetype}`,
        );
        if (lifespanProfile === "mortal" && jumpYears >= 60) {
          temporalNote += ` | Temporal warning: +${jumpYears} years exceeds normal mortal lifespan; reflect aging/mortality or generational shift rather than keeping mortal characters ageless.`;
        }
      }

      rt.commitTx({
        kind: "era_advance",
        fromEra,
        toEra,
        milestoneUnlocked: milestones,
        montageSummary,
        turn: state.turn,
      });

      const explicitLabel = typeof params.world_time_label === "string" && params.world_time_label.trim()
        ? params.world_time_label.trim()
        : undefined;
      const effectiveLabel = explicitLabel ?? autoWorldTimeLabel;
      if (typeof params.day_delta === "number" || effectiveLabel !== undefined) {
        rt.commitTx({
          kind: "clock_tick",
          beatDelta: 0,
          dayDelta: typeof params.day_delta === "number" ? params.day_delta : undefined,
          worldTimeLabel: effectiveLabel,
        });
      }

      if (jumpYears >= 15) {
        const continuityDirective =
          lifespanProfile === "mortal" && jumpYears >= 60
            ? `[时间跨度守卫 +${jumpYears}年] 已跨越 ${jumpYears} 年${effectiveLabel ? `（现为 ${effectiveLabel}）` : ""}：凡人角色必须体现衰老、代际更迭或逝去，严禁无视岁月流逝。`
            : `[时间跨度守卫 +${jumpYears}年] 已跨越 ${jumpYears} 年${effectiveLabel ? `（现为 ${effectiveLabel}）` : ""}：请自然体现人物成长、外貌/身份变迁与时代格局变化。`;
        rt.commitTx({
          kind: "note_set",
          note: {
            id: `era_continuity_${state.turn}`,
            text: continuityDirective,
            remainingTurns: 2,
          },
        });
      }

      rt.refreshHud(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Era advanced: ${fromEra} -> ${toEra}${milestones.length ? ` (milestones: ${milestones.join(", ")})` : ""}${temporalNote}`,
          },
        ],
        details: { fromEra, toEra, milestones },
      };
    },
  });

  // 6. rp_npc_deliberate
  registerExtendedTool(pi, {
    name: "rp_npc_deliberate",
    label: "RP NPC 视角隔离推演",
    description:
      "Retrieve an NPC's strictly isolated epistemic view (ONLY facts they witnessed + their own CFSM state and DREAM beliefs) so you can decide their hidden-information reaction without leaking secrets.",
    promptSnippet: "Run physically isolated NPC Theory-of-Mind deliberation (strict FANToM/SynchToM epistemic boundary).",
    promptGuidelines: ["Use rp_npc_deliberate when an NPC must react or plot under hidden information so they never leak unwitnessed player secrets."],
    defaultActive: false,
    executionMode: "parallel",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    parameters: {
      type: "object",
      properties: {
        actor: { type: "string", description: "NPC name/ID" },
        situation: { type: "string", description: "Current prompt or dilemma facing this NPC" },
        deliberate: { type: "boolean", description: "When true (default) and a model is available, run a physically isolated sub-LLM thought pass with zero omniscient secrets; set false for dossier-only view." },
      },
      required: ["actor"],
    },
    renderCall(rawArgs, theme) {
      const args = unwrapNestedArgs(rawArgs);
      return createLinesComponent(() => [
        `${styleFg(theme, "accent", "👁 视角隔离")} ${styleBold(theme, String(args.actor ?? ""))}`,
      ]);
    },
    renderResult(result, _options, theme) {
      const d = (result.details ?? {}) as { actor?: string; visibleFacts?: number; beliefs?: number; mode?: string };
      const modeTag = d.mode === "isolated_llm" ? " · 物理隔离推演" : "";
      return createLinesComponent(() => [
        styleFg(theme, "muted", `👁 ${d.actor ?? "NPC"} 可见事实 ${d.visibleFacts ?? 0} 条 · 信念 ${d.beliefs ?? 0} 条${modeTag}`),
      ]);
    },
    async execute(_id, rawParams, signal, _onUpdate, ctx) {
      const params = unwrapNestedArgs(rawParams);
      const state = rt.getState();
      if (!state.active) {
        return { isError: true, content: [{ type: "text", text: "RP mode is not active." }], details: undefined };
      }
      const actor = String(params.actor ?? "").trim();
      const situation = String(params.situation ?? "").trim();
      const runIsolatedPass = params.deliberate !== false;
      const cardForDelib = rt.getCard();
      const registry = cardForDelib
        ? buildEntityRegistry({ card: cardForDelib, extraCastCards: rt.getExtraCastCards(), state })
        : undefined;
      const normName = (n: string) => (registry ? registry.resolveCanonical(n).toLowerCase() : n.trim().toLowerCase());
      const actorCanonLow = normName(actor);

      const visibleFacts = getActiveFacts(state, registry).filter((f) => isFactVisibleToActor(f, actor, registry));
      const actorBeliefs = state.beliefs.filter((b) => normName(b.actorId) === actorCanonLow).slice(-6);
      const cfsmKey = Object.keys(state.cfsmStates).find((k) => normName(k) === actorCanonLow);
      const actorCfsm = cfsmKey ? state.cfsmStates[cfsmKey] ?? {} : {};

      const agenda = Object.values(state.npcAgendas).find((a) => normName(a.actorId) === actorCanonLow);
      const bonds = Object.values(state.pairBonds).filter(
        (b) => normName(b.actorA) === actorCanonLow || normName(b.actorB) === actorCanonLow,
      );
      const commitments = Array.from(state.commitments.values()).filter(
        (c) => c.status === "active" && (normName(c.actor) === actorCanonLow || normName(c.target) === actorCanonLow),
      );
      const phys = Object.values(state.physicalState).find((p) => normName(p.actorId) === actorCanonLow);
      const conditions = Object.values(state.conditions).filter((c) => normName(c.actorId) === actorCanonLow);
      const voiceAnchor =
        Object.values(state.voiceAnchors).find((v) => normName(v.actorId) === actorCanonLow) ??
        cardForDelib?.worldProfile?.voiceAnchors?.find((v) => normName(v.actorId) === actorCanonLow);
      const actorLow = actor.toLowerCase();
      const relevantFactions = Object.values(state.factions).filter(
        (f) =>
          f.name.toLowerCase().includes(actorLow) ||
          (f.note && f.note.toLowerCase().includes(actorLow)),
      ).slice(0, 4);

      const lines: string[] = [`# Isolated Epistemic View: ${actor}`];
      if (situation) lines.push(`Situation: ${situation}`);
      if (Object.keys(actorCfsm).length > 0) {
        lines.push(`CFSM: ${Object.entries(actorCfsm).map(([a, r]) => `${a}=${r.state}`).join(", ")}`);
      }
      if (phys) {
        const physParts = [
          phys.attire || phys.outfit ? `attire=${phys.attire || phys.outfit}` : null,
          phys.condition ? `condition=${phys.condition}` : null,
          phys.holding ? `holding=${phys.holding}` : null,
          phys.position || phys.posture ? `position=${phys.position || phys.posture}` : null,
        ].filter(Boolean);
        if (physParts.length > 0) lines.push(`Physical State: ${physParts.join(" | ")}`);
      }
      if (conditions.length > 0) {
        lines.push(
          `Active Conditions: ${conditions.map((c) => `${c.label}${c.remainingTurns !== null ? ` (${c.remainingTurns}t)` : ""}`).join(", ")}`,
        );
      }
      if (voiceAnchor) {
        const samples = voiceAnchor.speechSamples.slice(0, 3).map((s) => `"${s}"`).join(" / ");
        lines.push(
          `Voice & Backbone: ${voiceAnchor.backbone}` +
            (samples ? ` | Samples: ${samples}` : "") +
            (voiceAnchor.tabooBehaviors ? ` | Taboo: ${voiceAnchor.tabooBehaviors}` : ""),
        );
      }
      if (agenda) {
        lines.push(
          `Current Agenda: ${agenda.currentActivity} (Goal: ${agenda.goal}${typeof agenda.etaTurns === "number" ? ` · ETA ${agenda.etaTurns}t` : ""})`,
        );
      }
      if (bonds.length > 0) {
        lines.push(
          `Pair Bonds:\n${bonds.map((b) => `- ${b.actorA} ↔ ${b.actorB}: ${b.stance} (tension ${b.tension})${b.note ? ` — ${b.note}` : ""}`).join("\n")}`,
        );
      }
      if (commitments.length > 0) {
        lines.push(
          `Active Commitments:\n${commitments.map((c) => `- ${c.actor} → ${c.target}: ${c.promise}${c.dueTurn !== undefined ? ` (due T${c.dueTurn})` : ""}`).join("\n")}`,
        );
      }
      if (relevantFactions.length > 0) {
        lines.push(
          `Relevant Factions:\n${relevantFactions.map((f) => `- ${f.name}: standing=${f.standing}, heat=${f.heat}${f.note ? ` (${f.note})` : ""}`).join("\n")}`,
        );
      }
      lines.push(
        `Known Facts (${visibleFacts.length}):\n` +
          (visibleFacts.length ? visibleFacts.map((f) => `- [T${f.validFromTurn}] ${f.statement}`).join("\n") : "- (none)"),
      );
      if (actorBeliefs.length > 0) {
        lines.push(
          `Personal Beliefs (DREAM ABC · DualMem):\n` +
            actorBeliefs
              .map((b) => {
                const sub = b.subjectiveInsight ? ` | inner subtext: ${b.subjectiveInsight}` : "";
                const tone = b.emotionalTone ? ` [${b.emotionalTone}]` : "";
                return `- About ${b.target}: ${b.belief}${tone} (from: ${b.activatingEvent})${sub}`;
              })
              .join("\n"),
        );
      }
      lines.push("Rule: This NPC MUST act strictly within the facts and beliefs above; do NOT leak unwitnessed player secrets.");
      const dossier = lines.join("\n\n");

      // v10 Physical Epistemic Isolation (SynchToM / FANToM):
      // When a model is available in ctx.modelRegistry and `deliberate !== false`, run a strictly
      // isolated single-turn sub-LLM pass that receives ONLY this NPC's dossier (zero omniscient state)
      // and return its authentic hidden-information intent + usage accounting.
      const isolatedModel = ctx ? resolveSidecarModel(ctx, state.sidecarModel) : undefined;
      if (runIsolatedPass && ctx && canCompleteWithRegistry(ctx, isolatedModel)) {
        try {
          const delibRes = await completeWithRegistryDetailed(ctx, isolatedModel, {
            systemPrompt: [
              `You are roleplaying ONLY the private mind of "${actor}".`,
              "You know ONLY the facts, beliefs, relationships, and observable situation given below.",
              "You have NO access to omniscient narrator knowledge or unwitnessed secrets.",
              "Respond concisely in 3 bullet lines: (1) Private Assessment, (2) Immediate Intent/Goal, (3) Observable Cue or Spoken Line.",
            ].join(" "),
            userPrompt: dossier,
            maxTokens: 320,
            signal,
            timeoutMs: 25_000,
          });
          if (delibRes.text.trim()) {
            const combined = `${dossier}\n\n## Physically Isolated NPC Deliberation (${actor})\n${delibRes.text.trim()}`;
            return {
              content: [{ type: "text", text: combined }],
              details: {
                actor,
                visibleFacts: visibleFacts.length,
                beliefs: actorBeliefs.length,
                mode: "isolated_llm",
              },
              usage: delibRes.usage,
            };
          }
        } catch {
          // Graceful fallback to deterministic epistemic dossier on abort/network error
        }
      }

      return {
        content: [{ type: "text", text: dossier }],
        details: { actor, visibleFacts: visibleFacts.length, beliefs: actorBeliefs.length, mode: "view_only" },
      };
    },
  });
}

// Re-export RP_ENTRY_TYPE & applyRpTx for test convenience
export { RP_ENTRY_TYPE, applyRpTx };
