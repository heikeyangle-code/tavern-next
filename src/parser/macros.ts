/**
 * Official SillyTavern & CCV3 Macro evaluator & variable extractor (v10 Stateful + Conditionals).
 *
 * Full parity with SillyTavern `macros.js`:
 *  - {{char}} / <BOT>, {{user}} / <USER>, {{persona}}, {{group}}, {{charIfNotGroup}}
 *  - {{// comment}}, {{trim}}, {{newline}}, {{space}}
 *  - {{random::a::b}} AND legacy {{random:a,b,c}}
 *  - {{pick::a::b}} AND legacy {{pick:a,b,c}} (stable deterministic choice!)
 *  - {{roll:XdY+Z}} / {{roll::XdY}} / {{roll:d20}}
 *  - {{time}} / {{date}} / {{isotime}} / {{isodate}} / {{weekday}} / {{idle_duration}}
 *  - {{lastUserMessage}} / {{lastCharMessage}} / {{outlet::name}}
 *  - {{getvar::k}} / {{getglobalvar::k}} (resolved from L1 state + live session vars)
 *  - {{setvar::k::v}} / {{addvar::k::n}} / {{incvar::k}} / {{decvar::k}} / {{flushvar::k}}
 *    (v10: actually executed in order on a working var map while stripping raw syntax!)
 *  - {{if cond}}...{{else}}...{{/if}} conditional blocks (==, !=, >=, <=, >, <, truthy checks)
 */

import * as crypto from "node:crypto";

export interface MacroContext {
  charName: string;
  userName: string;
  personaDescription?: string;
  groupMembers?: string[];
  vars?: Record<string, number | string | boolean>;
  /** When true, mutations from setvar/addvar/incvar/decvar/flushvar are written back to `ctx.vars`. */
  mutateVars?: boolean;
  outlets?: Record<string, string>;
  worldTime?: string;
  worldDate?: string;
  idleDuration?: string;
  lastUserMessage?: string;
  lastCharMessage?: string;
  deterministicSeed?: number;
}

export interface StatefulMacroResult {
  text: string;
  vars: Record<string, number | string | boolean>;
  mutatedVars: Record<string, number | string | boolean>;
  flushedVars: string[];
}

function fnv1aHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededIndex(seed: number, len: number): number {
  const x = Math.sin(seed * 9301 + 49297) * 233280;
  const frac = x - Math.floor(x);
  return Math.floor(frac * len);
}

/** Roll XdY(+/-Z) or shorthand dY using crypto.randomInt (or deterministic seed for tests). */
export function evalRollMacro(expr: string, seed?: number): number {
  const m = /^\s*(\d*)\s*d\s*(\d+)\s*(?:([+-])\s*(\d+))?\s*$/i.exec(expr);
  if (!m) return 0;
  const count = Math.min(Math.max(m[1] ? parseInt(m[1], 10) : 1, 1), 100);
  const sides = Math.min(Math.max(parseInt(m[2]!, 10), 2), 10000);
  const sign = m[3] === "-" ? -1 : 1;
  const mod = m[4] ? parseInt(m[4], 10) * sign : 0;
  let total = 0;
  for (let i = 0; i < count; i++) {
    total += seed !== undefined ? seededIndex(seed + i, sides) + 1 : crypto.randomInt(1, sides + 1);
  }
  return total + mod;
}

function parseScalar(raw: string): number | string | boolean {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

/** Extract {{setvar::k::v}} / {{getvar::k}} / {{addvar::k::n}} / {{incvar::k}} variable references. */
export function extractMacroVariables(text: string): Array<{ key: string; initialValue: number | string | boolean }> {
  const map = new Map<string, number | string | boolean>();
  const setRe = /\{\{(?:setvar|setglobalvar)::([^:}]+)::([^}]*)\}\}/gi;
  let m: RegExpExecArray | null;
  while ((m = setRe.exec(text)) !== null) {
    const key = m[1]!.trim();
    const rawVal = m[2]!.trim();
    if (!key) continue;
    map.set(key, parseScalar(rawVal));
  }
  const addRe = /\{\{(?:addvar|addglobalvar|incvar|incglobalvar|decvar|decglobalvar)::([^:}]+)(?:::([^}]*))?\}\}/gi;
  while ((m = addRe.exec(text)) !== null) {
    const key = m[1]!.trim();
    if (key && !map.has(key)) map.set(key, 0);
  }
  const getRe = /\{\{(?:getvar|getglobalvar)::([^}]+)\}\}/gi;
  while ((m = getRe.exec(text)) !== null) {
    const key = m[1]!.trim();
    if (key && !map.has(key)) map.set(key, "");
  }
  return Array.from(map.entries()).map(([key, initialValue]) => ({ key, initialValue }));
}

function splitMacroOptions(body: string, isDoubleColon: boolean): string[] {
  if (isDoubleColon || body.includes("::")) {
    return body.split("::").map((s) => s.trim());
  }
  // Legacy SillyTavern comma-separated options with \, escape
  return body
    .split(/(?<!\\),/)
    .map((s) => s.replace(/\\,/g, ",").trim());
}

