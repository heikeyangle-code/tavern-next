import test from "node:test";
import assert from "node:assert/strict";
import { compileCharacterCard, exportCardToCcv3Json } from "../src/parser/card-compiler.js";
import { compileLoreBook } from "../src/parser/lore-compiler.js";
import { recallCardKnowledge } from "../src/parser/card-knowledge.js";
import { recallLoreWithGraphPpr } from "../src/memory/graph-ppr.js";
import { buildEntityRegistry } from "../src/memory/entity-registry.js";
import { recallHistory } from "../src/memory/history-recall.js";
import { createInitialRpState, applyRpTx } from "../src/engine/state-replay.js";
import { parseAndValidateInlineDelta } from "../src/engine/inline-delta.js";
import { evaluateCausalCascades } from "../src/engine/causal-bus.js";
import { selectFactionPressures } from "../src/engine/world-sim.js";
import { buildEpistemicProjection, classifySceneRegister } from "../src/context/epistemic-projection.js";
import { buildZone1FrozenPrefix, buildZone3TransientTail } from "../src/context/zone-builder.js";

test("v8-1: P0 state integrity (stat no double-add, bond key parity, faction cooldown, hidden history isolation)", () => {
  const st = createInitialRpState();
  st.active = true;
  st.turn = 10;
  st.presentNpcs = ["林清雪"];

  applyRpTx(st, { kind: "stat_patch", actorId: "林清雪", key: "信任", op: "set", value: 50, reason: "init" });
  const statDelta = parseAndValidateInlineDelta("stat: 林清雪.信任 +5", st);
  for (const tx of statDelta.txs) applyRpTx(st, tx);
  assert.equal(st.stats["林清雪"]?.["信任"], 55, "stat +5 on 50 must equal 55, not 105");

  applyRpTx(st, {
    kind: "pair_bond_upsert",
    bond: { id: "林清雪::苏晚晴", actorA: "林清雪", actorB: "苏晚晴", stance: "旧友", tension: 40, note: "同窗十年", updatedTurn: 10 },
  });
  const bondDelta = parseAndValidateInlineDelta("bond: 林清雪<->苏晚晴 | 信任加深 | +10", st);
  for (const tx of bondDelta.txs) applyRpTx(st, tx);
  const bond = Object.values(st.pairBonds)[0];
  assert.equal(bond?.tension, 50, "bond +10 on 40 must equal 50");
  assert.equal(bond?.note, "同窗十年", "bond note must be preserved");

  // Faction pressure fires at T10 and again after 3-turn cooldown (T13)
  applyRpTx(st, {
    kind: "faction_upsert",
    faction: { name: "北镇抚司", standing: -70, heat: 5, stance: "敌对", note: "通缉令", updatedTurn: 10 },
  });
  assert.equal(selectFactionPressures(st).length, 1);
  st.turn = 13;
  assert.equal(selectFactionPressures(st).length, 1);

  // History recall respects hiddenEntryIds
  const branch = [
    { id: "e1", type: "message", message: { role: "user", content: "测试" } },
    { id: "e2", type: "message", message: { role: "assistant", content: "秘密口令是紫金葫芦。" } },
    { id: "e3", type: "message", message: { role: "user", content: "继续" } },
    { id: "e4", type: "message", message: { role: "assistant", content: "风雪渐停。" } },
  ];
  st.hiddenEntryIds.add("e2");
  const hist = recallHistory({ branch, query: "紫金葫芦", hiddenEntryIds: st.hiddenEntryIds });
  assert.ok(!JSON.stringify(hist.result).includes("秘密口令"), "Hidden floor must not leak into history recall");
});

