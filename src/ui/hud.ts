/**
 * Mobile-First Context-Adaptive Minimal & Full HUD renderer (v11 — Zero-Clutter Redesign).
 *
 * Uses Pi's official `ctx.ui.setStatus` and `ctx.ui.setWidget`:
 *  - Display-column aware clamping (`<= 44` cols) so 36–48 col mobile screens never clip awkwardly.
 *  - Zero redundant badges (eliminates duplicate `⚔R{n}` and default `节奏:均衡` clutter).
 *  - Context-adaptive visibility: only surfaces active, scene-relevant signals (urgent due commitments,
 *    high-heat faction alerts, active encounters/conditions/rolls, present-NPC CFSM/stats, clocks).
 *  - Clean 3-band hierarchy: Scene Header -> Active Situation -> Character & World State.
 */

import type {
  CompiledCard,
  ContextXRaySnapshot,
  PacingMode,
  PiExtensionContext,
  SessionRpState,
} from "../types.js";
import { evaluateActiveStorylets } from "../context/zone-builder.js";
import { isNonCharacterEntity } from "../engine/entity-hygiene.js";
import {
  createLinesComponent,
  displayWidth,
  renderProgressBar,
  renderSmartStatBar,
  styleBold,
  styleDim,
  styleFg,
  truncateDisplayLine,
} from "./renderers.js";

const MOBILE_MAX_COLS = 44;
const MAX_MOBILE_FULL_LINES = 8;

const PACING_LABEL: Record<PacingMode, string> = {
  relaxed: "舒缓",
  balanced: "均衡",
  dramatic: "紧张",
};

type StateWithSidecarStatus = SessionRpState & {
  lastSidecarStatus?: { ok: boolean; error?: string };
};

function getSidecarFailed(state: SessionRpState): boolean {
  const status = (state as StateWithSidecarStatus).lastSidecarStatus;
  return Boolean(status && !status.ok);
}

function clampSeg(text: string, maxCols: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return truncateDisplayLine(clean, maxCols);
}

function formatHudActorName(actor: string, state: SessionRpState, card: CompiledCard | null): string {
  if (actor === "player") return clampSeg(state.currentPersona.name, 10);
  if (card && actor === card.identity.name && card.identity.nickname) {
    return clampSeg(card.identity.nickname, 10);
  }
  let clean = actor.replace(/\s+/g, " ").trim();
  if (displayWidth(clean) > 12) {
    // Strip version suffixes and subtitles (e.g. "关东 Redemption：风雪长歌 v3.0" -> "关东 Redemption")
    const stripped = clean
      .replace(/\s*v\d+(?:\.\d+)*$/i, "")
      .split(/[：:·—–|/]/)[0]!
      .trim();
    if (stripped) clean = stripped;
  }
  return clampSeg(clean, 10);
}

export function formatRpStatusLine(
  state: SessionRpState,
  _card: CompiledCard | null,
  _xray?: ContextXRaySnapshot | null,
): string {
  const sep = " · ";
  const sepW = displayWidth(sep);

  const turnSeg = `T${state.turn}`;
  const sidecarFailSeg = getSidecarFailed(state) ? "⚠同步" : null;

  // Priority-ordered scene segments (session title already shows card name)
  const optionalSegs: string[] = [];
  if (state.encounter) optionalSegs.push(`⚔R${state.encounter.round}`);
  if (state.currentPersona.disguise?.active && state.currentPersona.disguise.coverName) {
    optionalSegs.push(`🎭${clampSeg(state.currentPersona.disguise.coverName, 8)}`);
  }
  if (state.location) optionalSegs.push(clampSeg(state.location, 16));
  if (state.worldTimeLabel) optionalSegs.push(clampSeg(state.worldTimeLabel, 12));
  else if (state.era) optionalSegs.push(clampSeg(state.era, 12));

  const condCount = Object.keys(state.conditions).length;
  if (condCount > 0) optionalSegs.push(`⚡${condCount}`);

  const dueCommits = Array.from(state.commitments.values()).filter(
    (c) => c.status === "active" && c.dueTurn !== undefined && c.dueTurn <= state.turn + 1,
  ).length;
  if (dueCommits > 0) optionalSegs.push(`⏰${dueCommits}`);

  const hotFactions = Object.values(state.factions).filter((f) => f.heat >= 4).length;
  if (hotFactions > 0) optionalSegs.push(`🔥${hotFactions}`);

  const activeFlags = Object.values(state.flags).filter(Boolean).length;
  if (activeFlags > 0) optionalSegs.push(`🚩${activeFlags}`);

  const openHooks = Array.from(state.foresights.values()).filter((h) => h.status === "open").length;
  if (openHooks > 0) optionalSegs.push(`伏笔:${openHooks}`);

  const tailSegs = [turnSeg, ...(sidecarFailSeg ? [sidecarFailSeg] : [])];
  const prefix = "◆ ";
  const tailWidth = tailSegs.reduce((acc, s, idx) => acc + (idx > 0 ? sepW : 0) + displayWidth(s), 0);
  let usedWidth = displayWidth(prefix) + tailWidth;

  const chosenLeading: string[] = [];
  for (const seg of optionalSegs) {
    if (!seg) continue;
    const needed = sepW + displayWidth(seg);
    if (usedWidth + needed <= MOBILE_MAX_COLS) {
      chosenLeading.push(seg);
      usedWidth += needed;
    }
  }

  const line = `${prefix}${[...chosenLeading, ...tailSegs].join(sep)}`;
  return displayWidth(line) <= MOBILE_MAX_COLS ? line : truncateDisplayLine(line, MOBILE_MAX_COLS);
}

