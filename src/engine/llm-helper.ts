/**
 * Unified, provider-neutral LLM helper for Pi's official `ctx.modelRegistry`.
 *
 * v3 Hardening:
 *  - Strips reasoning/CoT tags (`<think>`, `<thinking>`, `<thought>`, `<reasoning>`) before downstream parsing.
 *  - Provides balanced-brace JSON extraction (`extractJsonObject`) immune to thinking braces or stray prose quotes.
 *  - Exposes `resolveSidecarModel` & `listRegistryModels` for selecting dedicated fast/cheap sidecar models.
 *  - Prefers `ctx.modelRegistry.streamSimple(model, context, options).result()` and cleanly falls back to `.complete()`.
 */

import type { PiAppendUsageRecord, PiContentBlock, PiExtensionAPI, PiExtensionContext, PiModelDescriptor, PiUsageRecord } from "../types.js";

export interface RegistryLlmRequest {
  systemPrompt?: string;
  userPrompt: string;
  maxTokens?: number;
  signal?: AbortSignal;
  /** Optional request timeout in ms (defaults to 60000ms). */
  timeoutMs?: number;
  /** If true (default), strip `<think>...</think>` blocks from returned text. */
  stripThinking?: boolean;
}

/** Strip model reasoning blocks (`<think>`, `<thinking>`, `<thought>`, `<reasoning>`, `<redacted_reasoning>`) safely. */
export function stripThinkingBlocks(raw: string): string {
  if (!raw) return "";
  let text = raw
    .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, "")
    .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking\s*>/gi, "")
    .replace(/<thought\b[^>]*>[\s\S]*?<\/thought\s*>/gi, "")
    .replace(/<reasoning\b[^>]*>[\s\S]*?<\/reasoning\s*>/gi, "")
    .replace(/<redacted_reasoning\b[^>]*>[\s\S]*?<\/redacted_reasoning\s*>/gi, "");

  // Handle unclosed reasoning tags if a model ran out of tokens mid-thought (never leak raw CoT!)
  const unclosedIdx = text.search(/<(?:think|thinking|reasoning|redacted_reasoning)\b[^>]*>/i);
  if (unclosedIdx >= 0) {
    text = text.slice(0, unclosedIdx).trim();
  }
  const unclosedThought = text.search(/^\s*<thought\b[^>]*>/i);
  if (unclosedThought >= 0) {
    text = "";
  }
  return text.trim();
}

/**
 * Balanced-brace JSON object extractor.
 * Strips `<think>` blocks first, tries fenced ```json blocks first, then walks balanced `{ ... }`
 * candidates while only tracking string literals when inside `{ ... }` (`depth > 0`) so stray prose quotes
 * NEVER trap the scanner!
 */
export function extractJsonObject<T = Record<string, unknown>>(raw: string): T | null {
  const cleaned = stripThinkingBlocks(raw);
  if (!cleaned) return null;

  // 1. Try direct parse first
  try {
    const direct = JSON.parse(cleaned);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) return direct as T;
  } catch {
    // continue
  }

  // 2. Try fenced ```json ... ``` blocks
  const fenceRe = /```(?:json)?\s*\n?([\s\S]*?)```/gi;
  let fm: RegExpExecArray | null;
  while ((fm = fenceRe.exec(cleaned)) !== null) {
    const body = fm[1]?.trim();
    if (!body) continue;
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as T;
    } catch {
      // try next block
    }
  }

  // 3. Scan for balanced `{ ... }` objects respecting string literals & escapes ONLY while depth > 0
  const candidates: string[] = [];
  let inString = false;
  let escape = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (depth > 0) {
      if (inString) {
        if (escape) {
          escape = false;
        } else if (ch === "\\") {
          escape = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
    }
    if (ch === "{") {
      if (depth === 0) {
        start = i;
        inString = false;
        escape = false;
      }
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          candidates.push(cleaned.slice(start, i + 1));
          start = -1;
          inString = false;
          escape = false;
        }
      }
    }
  }

  // Prefer the largest valid JSON object (avoids tiny incidental `{}` snippets in prose)
  candidates.sort((a, b) => b.length - a.length);
  for (const cand of candidates) {
    for (const attempt of [cand, cand.replace(/,\s*([}\]])/g, "$1")]) {
      try {
        const parsed = JSON.parse(attempt);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as T;
      } catch {
        // continue
      }
    }
  }

  return null;
}

