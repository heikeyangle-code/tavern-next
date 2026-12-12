/**
 * Official SillyTavern OpenAI / Chat Completion Preset Compiler (v11 — Full Parity).
 *
 * Maps ST Prompt Manager (`prompts[]` + `prompt_order[]` + `injection_position` + `injection_depth`
 * + `injection_order` + `injection_trigger` + `forbid_overrides` + `extensions.regex_scripts`
 * + `prompt_post_processing` + utility/format templates + full sampling/reasoning config)
 * into pi-rp-engine's Three-Zone KV-Cache Architecture with ZERO prefix invalidation:
 *  - Prompts ordered BEFORE `chatHistory` (and relative `injection_position === 0`) -> Zone 1 (Frozen Prefix)
 *  - Prompts with `injection_position === 1` (`@D` depth > 0) -> Anchor-Frozen Zone 2 depth injection
 *  - Prompts ordered AFTER `chatHistory` OR `depth === 0` -> Zone 3 (Transient Tail, official role+order sort)
 *  - Trailing `role: "assistant"` prompt placed after `chatHistory` -> auto-detected Assistant Prefill
 *  - `injection_trigger` respected (`normal` vs `continue`/`impersonate`/`swipe`/`regenerate`/`quiet`)
 *  - `extensions.regex_scripts` (Regex Preset Binder) compiled safely into display + prompt channels
 *  - All official utility & format templates (`wi_format`, `scenario_format`, `personality_format`,
 *    `new_chat_prompt`, `new_group_chat_prompt`, `group_nudge_prompt`, `continue_nudge_prompt`,
 *    `continue_prefill`, `continue_postfix`, `impersonation_prompt`, `send_if_empty`, `names_behavior`).
 */

import * as crypto from "node:crypto";
import type { CompiledPreset, CompiledPresetPrompt, CompiledRegexRule } from "../types.js";
import { isFrontendRegexScript, parseStRegexString, sanitizeFrontendShell } from "./sanitizer.js";
import { isSafeRegexPattern } from "./lore-compiler.js";

const MARKER_IDENTIFIERS = new Set([
  "worldInfoBefore",
  "personaDescription",
  "charDescription",
  "charPersonality",
  "scenario",
  "worldInfoAfter",
  "dialogueExamples",
  "chatHistory",
]);

/** Official SillyTavern same-depth role precedence: User -> Assistant -> System (top to bottom). */
const ST_ROLE_ORDER: Record<"user" | "assistant" | "system", number> = {
  user: 0,
  assistant: 1,
  system: 2,
};

/** SillyTavern sampling parameters that are not universally supported across LLM providers. */
const NON_UNIVERSAL_SAMPLING_FIELDS: Array<{ key: string; label: string }> = [
  { key: "top_k", label: "top_k" },
  { key: "top_a", label: "top_a" },
  { key: "min_p", label: "min_p" },
  { key: "typical_p", label: "typical_p" },
  { key: "tfs", label: "tfs" },
  { key: "rep_pen", label: "rep_pen" },
  { key: "repetition_penalty", label: "repetition_penalty" },
  { key: "frequency_penalty", label: "frequency_penalty" },
  { key: "presence_penalty", label: "presence_penalty" },
  { key: "mirostat_mode", label: "mirostat_mode" },
  { key: "mirostat_tau", label: "mirostat_tau" },
  { key: "mirostat_eta", label: "mirostat_eta" },
  { key: "smoothing_factor", label: "smoothing_factor" },
  { key: "xtc_threshold", label: "xtc_threshold" },
  { key: "xtc_probability", label: "xtc_probability" },
  { key: "dry_multiplier", label: "dry_multiplier" },
];

function normalizeRole(raw: unknown): "system" | "user" | "assistant" {
  if (raw === "user" || raw === "assistant" || raw === "system") return raw;
  return "system";
}