function resolveConditionOperand(token: string, vars: Record<string, number | string | boolean>): number | string | boolean {
  const trimmed = token.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  if (Object.prototype.hasOwnProperty.call(vars, trimmed)) {
    return vars[trimmed]!;
  }
  return parseScalar(trimmed);
}

function evaluateIfCondition(rawCond: string, vars: Record<string, number | string | boolean>): boolean {
  const cond = rawCond.trim();
  if (!cond) return false;
  const cmpMatch = /^(.+?)\s*(==|!=|>=|<=|>|<)\s*(.+)$/.exec(cond);
  if (cmpMatch) {
    const left = resolveConditionOperand(cmpMatch[1]!, vars);
    const op = cmpMatch[2]!;
    const right = resolveConditionOperand(cmpMatch[3]!, vars);
    const lNum = typeof left === "number" ? left : Number(left);
    const rNum = typeof right === "number" ? right : Number(right);
    const bothNum = Number.isFinite(lNum) && Number.isFinite(rNum) && String(left).trim() !== "" && String(right).trim() !== "";
    switch (op) {
      case "==":
        return bothNum ? lNum === rNum : String(left) === String(right);
      case "!=":
        return bothNum ? lNum !== rNum : String(left) !== String(right);
      case ">=":
        return bothNum ? lNum >= rNum : String(left) >= String(right);
      case "<=":
        return bothNum ? lNum <= rNum : String(left) <= String(right);
      case ">":
        return bothNum ? lNum > rNum : String(left) > String(right);
      case "<":
        return bothNum ? lNum < rNum : String(left) < String(right);
    }
  }
  const negated = cond.startsWith("!");
  const val = resolveConditionOperand(negated ? cond.slice(1) : cond, vars);
  const truthy = Boolean(val) && val !== "0" && val !== "false" && val !== "";
  return negated ? !truthy : truthy;
}

/**
 * Stateful SillyTavern & CCV3 macro evaluator.
 * Executes `setvar`/`addvar`/`incvar`/`decvar`/`flushvar` in document order on a working var map,
 * evaluates `{{if ...}}...{{else}}...{{/if}}` conditionals, and returns both rendered text and
 * mutated/flushed variable records so callers can optionally persist them to L1 state.
 */
