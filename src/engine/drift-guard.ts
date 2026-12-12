/**
 * Adaptive Silent State Desync / Drift Guard (v10).
 *
 * Problem solved:
 * In `tool-assisted` mode, prose-focused models occasionally omit the trailing `[[RP_DELTA]]`
 * block and make zero write-tool calls even when the narrative moves locations, advances time,
 * hands over items, inflicts injuries, introduces NPCs, or seals promises. Previously,
 * `triggerSidecarOnce` hard-returned whenever `settlementMode !== "sidecar-light"`, causing
 * all 22+ world subsystems to silently freeze while the story drifted forward.
 *
 * Solution:
 * Deterministic zero-cost shift detector + missed-turn counter. When concrete narrative shift
 * cues appear (or >= 2 consecutive non-OOC turns have zero state mutations), `agent_settled`
 * schedules a zero-TTFT background sidecar catch-up sync (respecting abort/epoch/branch guards).
 */

import type { SessionRpState } from "../types.js";

export interface DriftShiftAnalysis {
  score: number;
  signals: string[];
}

const SHIFT_RULES: Array<{ name: string; weight: number; re: RegExp }> = [
  {
    name: "location_move",
    weight: 1,
    re: /(?:走进|走出|来到|抵达|离开|踏入|推开门|回到|前往|穿过|打车|坐地铁|下班|放学|跃迁|回到公寓|咖啡馆|办公室|entered|arrived at|walked into|left the|stepped into|reached the|drove to|boarded)/i,
  },
  {
    name: "time_advance",
    weight: 1,
    re: /(?:次日|第二天|翌晨|天黑|黄昏|深夜|黎明|数小时后|半个时辰|一个时辰|清晨|傍晚|next morning|hours later|by nightfall|the next day|dawn broke|dusk fell)/i,
  },
  {
    name: "item_transfer",
    weight: 1,
    re: /(?:递给|塞进|交出|接过|捡起|买下|失去|偷走|收入囊中|掏出|转账|刷卡|钥匙|手机|文件|金币|银两|药水|handed over|picked up|pocketed|received|lost the|bought|stole|transferred|gold coins)/i,
  },
  {
    name: "injury_or_combat",
    weight: 1,
    re: /(?:受伤|流血|刺中|砍伤|昏迷|中毒|治愈|包扎|击倒|重伤|体力耗尽|wounded|bleeding|struck|unconscious|poisoned|healed|bandaged|defeated)/i,
  },
  {
    name: "npc_presence",
    weight: 1,
    re: /(?:推门而入|转身离去|现身|赶来|迎面走来|消失在|joined the|walked away|stormed out|appeared from|stepped forward)/i,
  },
  {
    name: "commitment_or_clue",
    weight: 1,
    re: /(?:答应|发誓|约定|承诺|线索|证据|发现秘密|真相|揭露|promised|swore|agreed to|discovered a clue|evidence|revealed the secret)/i,
  },
  {
    name: "relationship_shift",
    weight: 1,
    re: /(?:决裂|信任|背叛|原谅|拥抱|冷笑|翻脸|敌意|好感|告白|分手|和好|拉黑|betrayed|forgave|trusted|hostility|reconciled|embraced|confessed|broke up)/i,
  },
];

/** Heuristically detect whether a narrative turn likely caused world-state changes. */
export function detectNarrativeStateShift(prose: string, userText = ""): DriftShiftAnalysis {
  const combined = `${userText}\n${prose}`;
  if (!combined.trim()) return { score: 0, signals: [] };

  let score = 0;
  const signals: string[] = [];
  for (const rule of SHIFT_RULES) {
    if (rule.re.test(combined)) {
      score += rule.weight;
      signals.push(rule.name);
    }
  }
  return { score, signals };
}

export interface DriftCatchupDecisionInput {
  state: Pick<SessionRpState, "active" | "settlementMode" | "turn">;
  isOocTurn: boolean;
  hadInlineDelta: boolean;
  hadWriteToolCall: boolean;
  consecutiveMissedTurns: number;
  prose: string;
  userText?: string;
}

export interface DriftCatchupDecision {
  shouldCatchup: boolean;
  reason: string;
  signals: string[];
}

/**
 * Decide whether `tool-assisted` mode should schedule a non-blocking zero-TTFT background
 * sidecar catch-up pass after `agent_settled` to heal silent state desync.
 */
export function shouldTriggerDriftCatchup(input: DriftCatchupDecisionInput): DriftCatchupDecision {
  const { state, isOocTurn, hadInlineDelta, hadWriteToolCall, consecutiveMissedTurns, prose, userText } = input;
  if (!state.active || state.turn <= 0 || isOocTurn) {
    return { shouldCatchup: false, reason: "inactive_or_ooc", signals: [] };
  }
  if (state.settlementMode !== "tool-assisted") {
    return { shouldCatchup: false, reason: "not_tool_assisted", signals: [] };
  }
  if (hadInlineDelta || hadWriteToolCall) {
    return { shouldCatchup: false, reason: "already_synced", signals: [] };
  }

  const trimmedProse = prose.trim();
  if (trimmedProse.length < 20) {
    return { shouldCatchup: false, reason: "short_banter", signals: [] };
  }

  const shift = detectNarrativeStateShift(trimmedProse, userText ?? "");
  if (shift.score >= 2 && trimmedProse.length >= 24) {
    return {
      shouldCatchup: true,
      reason: `shift_detected(${shift.signals.join(",")})`,
      signals: shift.signals,
    };
  }
  if (consecutiveMissedTurns >= 2 && trimmedProse.length >= 50) {
    return {
      shouldCatchup: true,
      reason: `consecutive_missed_deltas(${consecutiveMissedTurns})`,
      signals: shift.signals,
    };
  }
  return { shouldCatchup: false, reason: "no_drift", signals: shift.signals };
}