test("v8-2: CRLF lossless giant card, homonym disambiguation, Chinese pronoun salience, delay_until_recursion & CCV3 export", () => {
  const filler = "北境驿站与盐路风物记录。\r\n".repeat(1600);
  const desc =
    `# 第一卷：总纲\r\n\r\n主角林清雪（绰号「霜剑」）。尾句_START_OK。\r\n\r\n` +
    filler +
    `\r\n## 苏晚晴\r\n\r\n白鹿书院史官苏晚晴。\r\n\r\n` +
    `## 人物：林霜（北门药铺学徒）\r\n\r\n药童林霜擅长辨认毒草。END_LIN1。\r\n\r\n` +
    `## 人物：林霜（锦衣卫百户·代号「霜刃」）\r\n\r\n北镇抚司武官林霜追查私盐。END_LIN2。\r\n\r\n` +
    `# 终卷：密档\r\n\r\n第四枚玄铁鱼符沉在青石暗格。END_FINAL_OK。`;

  const card = compileCharacterCard(
    { spec: "chara_card_v3", spec_version: "3.0", data: { name: "林清雪", description: desc, first_mes: "雪夜。" } },
    "v3",
  );
  const ki = card.knowledgeIndex!;
  const allText = ki.passages.map((p) => p.text).join("\n");
  assert.ok(allText.includes("尾句_START_OK"), "Start chapter tail preserved on CRLF");
  assert.ok(allText.includes("END_FINAL_OK"), "Final chapter tail preserved on CRLF");

  const reg = buildEntityRegistry({ card });
  const pron = reg.expandQueryForRecall("我问她名单在哪里", {
    messages: [{ role: "assistant", content: "苏晚晴转身走向书架。" }],
  });
  assert.ok(pron.salienceResolved.includes("苏晚晴"), "Chinese pronoun without spaces must resolve salient entity");

  const homRes = recallCardKnowledge({
    knowledgeIndex: ki,
    queryText: "城北药铺学徒林霜擅长什么",
    registry: reg,
    tokenBudget: 2400,
    maxPassages: 4,
    isManual: true,
  });
  const homText = homRes.passages.map((p) => `${p.chapterPath}\n${p.text}`).join("\n");
  assert.ok(homText.includes("毒草"), "Target homonym hit");
  assert.ok(!homText.includes("北镇抚司"), "Conflicting homonym sibling suppressed");

  const book = compileLoreBook({
    entries: [
      { id: "d1", comment: "二跳条目", keys: ["霜剑"], delay_until_recursion: true, content: "仅二跳", enabled: true },
      { id: "ex1", comment: "装饰器", keys: ["私盐"], content: "@@exclude_keys 官府\n正文内容", enabled: true },
    ],
  });
  const st = createInitialRpState();
  st.active = true;
  st.turn = 5;
  const loreRes = recallLoreWithGraphPpr({ entries: book.entries, state: st, recentText: "霜剑", tokenBudget: 4000, registry: reg });
  assert.ok(!loreRes.selected.some((e) => e.id === "d1"), "delay_until_recursion must not fire on direct hop-0 key");

  const ccv3 = exportCardToCcv3Json(null, { ...card, loreBook: book }) as any;
  const exOut = ccv3.data.character_book.entries.find((e: any) => e.id === "ex1");
  assert.ok(String(exOut.content).includes("@@exclude_keys"), "CCV3 export preserves @@ decorators");
  assert.equal(typeof exOut.position, "string", "CCV3 export uses string position");
});