function optNum(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function optStr(val: unknown): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function parseTriggers(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    .map((t) => t.trim().toLowerCase());
  return list.length > 0 ? list : undefined;
}

/** Check whether a CompiledPresetPrompt should fire for the given SillyTavern generation trigger. */
export function promptMatchesTrigger(prompt: CompiledPresetPrompt, trigger: "normal" | "continue" | "impersonate" | "swipe" | "regenerate" | "quiet" = "normal"): boolean {
  if (!prompt.triggers || prompt.triggers.length === 0) return true;
  return prompt.triggers.includes(trigger);
}

function parsePresetRegexScripts(
  rawJson: Record<string, unknown>,
  warnings: string[],
): { displayRegexRules: CompiledRegexRule[]; promptRegexRules: CompiledRegexRule[]; stripped: number } {
  const displayRegexRules: CompiledRegexRule[] = [];
  const promptRegexRules: CompiledRegexRule[] = [];
  let stripped = 0;

  const ext = rawJson.extensions && typeof rawJson.extensions === "object" && !Array.isArray(rawJson.extensions)
    ? (rawJson.extensions as Record<string, unknown>)
    : null;
  const rawScripts = ext && Array.isArray(ext.regex_scripts) ? ext.regex_scripts : [];

  for (const item of rawScripts) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.disabled === true) continue;
    if (isFrontendRegexScript(rec)) {
      stripped++;
      continue;
    }

    const placements = Array.isArray(rec.placement)
      ? rec.placement.filter((p): p is number => typeof p === "number")
      : [2];
    const promptOnly = Boolean(rec.promptOnly);
    const markdownOnly = Boolean(rec.markdownOnly);
    const rawFind = typeof rec.findRegex === "string" ? rec.findRegex : "";
    const replaceString = typeof rec.replaceString === "string" ? rec.replaceString : "";
    const parsedRe = parseStRegexString(rawFind);

    if (parsedRe && isSafeRegexPattern(parsedRe.pattern)) {
      const subRaw = typeof rec.substituteRegex === "number" ? rec.substituteRegex : 0;
      const substituteRegex: 0 | 1 | 2 = subRaw === 1 ? 1 : subRaw === 2 ? 2 : 0;
      const trimStrings = Array.isArray(rec.trimStrings)
        ? rec.trimStrings.filter((s): s is string => typeof s === "string")
        : [];
      const compiledRule: CompiledRegexRule = {
        name: typeof rec.scriptName === "string" && rec.scriptName.trim() ? rec.scriptName.trim() : "preset-regex",
        pattern: parsedRe.pattern,
        flags: parsedRe.flags,
        replacement: replaceString,
        placements,
        trimStrings,
        substituteRegex,
        markdownOnly,
        promptOnly,
        minDepth: typeof rec.minDepth === "number" ? rec.minDepth : undefined,
        maxDepth: typeof rec.maxDepth === "number" ? rec.maxDepth : undefined,
      };
      if (promptOnly || placements.includes(1) || placements.includes(5)) {
        promptRegexRules.push(compiledRule);
      }
      if (!promptOnly && (placements.length === 0 || placements.includes(2))) {
        displayRegexRules.push(compiledRule);
      }
    } else if (rawFind) {
      warnings.push(`跳过预设中不安全的正则脚本「${typeof rec.scriptName === "string" ? rec.scriptName : rawFind.slice(0, 24)}」`);
    }
  }

  return { displayRegexRules, promptRegexRules, stripped };
}

