/**
 * Sleep-Time Memory Consolidator & Contradiction Auditor (v8.4).
 *
 * Inspired by 2026 Sleep-Consolidated Memory (SCM) and deterministic-freshness research:
 *  - Never asks the LLM to invent timestamps; feeds exact deterministic IDs and `[T#]` turn numbers.
 *  - Strictly validates every proposed `factId` / `hookId` against current state before committing.
 *  - Applies only reversible `rp:tx` operations (`fact_invalidate`, `foresight_upsert`), so every
 *    consolidation is 100% session-tree-safe and undoable.
 *  - Runs on-demand (zero per-turn latency) to cure 80–200+ turn memory drift & stale foresights.
 */

import type { PiExtensionAPI, PiExtensionContext, RpTxEntry, SessionRpState } from "../types.js";
import { getActiveFacts } from "./bitemporal.js";
import { completeWithRegistryDetailed, extractJsonObject, reportOutOfBandUsage, resolveSidecarModel } from "../engine/llm-helper.js";

export interface SupersededFactProposal {
  factId: string;
  supersededById?: string;
  reason: string;
}

export interface PaidOffForesightProposal {
  hookId: string;
  reason: string;
}

export interface ContradictionNote {
  summary: string;
  involvedIds: string[];
}

export interface ConsolidationPlan {
  supersededFacts: SupersededFactProposal[];
  paidOffHooks: PaidOffForesightProposal[];
  contradictions: ContradictionNote[];
}

interface RawConsolidationJson {
  supersededFacts?: Array<{ factId?: string; supersededById?: string; reason?: string }>;
  paidOffHooks?: Array<{ hookId?: string; reason?: string }>;
  contradictions?: Array<{ summary?: string; involvedIds?: string[] }>;
}

export function buildConsolidationPrompt(state: SessionRpState): {
  systemPrompt: string;
  userPrompt: string;
  eligibleFactCount: number;
  eligibleHookCount: number;
} {
  const allActiveFacts = getActiveFacts(state);
  const newest40 = allActiveFacts.slice(0, 40);
  const oldest20 = allActiveFacts.length > 40 ? allActiveFacts.slice(-20) : [];
  const seenFactIds = new Set<string>();
  const activeFacts = [...newest40, ...oldest20].filter((f) => {
    if (seenFactIds.has(f.id)) return false;
    seenFactIds.add(f.id);
    return true;
  }).reverse();
  const openHooks = Array.from(state.foresights.values())
    .filter((h) => h.status === "open")
    .slice(-20);
  const recentBooks = Array.from(state.memoryBooks.values())
    .sort((a, b) => (b.turnRange?.[1] ?? b.createdTurn) - (a.turnRange?.[1] ?? a.createdTurn))
    .slice(0, 6);

  const systemPrompt =
    "You are a deterministic-freshness memory auditor for a long-horizon interactive fiction ledger.\n" +
    "Review the numbered active facts ([factId] [T#]), open foresights ([hookId] [T#]), and recent memory book chapters.\n" +
    "Identify ONLY high-confidence cleanups:\n" +
    "1. supersededFacts: older facts (smaller T#) that are directly duplicated or explicitly contradicted/replaced by a newer fact (larger T#) or memory book chapter.\n" +
    "2. paidOffHooks: open foresights that have clearly already been resolved/paid off in newer facts or memory book chapters.\n" +
    "3. contradictions: genuine unresolved factual conflicts that the player/author should inspect (do NOT invent conflicts).\n" +
    "Return ONLY strict JSON:\n" +
    '{"supersededFacts":[{"factId":"exact_id","supersededById":"newer_id_optional","reason":"brief reason"}],' +
    '"paidOffHooks":[{"hookId":"exact_id","reason":"brief reason"}],' +
    '"contradictions":[{"summary":"brief conflict description","involvedIds":["id1","id2"]}]}\n' +
    "Rules: Use ONLY exact IDs from the input. Prefer conservative precision over aggressive deletion. If nothing needs cleanup, return empty arrays.";

  const sections: string[] = [
    `Current turn: T${state.turn} | Location: ${state.location || "(unset)"} | Time: ${state.worldTimeLabel || "(unset)"}`,
  ];

  if (activeFacts.length > 0) {
    sections.push(
      "Active Facts (oldest -> newest):\n" +
        activeFacts
          .map((f) => `- [${f.id}] [T${f.validFromTurn}] ${f.statement}`)
          .join("\n"),
    );
  }

  if (openHooks.length > 0) {
    sections.push(
      "Open Foresights:\n" +
        openHooks
          .map((h) => `- [${h.id}] [T${h.plantedTurn}] ${h.summary}`)
          .join("\n"),
    );
  }

  if (recentBooks.length > 0) {
    sections.push(
      "Recent Memory Book Chapters:\n" +
        recentBooks
          .map((b) => `- [T${b.turnRange?.[0] ?? 0}-T${b.turnRange?.[1] ?? b.createdTurn}] ${b.title}: ${b.summary.slice(0, 220)}`)
          .join("\n"),
    );
  }

  return {
    systemPrompt,
    userPrompt: sections.join("\n\n"),
    eligibleFactCount: activeFacts.length,
    eligibleHookCount: openHooks.length,
  };
}