function formatBoundedStat(
  state: SessionRpState,
  actor: string,
  key: string,
  value: number | string | boolean,
): string {
  const bounds = state.statBounds[actor]?.[key];
  if (typeof value === "number" && bounds) {
    const bar = renderSmartStatBar(value, bounds.min, bounds.max, 5);
    if (bar) return `${key} ${bar}`;
  }
  return `${key}:${String(value)}`;
}

export function buildHudRawLines(
  state: SessionRpState,
  card: CompiledCard | null,
  xray?: ContextXRaySnapshot | null,
): string[] {
  const lines: string[] = [];

  // === Band 1: Scene Header ===
  const headerSegments = [state.era, state.worldTimeLabel, `T${state.turn}`].filter(Boolean);
  lines.push(`╭─ ◆ ${headerSegments.join(" · ")}`);

  const locPart = state.location ? `📍${state.location}` : null;
  const npcPart = state.presentNpcs.length > 0 ? `在场:${state.presentNpcs.join("、")}` : null;
  if (locPart && npcPart) {
    const combined = `│ ${locPart} · ${npcPart}`;
    if (displayWidth(combined) <= MOBILE_MAX_COLS) {
      lines.push(combined);
    } else {
      lines.push(`│ ${locPart}`);
      lines.push(`│ ${npcPart}`);
    }
  } else if (locPart) {
    lines.push(`│ ${locPart}`);
  } else if (npcPart) {
    lines.push(`│ ${npcPart}`);
  }

  // Only emit meta line when at least one non-default / noteworthy tag is active (no redundant ⚔R or 节奏:均衡 noise!)
  const openHooks = Array.from(state.foresights.values()).filter((h) => h.status === "open").length;
  const activeDisguise = state.currentPersona.disguise?.active ? state.currentPersona.disguise : null;
  const metaParts = [
    getSidecarFailed(state) ? "⚠同步" : null,
    activeDisguise ? `🎭${activeDisguise.coverName}(${state.currentPersona.name})` : null,
    xray && xray.blindSpotCount > 0 ? `🔒盲区:${xray.blindSpotCount}` : null,
    state.pacingMode !== "balanced" ? `节奏:${PACING_LABEL[state.pacingMode]}` : null,
    openHooks > 0 ? `伏笔:${openHooks}` : null,
    state.memoryBooks.size > 0 ? `记忆书:${state.memoryBooks.size}` : null,
    state.activeCharacters.length > 1 ? `共演:${state.activeCharacters.length}卡` : null,
    state.innerMonologue ? "💭内心戏" : null,
  ].filter(Boolean);
  if (metaParts.length > 0) {
    lines.push(`│ ${metaParts.join(" · ")}`);
  }

  // === Band 2: Active Situation (highest gameplay salience) ===
  if (state.encounter) {
    lines.push(`│ ⚔ 遭遇  R${state.encounter.round} ${state.encounter.title}${state.encounter.stakes ? ` · ${state.encounter.stakes}` : ""}`);
  }

  if (state.sceneObjective) {
    lines.push(`│ 🎯 目标  ${state.sceneObjective}`);
  }

  // Recent dice roll result (shown for current/last turn)
  if (state.lastRoll && state.turn - state.lastRoll.turn <= 1) {
    const r = state.lastRoll;
    const validDc = typeof r.dc === "number" && Number.isFinite(r.dc);
    const badge =
      r.critical === "nat_max"
        ? "大成功★"
        : r.critical === "nat_min"
          ? "大失败✖"
          : (r as { outcomeTier?: string }).outcomeTier === "partial_success"
            ? "代价成功◐"
            : validDc && r.success === true
              ? "成功✓"
              : validDc && r.success === false
                ? "失败✗"
                : "";
    lines.push(`│ 🎲 检定  ${r.expression} → ${r.total}${validDc ? `/DC${r.dc}` : ""}${badge ? ` · ${badge}` : ""}`);
  }

  // Active timed/persistent Conditions (Buff/Debuff)
  const condList = Object.values(state.conditions);
  if (condList.length > 0) {
    const condText = condList
      .slice(0, 4)
      .map((c) => `${c.actorId === "player" ? state.currentPersona.name : c.actorId}:${c.label}${c.remainingTurns !== null ? `(${c.remainingTurns}轮)` : ""}`)
      .join(" · ");
    lines.push(`│ ⚡ 效果  ${condText}${condList.length > 4 ? ` (+${condList.length - 4})` : ""}`);
  }

  // Urgent Commitments (due now or next turn)
  const dueCommitments = Array.from(state.commitments.values()).filter(
    (c) => c.status === "active" && c.dueTurn !== undefined && c.dueTurn <= state.turn + 1,
  );
  if (dueCommitments.length > 0) {
    const cText = dueCommitments
      .slice(0, 2)
      .map((c) => `${c.target}:${clampSeg(c.promise, 14)}(T${c.dueTurn})`)
      .join(" · ");
    lines.push(`│ ⏰ 约定  ${cText}`);
  }

  // High-Heat Factions (heat >= 4)
  const hotFactions = Object.values(state.factions)
    .filter((f) => f.heat >= 4)
    .sort((a, b) => b.heat - a.heat);
  if (hotFactions.length > 0) {
    const fText = hotFactions
      .slice(0, 2)
      .map((f) => `${f.name} 警觉${f.heat}/6(${f.stance})`)
      .join(" · ");
    lines.push(`│ 🔥 局势  ${fText}`);
  }

  // Triggered Storylets
  const liveStorylets = evaluateActiveStorylets(state);
  if (liveStorylets.length > 0) {
    lines.push(`│ 🃏 剧情  ${liveStorylets.slice(0, 2).map((s) => s.title).join(" · ")}`);
  }

  // === Band 3: Actors & World State ===
  const presentSet = new Set(state.presentNpcs.map((n) => n.toLowerCase()));
  const rankActor = (actor: string): number => {
    if (actor === "player") return 1;
    if (presentSet.has(actor.toLowerCase())) return 0;
    return 2;
  };

  // CFSM states (prioritize present NPCs, skip non-character world/card titles when real actors exist)
  const cfsmSnippets: string[] = [];
  const rawCfsmEntries = Object.entries(state.cfsmStates);
  const filteredCfsmEntries = rawCfsmEntries.filter(([actor]) => {
    if (actor === "player" || presentSet.has(actor.toLowerCase())) return true;
    if (card && actor === card.identity.name && ((state.archetype === "rpg-sandbox" || state.archetype === "epic-saga" || state.archetype === "ensemble") || isNonCharacterEntity(actor))) {
      return false;
    }
    return true;
  });
  const cfsmEntries = (filteredCfsmEntries.length > 0 ? filteredCfsmEntries : rawCfsmEntries).sort(
    ([a], [b]) => rankActor(a) - rankActor(b),
  );
  for (const [actor, axes] of cfsmEntries) {
    const pairs = Object.entries(axes)
      .slice(0, 3)
      .map(([axis, rec]) => `${axis}:${rec.state}`);
    if (pairs.length > 0) {
      const displayActor = formatHudActorName(actor, state, card);
      cfsmSnippets.push(`${displayActor}〔${pairs.join(" · ")}〕`);
    }
  }
  if (cfsmSnippets.length > 0) {
    lines.push(`│ 心态  ${cfsmSnippets.slice(0, 2).join("  ")}`);
  }

  // Stats (bipolar-aware & actor-grouped, present NPCs + player prioritized)
  const statSnippets: string[] = [];
  const statEntries = Object.entries(state.stats).sort(([a], [b]) => rankActor(a) - rankActor(b));
  for (const [actor, stats] of statEntries) {
    const pairs = Object.entries(stats)
      .slice(0, 4)
      .map(([k, v]) => formatBoundedStat(state, actor, k, v));
    if (pairs.length > 0) {
      const displayActor = formatHudActorName(actor, state, card);
      statSnippets.push(`${displayActor}〔${pairs.join(" · ")}〕`);
    }
  }
  if (statSnippets.length > 0) {
    lines.push(`│ 数值  ${statSnippets.slice(0, 2).join("  ")}`);
  }

  // Inventory highlight
  const invPairs: string[] = [];
  for (const [actor, bag] of Object.entries(state.inventory)) {
    for (const [item, qty] of Object.entries(bag)) {
      invPairs.push(actor === "player" ? `${item}×${qty}` : `${actor}:${item}×${qty}`);
    }
  }
  if (invPairs.length > 0) {
    const shown = invPairs.slice(0, 4).join(" · ");
    const extra = invPairs.length > 4 ? ` (+${invPairs.length - 4})` : "";
    lines.push(`│ 物品  ${shown}${extra}`);
  }

  // Active Clocks
  const activeClocks = Object.values(state.clocks).filter((c) => !c.completed);
  if (activeClocks.length > 0) {
    lines.push(
      `│ 时钟  ${activeClocks
        .slice(0, 3)
        .map((c) => `${c.label} ${renderProgressBar(c.value, c.max, 6)} ${c.value}/${c.max}`)
        .join("  ")}`,
    );
  }

  // Active Flags (only shown when non-empty)
  const activeFlagNames = Object.entries(state.flags).filter(([, v]) => Boolean(v)).map(([k]) => k);
  if (activeFlagNames.length > 0) {
    lines.push(`│ 🚩 标记  ${activeFlagNames.slice(0, 5).join(" · ")}${activeFlagNames.length > 5 ? ` (+${activeFlagNames.length - 5})` : ""}`);
  }

  // Narrative Health alert (only shown when genuine repetition or stagnation is detected)
  if (xray && ((xray.repetitionScore ?? 0) >= 0.42 || (xray.stagnantTurns ?? 0) >= 4)) {
    const alerts: string[] = [];
    if ((xray.repetitionScore ?? 0) >= 0.42) {
      alerts.push(`复读率 ${Math.round((xray.repetitionScore ?? 0) * 100)}%`);
    }
    if ((xray.stagnantTurns ?? 0) >= 4) {
      alerts.push(`连续 ${xray.stagnantTurns} 轮无进展`);
    }
    lines.push(`│ ⚠ 叙事  ${alerts.join(" · ")}`);
  }

  if (state.notes.length > 0) {
    lines.push(
      `│ 导演  ${state.notes
        .slice(0, 2)
        .map((n) => `${n.text.slice(0, 20)}${n.remainingTurns !== null ? ` (${n.remainingTurns}轮)` : ""}`)
        .join(" / ")}`,
    );
  }

  lines.push("╰──────────────────────");
  return lines;
}