export function compileSillyTavernPreset(
  rawJson: Record<string, unknown>,
  options: { name?: string; rawPassthrough?: boolean } = {},
): CompiledPreset {
  const warnings: string[] = [];
  const rawPrompts = Array.isArray(rawJson.prompts)
    ? rawJson.prompts.filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
    : [];

  const byId = new Map<string, Record<string, unknown>>();
  for (const p of rawPrompts) {
    const id = typeof p.identifier === "string" ? p.identifier : "";
    if (id) byId.set(id, p);
  }

  // Resolve effective prompt_order: prefer character_id 100001 (active dummy), then 100000 (default), then last.
  const rawOrderGroups = Array.isArray(rawJson.prompt_order)
    ? rawJson.prompt_order.filter((g): g is Record<string, unknown> => Boolean(g && typeof g === "object"))
    : [];

  const chosenGroup =
    rawOrderGroups.find((g) => g.character_id === 100001) ??
    rawOrderGroups.find((g) => g.character_id === 100000) ??
    rawOrderGroups[rawOrderGroups.length - 1];

  const orderedEntries: Array<{ identifier: string; enabled: boolean }> = [];
  if (chosenGroup && Array.isArray(chosenGroup.order)) {
    for (const item of chosenGroup.order) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const id = typeof rec.identifier === "string" ? rec.identifier : "";
        if (id) {
          const promptObj = byId.get(id);
          const enabled =
            typeof rec.enabled === "boolean"
              ? rec.enabled
              : typeof promptObj?.enabled === "boolean"
                ? promptObj.enabled
                : true;
          orderedEntries.push({ identifier: id, enabled });
        }
      }
    }
  } else {
    for (const p of rawPrompts) {
      const id = typeof p.identifier === "string" ? p.identifier : "";
      if (id) {
        orderedEntries.push({
          identifier: id,
          enabled: typeof p.enabled === "boolean" ? p.enabled : true,
        });
      }
    }
  }

  const zone1Prompts: CompiledPresetPrompt[] = [];
  const zone3Prompts: CompiledPresetPrompt[] = [];
  const skippedMarkerOrder: string[] = [];
  let seenChatHistory = false;
  let strippedCount = 0;
  let inferredAssistantPrefill: string | undefined;

  orderedEntries.forEach((entry, idx) => {
    if (entry.identifier === "chatHistory") {
      seenChatHistory = true;
      skippedMarkerOrder.push(entry.identifier);
      return;
    }
    if (!entry.enabled) return;

    const promptObj = byId.get(entry.identifier);
    if (!promptObj) return;
    if (promptObj.marker === true || MARKER_IDENTIFIERS.has(entry.identifier)) {
      skippedMarkerOrder.push(entry.identifier);
      return;
    }

    const rawContent = typeof promptObj.content === "string" ? promptObj.content : "";
    if (!rawContent.trim()) return;

    const { cleaned, stripped } = sanitizeFrontendShell(
      rawContent,
      `preset:${entry.identifier}`,
      options.rawPassthrough,
    );
    strippedCount += stripped.length;
    if (!cleaned.trim()) return;

    const role = normalizeRole(promptObj.role);
    const injPos = typeof promptObj.injection_position === "number" ? promptObj.injection_position : 0;
    const injDepth = typeof promptObj.injection_depth === "number" ? promptObj.injection_depth : 0;
    const injOrder = typeof promptObj.injection_order === "number" ? promptObj.injection_order : idx;
    const triggers = parseTriggers(promptObj.injection_trigger);
    const forbidOverrides = promptObj.forbid_overrides === true ? true : undefined;

    const isJailbreakOrTail =
      injPos === 1 ||
      seenChatHistory ||
      entry.identifier === "jailbreak";

    // Official ST pattern: an enabled `role: "assistant"` prompt placed at the very end (after chatHistory or @D=0)
    // acts as an Assistant Prefill when no explicit `assistant_prefill` field is set.
    const isTrailingAssistantPrefill =
      role === "assistant" &&
      isJailbreakOrTail &&
      (injPos === 0 || injDepth === 0) &&
      (!triggers || triggers.includes("normal"));

    if (isTrailingAssistantPrefill && !rawJson.assistant_prefill && !rawJson.prefill) {
      inferredAssistantPrefill = inferredAssistantPrefill
        ? `${inferredAssistantPrefill}\n${cleaned}`
        : cleaned;
      return;
    }

    const compiled: CompiledPresetPrompt = {
      identifier: entry.identifier,
      name: typeof promptObj.name === "string" ? promptObj.name : entry.identifier,
      role,
      content: cleaned,
      zone: isJailbreakOrTail ? "zone3" : "zone1",
      depth: injPos === 1 ? injDepth : 0,
      order: injOrder,
      isDepthInjection: injPos === 1 && injDepth > 0 ? true : undefined,
      triggers,
      forbidOverrides,
    };

    if (compiled.zone === "zone1") {
      zone1Prompts.push(compiled);
    } else {
      zone3Prompts.push(compiled);
    }
  });

  // Parse bundled Regex Preset Binder scripts (`extensions.regex_scripts`)
  const regexBundle = parsePresetRegexScripts(rawJson, warnings);
  strippedCount += regexBundle.stripped;

  // Preserve relative markerOrder hints in warnings when ST Prompt Manager markers are skipped
  if (skippedMarkerOrder.length > 0) {
    warnings.push(`markerOrder: 已按三区架构接管 ST 标记位 (${skippedMarkerOrder.join(" -> ")})`);
  }

  // Record sampling fields not universally supported across all LLM providers
  const nonUniversalSampling: string[] = [];
  for (const { key, label } of NON_UNIVERSAL_SAMPLING_FIELDS) {
    const val = optNum(rawJson[key]);
    if (val !== undefined && val !== 0) {
      nonUniversalSampling.push(`${label}=${val}`);
    }
  }
  if (nonUniversalSampling.length > 0) {
    warnings.push(`部分采样参数并非所有模型提供商通用 (${nonUniversalSampling.join(", ")})`);
  }

  // Zone 3 prompts sorted by depth descending, then official ST role precedence (user -> assistant -> system), then order asc
  zone3Prompts.sort(
    (a, b) =>
      b.depth - a.depth ||
      ST_ROLE_ORDER[a.role] - ST_ROLE_ORDER[b.role] ||
      a.order - b.order,
  );

  const explicitName =
    options.name?.trim() ||
    (typeof rawJson.name === "string" && rawJson.name.trim()) ||
    "";
  const presetName = explicitName || "Imported Preset";

  const slugFromName = explicitName
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const id =
    slugFromName ||
    `preset-${crypto.createHash("sha1").update(JSON.stringify(rawJson)).digest("hex").slice(0, 8)}`;

  let stopRaw: unknown = rawJson.custom_stopping_strings ?? rawJson.stop_strings ?? rawJson.stop;
  if (typeof stopRaw === "string" && stopRaw.trim().startsWith("[")) {
    try {
      stopRaw = JSON.parse(stopRaw);
    } catch {
      stopRaw = undefined;
    }
  }
  const stopStrings = Array.isArray(stopRaw)
    ? stopRaw.filter((s): s is string => typeof s === "string" && s.length > 0)
    : undefined;

  return {
    id,
    name: presetName,
    zone1Prompts,
    zone3Prompts,
    utilityPrompts: {
      newChat: optStr(rawJson.new_chat_prompt),
      newGroupChat: optStr(rawJson.new_group_chat_prompt),
      newExampleChat: optStr(rawJson.new_example_chat_prompt),
      groupNudge: optStr(rawJson.group_nudge_prompt),
      continueNudge: optStr(rawJson.continue_nudge_prompt),
      continuePrefill: typeof rawJson.continue_prefill === "boolean" ? rawJson.continue_prefill : undefined,
      continuePostfix: typeof rawJson.continue_postfix === "string" ? rawJson.continue_postfix : undefined,
      impersonation: optStr(rawJson.impersonation_prompt),
      sendIfEmpty: optStr(rawJson.send_if_empty),
      wiFormat: optStr(rawJson.wi_format),
      scenarioFormat: optStr(rawJson.scenario_format),
      personalityFormat: optStr(rawJson.personality_format),
      namesBehavior: optNum(rawJson.names_behavior),
    },
    sampling: {
      temperature: optNum(rawJson.temperature),
      topP: optNum(rawJson.top_p),
      topK: optNum(rawJson.top_k),
      minP: optNum(rawJson.min_p),
      frequencyPenalty: optNum(rawJson.frequency_penalty),
      presencePenalty: optNum(rawJson.presence_penalty),
      repetitionPenalty: optNum(rawJson.repetition_penalty) ?? optNum(rawJson.rep_pen),
      maxTokens: optNum(rawJson.openai_max_tokens) ?? optNum(rawJson.max_tokens) ?? optNum(rawJson.max_length),
      maxContext: optNum(rawJson.openai_max_context) ?? optNum(rawJson.max_context),
      seed: (() => {
        const s = optNum(rawJson.seed);
        return s !== undefined && s >= 0 ? Math.trunc(s) : undefined;
      })(),
      reasoningEffort: optStr(rawJson.reasoning_effort),
      showThoughts: typeof rawJson.show_thoughts === "boolean" ? rawJson.show_thoughts : undefined,
      stopStrings: stopStrings && stopStrings.length > 0 ? stopStrings : undefined,
    },
    postProcessing: (() => {
      const ppp = typeof rawJson.prompt_post_processing === "string" && rawJson.prompt_post_processing.trim()
        ? rawJson.prompt_post_processing.trim().toLowerCase()
        : undefined;
      const squash =
        rawJson.squash_system_messages === true ||
        rawJson.squash_prompts === true ||
        (ppp !== undefined && /^(?:merge|merge_tools|semi|semi_tools|strict|strict_tools|single)$/.test(ppp));
      const prefillRaw =
        typeof rawJson.assistant_prefill === "string" && rawJson.assistant_prefill.trim()
          ? rawJson.assistant_prefill
          : typeof rawJson.prefill === "string" && rawJson.prefill.trim()
            ? rawJson.prefill
            : inferredAssistantPrefill;
      if (!squash && !ppp && !prefillRaw) return undefined;
      return {
        squashPrompts: squash || undefined,
        promptPostProcessing: ppp,
        assistantPrefill: prefillRaw,
      };
    })(),
    displayRegexRules: regexBundle.displayRegexRules.length > 0 ? regexBundle.displayRegexRules : undefined,
    promptRegexRules: regexBundle.promptRegexRules.length > 0 ? regexBundle.promptRegexRules : undefined,
    strippedCount,
    warnings,
  };
}