test("v8-3: Epistemic Projection (PCView vs DirectorView), Causal Bus & Persona v2 disguise/secrets", () => {
  const st = createInitialRpState();
  st.active = true;
  st.turn = 6;
  st.location = "客栈";
  st.presentNpcs = ["林清雪"];
  st.currentPersona = {
    id: "p_v2",
    name: "陆行舟",
    description: "表面是行脚商，实为前朝暗探",
    aliases: ["阿舟"],
    disguise: { active: true, coverName: "周掌柜", coverIdentity: "江南茶商", seenThroughBy: [] },
    secrets: ["腰间藏着密诏"],
  };
  applyRpTx(st, {
    kind: "fact_add",
    fact: { id: "f_secret", statement: "林清雪暗中勾结北镇抚司", entities: ["林清雪"], witnessIds: ["林清雪"], validFromTurn: 3, validUntilTurn: null },
  });
  applyRpTx(st, {
    kind: "fact_add",
    fact: { id: "f_pub", statement: "城门已落锁", entities: ["城门"], witnessIds: "public", validFromTurn: 4, validUntilTurn: null },
  });
  applyRpTx(st, {
    kind: "faction_upsert",
    faction: { name: "北镇抚司", standing: -60, heat: 5, stance: "追捕", updatedTurn: 6 },
  });

  const card = compileCharacterCard({ spec: "chara_card_v2", data: { name: "林清雪", description: "长史", first_mes: "坐。" } }, "v2");
  const pcView = buildEpistemicProjection({ state: st, card, mode: "pc" });
  const dirView = buildEpistemicProjection({ state: st, card, mode: "director" });

  assert.ok(!JSON.stringify(pcView).includes("暗中勾结北镇抚司"), "PCView physically withholds non-witnessed secrets");
  assert.ok(JSON.stringify(dirView).includes("暗中勾结北镇抚司"), "DirectorView retains full fabula");

  const reg = classifySceneRegister(st, "她冷冷盯着你，刀锋出鞘三寸");
  assert.ok(["tactical_crisis", "court_intrigue", "investigation", "intimate_banter", "exploration"].includes(reg));

  // Causal Bus: heat >= 5 auto-arms faction entanglement storylet
  const derived = evaluateCausalCascades({
    tx: { kind: "faction_upsert", faction: { name: "北镇抚司", standing: -60, heat: 5, stance: "追捕", updatedTurn: 6 } },
    prevLocation: "客栈",
    state: st,
  });
  assert.ok(derived.some((t) => t.kind === "storylet_upsert"), "Causal bus auto-arms faction heat >= 5 storylet");

  // Zone 3 renders Persona v2 disguise & dynamic RP_DELTA keys for rpg-sandbox
  const z1 = buildZone1FrozenPrefix({ card, initialPersona: st.currentPersona, inlineDeltaEnabled: true, archetype: "rpg-sandbox" });
  assert.ok(z1.includes("stat:") && z1.includes("inv:") && z1.includes("phys:"), "RPG archetype includes stat/inv/phys");
  const z3 = buildZone3TransientTail({ card, state: st, recalledLore: [], recentText: "客栈" });
  assert.ok(z3.includes("<rp_persona_disguise>") && z3.includes("周掌柜"), "Zone 3 injects active Persona v2 disguise");
});