export function evaluateMacrosStateful(text: string, ctx: MacroContext): StatefulMacroResult {
  const workingVars: Record<string, number | string | boolean> = { ...(ctx.vars ?? {}) };
  const mutatedVars: Record<string, number | string | boolean> = {};
  const flushedVars: string[] = [];

  if (!text) {
    return { text, vars: workingVars, mutatedVars, flushedVars };
  }

  let out = text;
  const groupList = ctx.groupMembers && ctx.groupMembers.length > 1 ? ctx.groupMembers.join(", ") : ctx.charName;
  let choiceCounter = 0;
  let rollCounter = 0;

  // 3-pass inner-to-outer resolution for nested macros & conditionals
  for (let pass = 0; pass < 3; pass++) {
    const before = out;

    // 1. Strip macro comments {{// ...}}
    out = out.replace(/\{\{\/\/[\s\S]*?\}\}/g, () => "");

    // 2. Canonical identity & group macros (callback replacements prevent $& / $1 injection)
    out = out.replace(/\{\{char\}\}|<BOT>/gi, () => ctx.charName);
    out = out.replace(/\{\{user\}\}|<USER>/gi, () => ctx.userName);
    out = out.replace(/\{\{persona\}\}/gi, () => ctx.personaDescription ?? "");
    out = out.replace(/\{\{group\}\}|\{\{charIfNotGroup\}\}/gi, () => groupList);

    // 3. Formatting helpers
    out = out.replace(/\{\{newline\}\}/gi, () => "\n");
    out = out.replace(/\{\{space\}\}/gi, () => " ");

    // 4. World clock & recent message macros (default to "" so raw template syntax never leaks to LLM)
    out = out.replace(/\{\{(?:time|isotime)\}\}/gi, () => ctx.worldTime ?? "");
    out = out.replace(/\{\{(?:date|isodate|weekday)\}\}/gi, () => ctx.worldDate ?? "");
    out = out.replace(/\{\{idle_duration\}\}/gi, () => ctx.idleDuration ?? "");
    out = out.replace(/\{\{lastUserMessage\}\}/gi, () => ctx.lastUserMessage ?? "");
    out = out.replace(/\{\{lastCharMessage\}\}/gi, () => ctx.lastCharMessage ?? "");

    // 5. {{outlet::name}} (World Info position=7 outlets)
    out = out.replace(/\{\{outlet::([^{}]+)\}\}/gi, (_m, rawName: string) => {
      const key = rawName.trim();
      return ctx.outlets?.[key] ?? "";
    });

    // 6. {{random::a::b}} / {{random:a,b,c}}
    out = out.replace(/\{\{random(::|:)([^{}]+)\}\}/gi, (_m, sep: string, body: string) => {
      const options = splitMacroOptions(body, sep === "::");
      if (options.length === 0) return "";
      const idx =
        ctx.deterministicSeed !== undefined
          ? seededIndex(ctx.deterministicSeed + choiceCounter++, options.length)
          : crypto.randomInt(0, options.length);
      return options[idx] ?? options[0]!;
    });

    // 7. {{pick::a::b}} / {{pick:a,b,c}} — stable deterministic pick (SillyTavern official behavior!)
    out = out.replace(/\{\{pick(::|:)([^{}]+)\}\}/gi, (_m, sep: string, body: string) => {
      const options = splitMacroOptions(body, sep === "::");
      if (options.length === 0) return "";
      const seed = ctx.deterministicSeed !== undefined ? ctx.deterministicSeed : fnv1aHash(`${ctx.charName}:${ctx.userName}:${body}`);
      return options[seed % options.length] ?? options[0]!;
    });

    // 8. {{roll:1d20+3}} / {{roll::1d20}} / {{roll:d20}}
    out = out.replace(/\{\{roll::?([^{}]+)\}\}/gi, (_m, expr: string) => {
      const seed = ctx.deterministicSeed !== undefined ? ctx.deterministicSeed + 100 + rollCounter++ : undefined;
      return String(evalRollMacro(expr, seed));
    });

    // 9. Sequential variable operations: setvar/addvar/incvar/decvar/flushvar + getvar in document order!
    out = out.replace(
      /\{\{(setvar|setglobalvar|addvar|addglobalvar|incvar|incglobalvar|decvar|decglobalvar|flushvar|flushglobalvar|getvar|getglobalvar)::([^{}]*)\}\}/gi,
      (_m, rawOp: string, rawBody: string) => {
        const op = rawOp.toLowerCase();
        if (op === "getvar" || op === "getglobalvar") {
          const key = rawBody.trim();
          const val = workingVars[key];
          return val !== undefined ? String(val) : "";
        }
        if (op === "setvar" || op === "setglobalvar") {
          const sepIdx = rawBody.indexOf("::");
          if (sepIdx > 0) {
            const key = rawBody.slice(0, sepIdx).trim();
            const val = parseScalar(rawBody.slice(sepIdx + 2).trim());
            if (key) {
              workingVars[key] = val;
              mutatedVars[key] = val;
            }
          }
          return "";
        }
        if (op === "addvar" || op === "addglobalvar") {
          const sepIdx = rawBody.indexOf("::");
          if (sepIdx > 0) {
            const key = rawBody.slice(0, sepIdx).trim();
            const deltaRaw = rawBody.slice(sepIdx + 2).trim();
            const deltaNum = Number(deltaRaw);
            if (key) {
              const prev = workingVars[key];
              if (Number.isFinite(deltaNum) && (prev === undefined || typeof prev === "number" || /^-?\d+(?:\.\d+)?$/.test(String(prev)))) {
                const next = (prev === undefined ? 0 : Number(prev)) + deltaNum;
                workingVars[key] = next;
                mutatedVars[key] = next;
              } else {
                const next = `${prev ?? ""}${deltaRaw}`;
                workingVars[key] = next;
                mutatedVars[key] = next;
              }
            }
          }
          return "";
        }
        if (op === "incvar" || op === "incglobalvar" || op === "decvar" || op === "decglobalvar") {
          const key = rawBody.trim();
          if (key) {
            const delta = op.startsWith("inc") ? 1 : -1;
            const prev = Number(workingVars[key] ?? 0);
            const next = (Number.isFinite(prev) ? prev : 0) + delta;
            workingVars[key] = next;
            mutatedVars[key] = next;
          }
          return "";
        }
        if (op === "flushvar" || op === "flushglobalvar") {
          const key = rawBody.trim();
          if (key) {
            delete workingVars[key];
            delete mutatedVars[key];
            if (!flushedVars.includes(key)) flushedVars.push(key);
          }
          return "";
        }
        return "";
      },
    );

    // 10. Conditional blocks: {{if cond}}...{{else}}...{{/if}} (innermost first)
    out = out.replace(
      /\{\{if\s+([^{}]+)\}\}((?:(?!\{\{if\b)[\s\S])*?)(?:\{\{else\}\}((?:(?!\{\{if\b)[\s\S])*?))?\{\{\/if\}\}/gi,
      (_m, cond: string, truthyBranch: string, falsyBranch?: string) => {
        return evaluateIfCondition(cond, workingVars) ? truthyBranch : (falsyBranch ?? "");
      },
    );

    // 11. {{trim}} — removes surrounding whitespace/newlines around the token (official ST behavior)
    out = out.replace(/[ \t\r\n]*\{\{trim\}\}[ \t\r\n]*/gi, () => "");

    if (out === before || !out.includes("{{")) break;
  }

  if (ctx.mutateVars && ctx.vars) {
    for (const key of flushedVars) delete ctx.vars[key];
    for (const [k, v] of Object.entries(mutatedVars)) ctx.vars[k] = v;
  }

  return { text: out, vars: workingVars, mutatedVars, flushedVars };
}

/** Evaluate SillyTavern & CCV3 macros cleanly without ever leaking template syntax. */
export function evaluateMacros(text: string, ctx: MacroContext): string {
  return evaluateMacrosStateful(text, ctx).text;
}