export function renderRpHud(
  ctx: PiExtensionContext,
  state: SessionRpState,
  card: CompiledCard | null,
  xray?: ContextXRaySnapshot | null,
): void {
  if (!ctx?.ui || ctx.hasUI === false) return;

  if (!state.active || state.hudMode === "off") {
    clearRpHud(ctx);
    return;
  }

  ctx.ui.setStatus("rp", formatRpStatusLine(state, card, xray));

  if (state.hudMode === "full") {
    const rawLines = buildHudRawLines(state, card, xray);

    // Official Pi SDK: component factory in TUI mode (dynamic terminal width + theme styling),
    // width-clamped string[] in RPC / mobile / test mode (JSON-RPC serializable, strictly <= 44 cols).
    if (ctx.mode === "tui") {
      ctx.ui.setWidget(
        "rp-hud",
        (_tui, theme) =>
          createLinesComponent((width) =>
            rawLines.map((line, idx) => {
              const clamped = truncateDisplayLine(line, Math.max(24, width - 1));
              if (idx === 0) return styleBold(theme, styleFg(theme, "accent", clamped));
              if (idx === rawLines.length - 1) return styleDim(theme, clamped);
              return clamped;
            }),
          ),
        { placement: "aboveEditor" },
      );
    } else {
      let mobileLines = rawLines;
      if (rawLines.length > MAX_MOBILE_FULL_LINES) {
        const footer = rawLines[rawLines.length - 1]!;
        const keptBody = rawLines.slice(0, MAX_MOBILE_FULL_LINES - 2);
        const hiddenCount = rawLines.length - keptBody.length - 1;
        mobileLines = [...keptBody, `│ … 其余 ${hiddenCount} 项（点「世界面板」查看）`, footer];
      }
      const mobileClamped = mobileLines.map((l) => truncateDisplayLine(l, MOBILE_MAX_COLS));
      ctx.ui.setWidget("rp-hud", mobileClamped, { placement: "aboveEditor" });
    }
  } else {
    ctx.ui.setWidget("rp-hud", undefined);
  }
}

export function clearRpHud(ctx: PiExtensionContext): void {
  if (!ctx?.ui || ctx.hasUI === false) return;
  try {
    ctx.ui.setStatus("rp", undefined);
    ctx.ui.setWidget("rp-hud", undefined);
  } catch {
    // Ignore in headless/test environments
  }
}