test("v8-4: Salience Director MMR diversity, clue: shorthand, broken-commitment ripple & encounter condition projection", async () => {
  const { selectSalientDramaBeats } = await import("../src/context/salience-director.js");
  const { formatEncounterFrame } = await import("../src/engine/world-sim.js");

  const st = createInitialRpState();
  st.active = true;
  st.turn = 12;
  st.location = "寒鸦关";
  st.presentNpcs = ["林清雪"];
  st.sceneTension = 8;

  // 4 consequence echoes + 1 dice crit + 1 full clock -> MMR maxPerSource=2 guarantees dice crit & clock both make Top-4
  const res = selectSalientDramaBeats({
    candidates: [
      { id: "e1", source: "consequence", entities: ["林清雪"], urgency: 7, renderedLine: "echo1" },
      { id: "e2", source: "consequence", entities: ["林清雪"], urgency: 7, renderedLine: "echo2" },
      { id: "e3", source: "consequence", entities: ["林清雪"], urgency: 7, renderedLine: "echo3" },
      { id: "e4", source: "consequence", entities: ["林清雪"], urgency: 7, renderedLine: "echo4" },
      { id: "d1", source: "dice_crit", entities: [], urgency: 10, renderedLine: "crit_hit" },
      { id: "c1", source: "clock", entities: [], urgency: 9.5, renderedLine: "clock_full" },
    ],
    state: st,
    register: "tactical_crisis",
    recentText: "寒鸦关",
    maxBeats: 4,
    maxPerSource: 2,
  });
  assert.ok(res.beats.includes("crit_hit"), "Dice crit must not be starved by consequence echoes");
  assert.ok(res.beats.includes("clock_full"), "Full clock must not be starved");
  assert.equal(res.beats.filter((b) => b.startsWith("echo")).length, 2, "MMR caps per-source to 2");

  // clue: shorthand in inline-delta
  const clueDelta = parseAndValidateInlineDelta("clue: 账本缺页有朱砂指纹 | 指向北镇抚司", st);
  assert.equal(clueDelta.txs.length, 1);
  assert.equal(clueDelta.txs[0]!.kind, "fact_add");

  // Broken commitment full causal ripple
  const brokenDerived = evaluateCausalCascades({
    tx: {
      kind: "commitment_upsert",
      commitment: { id: "cm1", actor: "主角", target: "林清雪", promise: "子时交出账本", createdTurn: 5, status: "broken" },
    },
    prevLocation: "寒鸦关",
    state: st,
  });
  assert.ok(brokenDerived.some((t) => t.kind === "consequence_upsert"), "Broken commitment spawns consequence echo");
  assert.ok(brokenDerived.some((t) => t.kind === "belief_update"), "Broken commitment spawns betrayed belief");

  // Physical condition projection into encounter frame
  applyRpTx(st, {
    kind: "condition_upsert",
    condition: { id: "c_bleed", actorId: "林清雪", label: "左臂负伤", remainingTurns: 3, appliedTurn: 12 },
  });
  const encText = formatEncounterFrame(
    { title: "城门突围", stakes: "守住密信", round: 2, combatants: [{ name: "林清雪", position: "城楼" }], startedTurn: 11 },
    st.conditions,
  );
  assert.ok(encText && encText.includes("左臂负伤"), "Encounter frame projects active mechanical conditions");
});

// ---------------------------------------------------------------------------
// v8.3: DCNaN fix, HUD actor-name clamping, & 14-capsule mobile IA hygiene
// ---------------------------------------------------------------------------
import { rollDiceCheck } from "../src/engine/dice.js";
import { buildHudRawLines } from "../src/ui/hud.js";
import { RP_SHORTCUT_LIST } from "../src/ui/shortcuts.js";

test("v8.3: DCNaN fix — NaN dc is sanitized in dice engine and legacy HUD/replay rendering", () => {
  const res = rollDiceCheck({ expression: "2d20kl1", dc: Number.NaN });
  assert.equal(res.dc, undefined);
  assert.equal(res.success, undefined);

  const valid = rollDiceCheck({ expression: "1d20+20", dc: 15 });
  assert.equal(valid.dc, 15);
  assert.equal(valid.success, true);

  const st = createInitialRpState();
  st.active = true;
  st.turn = 38;
  st.presentNpcs = ["老蔡"];
  st.lastRoll = {
    turn: 38,
    expression: "2d20kl1",
    rolls: [15, 19],
    keptRolls: [15],
    modifier: 0,
    total: 15,
    dc: Number.NaN,
    success: false,
    critical: null,
    source: "manual",
  };
  st.cfsmStates["关东 Redemption：风雪长歌 v3.0"] = {
    关系: { actorId: "关东 Redemption：风雪长歌 v3.0", axis: "关系", state: "陌生", updatedTurn: 38 },
    位置: { actorId: "关东 Redemption：风雪长歌 v3.0", axis: "位置", state: "山腰", updatedTurn: 38 },
  };
  st.cfsmStates["老蔡"] = {
    态度: { actorId: "老蔡", axis: "态度", state: "警惕", updatedTurn: 38 },
  };

  const hudLines = buildHudRawLines(st, null, null);
  const joined = hudLines.join("\n");
  assert.ok(!joined.includes("DCNaN"), `HUD must never render DCNaN, got:\n${joined}`);
  assert.ok(!joined.includes("失败✗"), `HUD must not render false failure for NaN DC, got:\n${joined}`);
  const cfsmLine = hudLines.find((l: string) => l.includes("心态")) ?? "";
  assert.ok(cfsmLine.includes("老蔡〔态度:警惕〕"), `Present NPC should be prioritized first in CFSM HUD, got: ${cfsmLine}`);
  assert.ok(!cfsmLine.includes("风雪长歌 v3.0"), `Long card subtitle/version must be stripped in HUD, got: ${cfsmLine}`);
});