function extractTextFromResponse(resp: { content?: PiContentBlock[]; text?: string } | null | undefined): string {
  if (!resp) return "";
  if (typeof resp.text === "string" && resp.text.trim()) return resp.text;
  if (Array.isArray(resp.content)) {
    return resp.content
      .filter((b): b is { type: "text"; text: string } => Boolean(b && b.type === "text" && typeof b.text === "string"))
      .map((b) => b.text)
      .join("");
  }
  return "";
}

/** List available models from Pi's official `ctx.modelRegistry` in `"provider/id"` format. */
export function listRegistryModels(ctx: PiExtensionContext): Array<{ key: string; label: string; isFastHint: boolean; model: PiModelDescriptor }> {
  const reg = ctx.modelRegistry;
  if (!reg) return [];
  const rawList =
    (typeof reg.getAvailable === "function" ? reg.getAvailable() : undefined) ??
    (typeof reg.getAll === "function" ? reg.getAll() : undefined) ??
    [];

  const out: Array<{ key: string; label: string; isFastHint: boolean; model: PiModelDescriptor }> = [];
  const seen = new Set<string>();
  for (const m of rawList) {
    if (!m || typeof m !== "object") continue;
    const provider = typeof m.provider === "string" ? m.provider : "";
    const id = typeof m.id === "string" ? m.id : "";
    if (!provider || !id) continue;
    const key = `${provider}/${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const isFastHint = /(?:flash|mini|haiku|nano|lite|fast|deepseek-chat|small|turbo|8b|7b|4o-mini)/i.test(id);
    const name = typeof m.name === "string" && m.name && m.name !== id ? ` (${m.name})` : "";
    out.push({ key, label: `${key}${name}`, isFastHint, model: m });
  }

  // Sort fast/cheap sidecar-friendly models first
  out.sort((a, b) => Number(b.isFastHint) - Number(a.isFastHint) || a.key.localeCompare(b.key));
  return out;
}

/** Resolve the configured sidecar model (`provider/id`), falling back cleanly to `ctx.model`. */
export function resolveSidecarModel(ctx: PiExtensionContext, sidecarModelKey?: string): unknown {
  if (sidecarModelKey && ctx.modelRegistry?.find) {
    const slashIdx = sidecarModelKey.indexOf("/");
    if (slashIdx > 0) {
      const provider = sidecarModelKey.slice(0, slashIdx);
      const id = sidecarModelKey.slice(slashIdx + 1);
      const found = ctx.modelRegistry.find(provider, id);
      if (found) return found;
    }
  }
  return ctx.model;
}

export function canCompleteWithRegistry(ctx: PiExtensionContext, explicitModel?: unknown): boolean {
  const reg = ctx.modelRegistry;
  const targetModel = explicitModel ?? ctx.model;
  if (!reg || !targetModel) return false;
  return typeof reg.streamSimple === "function" || typeof reg.complete === "function";
}

export interface RegistryLlmResult {
  text: string;
  usage?: PiUsageRecord;
}

function extractUsageFromResponse(resp: unknown, model: unknown): PiUsageRecord | undefined {
  if (!resp || typeof resp !== "object") return undefined;
  const rawUsage = (resp as { usage?: unknown }).usage;
  if (!rawUsage || typeof rawUsage !== "object") return undefined;
  const rec = { ...(rawUsage as PiUsageRecord) };
  if (model && typeof model === "object") {
    const desc = model as PiModelDescriptor;
    if (!rec.model && typeof desc.id === "string") rec.model = desc.id;
    if (!rec.provider && typeof desc.provider === "string") rec.provider = desc.provider;
  }
  return rec;
}

function finiteNum(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Report out-of-band LLM usage (sidecar / background calls) via Pi SDK's official
 * `pi.appendUsage({ kind, provider, model, usage, note })` contract.
 * Passing a flat usage object without the nested `usage` field corrupts session JSONL
 * and breaks `session.getSessionStats()` (`reading 'input'`).
 */
export function reportOutOfBandUsage(
  pi: PiExtensionAPI | undefined,
  usage: PiUsageRecord | undefined,
  meta?: { kind?: string; note?: string },
): void {
  if (!pi || typeof pi.appendUsage !== "function" || !usage || typeof usage !== "object") return;
  const input = finiteNum(usage.input);
  const output = finiteNum(usage.output);
  const cacheRead = finiteNum(usage.cacheRead);
  const cacheWrite = finiteNum(usage.cacheWrite);
  const totalTokens = finiteNum(usage.totalTokens) || input + output + cacheRead + cacheWrite;
  if (totalTokens <= 0 && input <= 0 && output <= 0) return;

  const rawCost = usage.cost && typeof usage.cost === "object" ? usage.cost : undefined;
  const costInput = finiteNum(rawCost?.input);
  const costOutput = finiteNum(rawCost?.output);
  const costCacheRead = finiteNum(rawCost?.cacheRead);
  const costCacheWrite = finiteNum(rawCost?.cacheWrite);
  const costTotal = finiteNum(rawCost?.total) || costInput + costOutput + costCacheRead + costCacheWrite;

  const provider = typeof usage.provider === "string" && usage.provider.trim() ? usage.provider.trim() : "unknown";
  const model = typeof usage.model === "string" && usage.model.trim() ? usage.model.trim() : "unknown";
  const kind = meta?.kind && meta.kind.trim() ? meta.kind.trim() : "rp_sidecar";

  const record: PiAppendUsageRecord = {
    kind,
    provider,
    model,
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens,
      cost: {
        input: costInput,
        output: costOutput,
        cacheRead: costCacheRead,
        cacheWrite: costCacheWrite,
        total: costTotal,
      },
    },
    ...(meta?.note && meta.note.trim() ? { note: meta.note.trim() } : {}),
  };

  try {
    pi.appendUsage(record);
  } catch {
    // Non-fatal: older host builds may not support appendUsage
  }
}

export async function completeWithRegistryDetailed(
  ctx: PiExtensionContext,
  model: unknown,
  req: RegistryLlmRequest,
): Promise<RegistryLlmResult> {
  const reg = ctx.modelRegistry;
  if (!reg || !model) return { text: "" };

  const context = {
    systemPrompt: req.systemPrompt,
    messages: [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: req.userPrompt }],
        timestamp: Date.now(),
      },
    ],
  };

  const options: Record<string, unknown> = {};
  // Reasoning/thinking models (e.g. deepseek-flash high) count CoT tokens inside `maxTokens`.
  // Enforce a safe >= 4096 floor unless model.contextWindow is explicitly small (< 6000).
  if (typeof req.maxTokens === "number") {
    const cw =
      model && typeof model === "object" && typeof (model as PiModelDescriptor).contextWindow === "number"
        ? (model as PiModelDescriptor).contextWindow!
        : undefined;
    const modelMax =
      model && typeof model === "object" && typeof (model as { maxTokens?: unknown }).maxTokens === "number"
        ? (model as { maxTokens: number }).maxTokens
        : undefined;
    let resolvedMax: number;
    if (cw !== undefined && cw > 0 && cw < 6000) {
      resolvedMax = Math.min(Math.max(req.maxTokens, 256), Math.max(256, Math.floor(cw * 0.5)));
    } else {
      resolvedMax = Math.max(req.maxTokens, 4096);
    }
    if (modelMax !== undefined && modelMax > 0) {
      resolvedMax = Math.min(resolvedMax, modelMax);
    }
    options.maxTokens = resolvedMax;
  }
  const baseSignal = req.signal ?? ctx.signal;
  const timeoutMs = req.timeoutMs ?? 60_000;
  const timeoutSignal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" && timeoutMs > 0
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  const combinedSignal =
    baseSignal && timeoutSignal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([baseSignal, timeoutSignal])
      : baseSignal ?? timeoutSignal;
  if (combinedSignal) options.signal = combinedSignal;

  const attemptCall = async (): Promise<RegistryLlmResult> => {
    let out = "";
    let usage: PiUsageRecord | undefined;
    if (typeof reg.streamSimple === "function") {
      try {
        const stream = reg.streamSimple(model, context, options);
        const finalMsg = await stream.result();
        out = extractTextFromResponse(finalMsg);
        usage = extractUsageFromResponse(finalMsg, model);
      } catch (err) {
        if (combinedSignal?.aborted || typeof reg.complete !== "function") throw err;
      }
    }
    if (!out && typeof reg.complete === "function") {
      const resp = await reg.complete(model, context, options);
      out = extractTextFromResponse(resp);
      usage = extractUsageFromResponse(resp, model) ?? usage;
    }
    return { text: out, usage };
  };

  let res: RegistryLlmResult = { text: "" };
  try {
    res = await attemptCall();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isTransient = !combinedSignal?.aborted && /(?:429|500|502|503|504|rate.?limit|overloaded|econnreset|etimedout)/i.test(msg);
    if (!isTransient) throw err;
    await new Promise((r) => setTimeout(r, 600));
    res = await attemptCall();
  }

  return {
    text: req.stripThinking === false ? res.text : stripThinkingBlocks(res.text),
    usage: res.usage,
  };
}

export async function completeWithRegistry(
  ctx: PiExtensionContext,
  model: unknown,
  req: RegistryLlmRequest,
): Promise<string> {
  const res = await completeWithRegistryDetailed(ctx, model, req);
  return res.text;
}