export function parseConsolidationResponse(raw: string, state: SessionRpState): ConsolidationPlan {
  const parsed = extractJsonObject<RawConsolidationJson>(raw);
  const empty: ConsolidationPlan = { supersededFacts: [], paidOffHooks: [], contradictions: [] };
  if (!parsed) return empty;

  const activeFactMap = new Map(getActiveFacts(state).map((f) => [f.id, f]));
  const openHookMap = new Map(
    Array.from(state.foresights.values())
      .filter((h) => h.status === "open")
      .map((h) => [h.id, h]),
  );

  const seenFactIds = new Set<string>();
  const supersededFacts: SupersededFactProposal[] = [];
  if (Array.isArray(parsed.supersededFacts)) {
    for (const item of parsed.supersededFacts) {
      const factId = typeof item?.factId === "string" ? item.factId.trim() : "";
      if (!factId || seenFactIds.has(factId) || !activeFactMap.has(factId)) continue;
      const supersededById =
        typeof item?.supersededById === "string" && item.supersededById.trim() && item.supersededById.trim() !== factId
          ? item.supersededById.trim()
          : undefined;
      // Enforce deterministic freshness: never let an older fact supersede a strictly newer fact
      if (supersededById && activeFactMap.has(supersededById)) {
        const oldFact = activeFactMap.get(factId)!;
        const newFact = activeFactMap.get(supersededById)!;
        if (newFact.validFromTurn < oldFact.validFromTurn) continue;
      }
      seenFactIds.add(factId);
      supersededFacts.push({
        factId,
        supersededById: supersededById && activeFactMap.has(supersededById) ? supersededById : undefined,
        reason: typeof item?.reason === "string" && item.reason.trim() ? item.reason.trim().slice(0, 100) : "已被更新事实覆盖",
      });
    }
  }

  const seenHookIds = new Set<string>();
  const paidOffHooks: PaidOffForesightProposal[] = [];
  if (Array.isArray(parsed.paidOffHooks)) {
    for (const item of parsed.paidOffHooks) {
      const hookId = typeof item?.hookId === "string" ? item.hookId.trim() : "";
      if (!hookId || seenHookIds.has(hookId) || !openHookMap.has(hookId)) continue;
      seenHookIds.add(hookId);
      paidOffHooks.push({
        hookId,
        reason: typeof item?.reason === "string" && item.reason.trim() ? item.reason.trim().slice(0, 100) : "剧情中已回收",
      });
    }
  }

  const contradictions: ContradictionNote[] = [];
  if (Array.isArray(parsed.contradictions)) {
    for (const item of parsed.contradictions.slice(0, 6)) {
      const summary = typeof item?.summary === "string" ? item.summary.trim() : "";
      if (!summary) continue;
      const involvedIds = Array.isArray(item?.involvedIds)
        ? item.involvedIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 4)
        : [];
      contradictions.push({ summary: summary.slice(0, 140), involvedIds });
    }
  }

  return { supersededFacts, paidOffHooks, contradictions };
}

export async function runMemoryConsolidator(
  ctx: PiExtensionContext,
  state: SessionRpState,
  sidecarModelKey?: string,
  pi?: PiExtensionAPI,
): Promise<ConsolidationPlan> {
  const { systemPrompt, userPrompt, eligibleFactCount, eligibleHookCount } = buildConsolidationPrompt(state);
  if (eligibleFactCount + eligibleHookCount < 2) {
    return { supersededFacts: [], paidOffHooks: [], contradictions: [] };
  }
  const model = resolveSidecarModel(ctx, sidecarModelKey);
  const res = await completeWithRegistryDetailed(ctx, model, {
    systemPrompt,
    userPrompt,
    maxTokens: 2048,
    signal: ctx.signal,
  });
  reportOutOfBandUsage(pi, res.usage, { kind: "rp_consolidator", note: "memory_consolidation" });
  return parseConsolidationResponse(res.text, state);
}

export function applyConsolidationPlan(
  plan: ConsolidationPlan,
  state: SessionRpState,
  commitTx: (tx: RpTxEntry) => void,
): { invalidatedFacts: number; resolvedHooks: number } {
  let invalidatedFacts = 0;
  let resolvedHooks = 0;

  for (const item of plan.supersededFacts) {
    const existing = state.facts.get(item.factId);
    if (!existing || existing.validUntilTurn !== null) continue;
    commitTx({
      kind: "fact_invalidate",
      factId: item.factId,
      validUntilTurn: state.turn,
      supersededBy: item.supersededById,
      reason: `memory_consolidator: ${item.reason}`,
    });
    invalidatedFacts++;
  }

  for (const item of plan.paidOffHooks) {
    const hook = state.foresights.get(item.hookId);
    if (!hook || hook.status !== "open") continue;
    commitTx({
      kind: "foresight_upsert",
      hook: { ...hook, status: "paid_off" },
    });
    resolvedHooks++;
  }

  return { invalidatedFacts, resolvedHooks };
}