test("v8.3: 14-capsule mobile IA has unique keys and direct bindings for 行动建议 / 掷骰推演 / 记忆设定 / 世界面板 / 换卡书签", () => {
  assert.equal(RP_SHORTCUT_LIST.length, 14);
  const keys = new Set(RP_SHORTCUT_LIST.map((s) => s.key));
  assert.equal(keys.size, 14, "All 14 shortcut keys must be unique");
  assert.ok(keys.has("alt+a"), "alt+a 行动建议");
  assert.ok(keys.has("alt+d"), "alt+d 掷骰/推演");
  assert.ok(keys.has("alt+x"), "alt+x 记忆设定");
  assert.ok(keys.has("alt+m"), "alt+m 世界面板");
  assert.ok(keys.has("alt+r"), "alt+r 换卡/书签");
});

// ---------------------------------------------------------------------------
// v8.4: Sleep-Time Memory Consolidator deterministic freshness & ID guard
// ---------------------------------------------------------------------------
import type { RpTxEntry } from "../src/types.js";
import { parseConsolidationResponse, applyConsolidationPlan } from "../src/memory/consolidator.js";

test("v8.4: Sleep-Time Memory Consolidator enforces deterministic freshness, rejects fake IDs & applies reversible cleanups", () => {
  const st = createInitialRpState();
  st.active = true;
  st.turn = 45;
  st.facts.set("f_old", {
    id: "f_old",
    statement: "老蔡对主角充满戒心",
    validFromTurn: 5,
    validUntilTurn: null,
    witnessIds: "public",
    entities: ["老蔡"],
  });
  st.facts.set("f_new", {
    id: "f_new",
    statement: "老蔡在雨夜救下主角并结为同盟",
    validFromTurn: 38,
    validUntilTurn: null,
    witnessIds: "public",
    entities: ["老蔡"],
  });
  st.foresights.set("h_1", {
    id: "h_1",
    summary: "码头那包土的秘密",
    status: "open",
    plantedTurn: 10,
    triggerHint: "再次提起那包土",
    entities: ["老蔡"],
  });

  const rawJson = JSON.stringify({
    supersededFacts: [
      { factId: "f_old", supersededById: "f_new", reason: "第38轮已结盟" },
      { factId: "f_new", supersededById: "f_old", reason: "bad reverse" },
      { factId: "f_fake_999", reason: "hallucinated" },
    ],
    paidOffHooks: [
      { hookId: "h_1", reason: "第40轮已揭晓" },
      { hookId: "h_nonexistent", reason: "fake" },
    ],
    contradictions: [
      { summary: "时间线核对提醒", involvedIds: ["f_old", "f_new"] },
    ],
  });

  const plan = parseConsolidationResponse(rawJson, st);
  assert.equal(plan.supersededFacts.length, 1);
  assert.equal(plan.supersededFacts[0]!.factId, "f_old");
  assert.equal(plan.paidOffHooks.length, 1);
  assert.equal(plan.paidOffHooks[0]!.hookId, "h_1");
  assert.equal(plan.contradictions.length, 1);

  const committed: RpTxEntry[] = [];
  const applied = applyConsolidationPlan(plan, st, (tx) => committed.push(tx));
  assert.equal(applied.invalidatedFacts, 1);
  assert.equal(applied.resolvedHooks, 1);
  assert.equal(committed.length, 2);
  assert.equal(committed[0]!.kind, "fact_invalidate");
  assert.equal(committed[1]!.kind, "foresight_upsert");
});

// ---------------------------------------------------------------------------
// v8.5: Dramatic Irony Canonization (Interlude -> blind-spot fact)
import { formatEpistemicProjection } from "../src/context/epistemic-projection.js";
// ---------------------------------------------------------------------------
test("v8.5: Dramatic Irony Canonization isolates interlude secret from PCView while keeping it visible in DirectorView", () => {
  const st = createInitialRpState();
  st.active = true;
  st.turn = 20;
  st.presentNpcs = ["老蔡"];
  st.facts.set("fact_interlude_1", {
    id: "fact_interlude_1",
    statement: "码头管事深夜把密信藏进了城隍庙供桌夹层",
    entities: ["码头管事"],
    validFromTurn: 20,
    validUntilTurn: null,
    ingestedAtTurn: 20,
    witnessIds: ["码头管事"],
  });

  const miniCard = compileCharacterCard({ spec: "chara_card_v2", data: { name: "测试卡", description: "测试" } }, "v2");
  const pcText = formatEpistemicProjection(buildEpistemicProjection({ state: st, card: miniCard, mode: "pc", recentText: "城隍庙" }));
  const dirText = formatEpistemicProjection(buildEpistemicProjection({ state: st, card: miniCard, mode: "director", recentText: "城隍庙" }));
  assert.ok(!pcText.includes("密信"), "PCView must NOT leak off-screen interlude secret");
  assert.ok(dirText.includes("密信"), "DirectorView MUST retain canonized interlude secret");
});

// ---------------------------------------------------------------------------
// v9.0: Full closed-loop audit regressions (P0 + P1 end-to-end verification)
// ---------------------------------------------------------------------------
import { attachZone3ToMessages } from "../src/context/zone-builder.js";
import { buildConsolidationPrompt } from "../src/memory/consolidator.js";

test("v9.0-1: readerOnly interlude is unconditionally stripped from IC messages even with empty hide sets", () => {
  const msgs = [
    { role: "user", content: "我走向码头" },
    {
      role: "custom",
      customType: "rp:event",
      content: "【幕后秘密】反派把密信藏在供桌下",
      timestamp: 1700000000000,
      details: { kind: "interlude", readerOnly: true },
    },
    { role: "assistant", content: "雨越下越大。" },
  ];
  const out = attachZone3ToMessages(msgs as any, "<zone3/>", new Set(), new Set());
  assert.ok(!out.some((m) => String(m.content).includes("供桌下")), "readerOnly interlude must NEVER leak into IC messages");
});

test("v9.0-2: causal-bus stat_patch(add) uses post-patch total, physical_patch normal clears condition & commitment fulfilled ripples", () => {
  const st = createInitialRpState();
  st.active = true;
  st.turn = 10;
  st.sceneTension = 6;
  st.cfsmDefs["老蔡"] = {
    好感: { axis: "好感", initial: "中立", states: ["敌对", "戒备", "中立", "信任", "挚友"], transitions: { 敌对: ["戒备"], 戒备: ["敌对", "中立"], 中立: ["戒备", "信任"], 信任: ["中立", "挚友"], 挚友: ["信任"] } },
  };
  st.cfsmStates["老蔡"] = {
    好感: { actorId: "老蔡", axis: "好感", state: "中立", updatedTurn: 5 },
  };
  st.statBounds["老蔡"] = { 好感: { min: 0, max: 100 } };
  st.stats["老蔡"] = { 好感: 65 };

  // Apply stat_patch op:"add" +5 -> total 80 (80% -> should advance toward 信任, NOT regress to 敌对!)
  const addTx: RpTxEntry = { kind: "stat_patch", actorId: "老蔡", key: "好感", op: "add", value: 5 };
  applyRpTx(st, addTx);
  const derivedStat = evaluateCausalCascades({ state: st, prevLocation: "", tx: addTx });
  const cfsmTx = derivedStat.find((t) => t.kind === "cfsm_transition");
  assert.ok(cfsmTx && cfsmTx.kind === "cfsm_transition", "Expected CFSM advance on 80/100");
  assert.equal(cfsmTx.to, "信任", `Should advance 中立->信任 on 80/100, got ${cfsmTx.to}`);

  // Physical injury creates canonical condition ID and normal clears it
  const hurtTx: RpTxEntry = { kind: "physical_patch", snapshot: { actorId: "player", condition: "左臂重伤", updatedTurn: 10 } };
  applyRpTx(st, hurtTx);
  const hurtDerived = evaluateCausalCascades({ state: st, prevLocation: "", tx: hurtTx });
  for (const d of hurtDerived) applyRpTx(st, d);
  assert.ok(st.conditions["player::左臂重伤"], "Expected canonical player::左臂重伤 condition");

  const healTx: RpTxEntry = { kind: "physical_patch", snapshot: { actorId: "player", condition: "正常", updatedTurn: 11 } };
  applyRpTx(st, healTx);
  const healDerived = evaluateCausalCascades({ state: st, prevLocation: "", tx: healTx });
  for (const d of healDerived) applyRpTx(st, d);
  assert.equal(st.conditions["player::左臂重伤"], undefined, "Healing to 正常 must clear phys condition");

  // Commitment fulfilled reduces sceneTension
  const fulfillTx: RpTxEntry = {
    kind: "commitment_upsert",
    commitment: {
      id: "cmt_1",
      actor: "player",
      target: "老蔡",
      promise: "送回密信",
      createdTurn: 8,
      status: "fulfilled",
    },
  };
  applyRpTx(st, fulfillTx);
  const fulfillDerived = evaluateCausalCascades({ state: st, prevLocation: "", tx: fulfillTx });
  assert.ok(fulfillDerived.some((t) => t.kind === "tension_set" && t.value === 5), "Fulfilled commitment should lower sceneTension by 1");
});

test("v9.0-3: persona_set detects voiceStyle edit, 1-turn condition survives same-turn clock_tick, location_set clears spatialNotes & consolidator keeps newest 40 facts", () => {
  const st = createInitialRpState();
  st.active = true;
  st.turn = 5;
  st.location = "老码头";
  st.spatialNotes = "墙角有偷听孔";

  // 1. Mid-session voiceStyle edit marks personaChangedMidSession = true
  applyRpTx(st, {
    kind: "persona_set",
    persona: { ...st.currentPersona, voiceStyle: "冷峻寡言，惜字如金" },
  });
  assert.equal(st.personaChangedMidSession, true, "Editing voiceStyle must trigger Zone 3 active persona injection");

  // 2. 1-turn inline-delta condition (appliedTurn = turn+1) survives same-turn clock_tick
  applyRpTx(st, {
    kind: "condition_upsert",
    condition: { id: "player::眩晕", actorId: "player", label: "眩晕", remainingTurns: 1, appliedTurn: st.turn + 1 },
  });
  applyRpTx(st, { kind: "clock_tick", beatDelta: 1 });
  assert.ok(st.conditions["player::眩晕"], "1-turn condition must survive same-turn clock_tick");
  assert.equal(st.conditions["player::眩晕"]!.remainingTurns, 1);

  // 3. Moving to a new location clears stale spatialNotes
  applyRpTx(st, { kind: "location_set", location: "城隍庙", presentNpcs: [] });
  assert.equal(st.spatialNotes, "", "Moving to a new location must clear stale spatialNotes");

  // 4. Consolidator prompt keeps the 40 NEWEST facts (not oldest)
  st.turn = 60;
  for (let i = 1; i <= 50; i++) {
    st.facts.set(`f_${i}`, {
      id: `f_${i}`,
      statement: `事件序号_${i}`,
      validFromTurn: i,
      validUntilTurn: null,
      witnessIds: "public",
      entities: [],
    });
  }
  const { userPrompt } = buildConsolidationPrompt(st);
  assert.ok(userPrompt.includes("事件序号_50"), "Consolidator must include newest fact #50");
  assert.ok(userPrompt.includes("事件序号_1\n"), "Consolidator audits oldest zombie fact #1 alongside newest 40");
});
