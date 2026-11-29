import test from "node:test";
import assert from "node:assert/strict";
import { applyRpTx, createInitialRpState, isUndoTx } from "../src/engine/state-replay.js";
import { parseTimeSpan } from "../src/engine/temporal.js";
import { isNonCharacterEntity } from "../src/engine/entity-hygiene.js";
import { rollDiceCheck } from "../src/engine/dice.js";
import { buildEntityRegistry } from "../src/memory/entity-registry.js";
import { selectFactsForZone3 } from "../src/memory/bitemporal.js";
import { buildEpistemicProjection } from "../src/context/epistemic-projection.js";
import { buildZone3TransientTail } from "../src/context/zone-builder.js";
import { compileCharacterCard } from "../src/parser/card-compiler.js";
import { compileLoreBook, isSafeRegexPattern, parseV3Decorators } from "../src/parser/lore-compiler.js";
import { isFrontendRegexScript } from "../src/parser/sanitizer.js";
import { tokenizeBigram } from "../src/memory/bm25.js";
import { extractCommittedRounds } from "../src/memory/history-recall.js";
import { maybeBuildAutoSceneChapter } from "../src/memory/compaction.js";
import { selectActiveForesights } from "../src/memory/foresight.js";
import { unpackBuffer } from "../src/parser/unpack.js";
import { extractJsonObject } from "../src/engine/llm-helper.js";
import { evaluateMacros } from "../src/parser/macros.js";
import type { PiSessionEntry } from "../src/types.js";

test("v9.1-1: Temporal absolute date guard prevents 3月15日 -> 105-day hallucination", () => {
  const span = parseTimeSpan("我们在3月15日于城门外碰面");
  assert.equal(span.dayDelta, 0, "Absolute date 3月15日 must NOT add 90+15=105 days");
  assert.equal(span.years, 0);

  const rel = parseTimeSpan("三个月后我们再见");
  assert.equal(rel.dayDelta, 90, "Relative duration 三个月后 must still advance 90 days");
});

test("v9.1-2: Drop-Before-Prompt, Player epistemic blindspot, PCView isolation & disguise separation", () => {
  const card = compileCharacterCard(
    { spec: "chara_card_v2", data: { name: "沈青璃", description: "暗卫", first_mes: "夜深了。" } },
    "v2",
  );
  const state = createInitialRpState();
  state.active = true;
  state.turn = 5;
  state.presentNpcs = ["沈青璃"];
  state.currentPersona = {
    id: "p1",
    name: "陆云深",
    description: "潜伏者",
    disguise: { active: true, coverName: "陈三", coverIdentity: "茶商", seenThroughBy: [] },
  };

  const registry = buildEntityRegistry({ card, state });
  // Disguise coverName MUST NOT merge into true-name equivalence class
  assert.equal(registry.sameEntity("陈三", "陆云深"), false);

  // Secret known by NOBODY in the scene (only off-screen villain) -> Drop-Before-Prompt!
  applyRpTx(state, {
    kind: "fact_add",
    fact: {
      id: "f_offscreen",
      statement: "反派已在北门埋伏火药",
      entities: ["北门"],
      witnessIds: ["反派首领"],
      validFromTurn: 3,
      validUntilTurn: null,
    },
  });
  // Secret known ONLY by present NPC (not Player) -> tagged HIDDEN FROM: Player, NOT Established Facts!
  applyRpTx(state, {
    kind: "fact_add",
    fact: {
      id: "f_npc_only",
      statement: "沈青璃袖中藏着密诏",
      entities: ["沈青璃"],
      witnessIds: ["沈青璃"],
      validFromTurn: 4,
      validUntilTurn: null,
    },
  });

  const selected = selectFactsForZone3(state, "夜色深沉", 14, 12, registry);
  assert.equal(
    selected.some((f) => f.id === "f_offscreen"),
    false,
    "Off-screen secret known by nobody present must be dropped before prompt",
  );
  assert.equal(
    selected.some((f) => f.id === "f_npc_only"),
    true,
    "Secret known by present NPC should remain for epistemic partitioning",
  );

  const z3 = buildZone3TransientTail({ card, state, recalledLore: [], recentText: "夜色深沉", registry });
  assert.ok(z3.includes("[HIDDEN FROM: Player]"), "NPC-only secret must be marked HIDDEN FROM: Player");

  // PCView: private NPC<->NPC commitment & empty presentNpcs physicalState must NOT leak
  applyRpTx(state, {
    kind: "commitment_upsert",
    commitment: {
      id: "c_priv",
      actor: "沈青璃",
      target: "暗桩",
      promise: "子时交接密信",
      createdTurn: 4,
      status: "active",
    },
  });
  const pcView = buildEpistemicProjection({ state, card, mode: "pc", registry });
  assert.equal(pcView.activeCommitments.length, 0, "Private NPC<->NPC commitments must not leak into PCView");

  state.presentNpcs = [];
  applyRpTx(state, {
    kind: "physical_patch",
    snapshot: { actorId: "沈青璃", condition: "肩部中箭", updatedTurn: 5 },
  });
  const emptyScenePc = buildEpistemicProjection({ state, card, mode: "pc", registry });
  assert.equal(emptyScenePc.visiblePhysicalStates.length, 0, "Off-screen NPC physicalState must not leak when presentNpcs is empty");
});

test("v9.1-3: System-hidden vs user-hidden separation, readerOnly filtering, state_checkpoint & isUndoTx", () => {
  const state = createInitialRpState();
  state.active = true;
  applyRpTx(state, { kind: "hide_toggle", entryIds: ["ooc_1"], fingerprints: ["fp_ooc"], hidden: true, reason: "ooc" });
  applyRpTx(state, { kind: "hide_toggle", entryIds: ["usr_1"], fingerprints: ["fp_usr"], hidden: true, reason: "user" });

  assert.equal(state.systemHiddenEntryIds.has("ooc_1"), true);
  assert.equal(state.systemHiddenEntryIds.has("usr_1"), false);

  // History recall strips readerOnly interlude and preserves turnCounter alignment across hidden floors
  const branch: PiSessionEntry[] = [
    { id: "u1", type: "message", message: { role: "user", content: "第一回合行动" } },
    { id: "a1", type: "message", message: { role: "assistant", content: "第一回合回复（隐藏）" } },
    {
      id: "inter_1",
      type: "message",
      message: { role: "assistant", content: "上帝视角幕间剧场", details: { readerOnly: true } },
    },
    { id: "u2", type: "message", message: { role: "user", content: "第二回合行动" } },
    { id: "a2", type: "message", message: { role: "assistant", content: "第二回合回复" } },
  ];
  const rounds = extractCommittedRounds(branch, { hiddenEntryIds: new Set(["a1"]) });
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0]?.turn, 2, "Hidden assistant floor must still increment turnCounter to stay aligned");
  assert.equal(rounds.some((r) => r.messages.some((m) => m.text.includes("上帝视角"))), false);

  // Auto scene chapter only archives public active facts (never private secrets)
  state.turn = 8;
  state.location = "旧码头";
  applyRpTx(state, {
    kind: "fact_add",
    fact: { id: "f_priv", statement: "秘密暗杀计划", entities: ["码头"], witnessIds: ["杀手"], validFromTurn: 5, validUntilTurn: null },
  });
  applyRpTx(state, {
    kind: "fact_add",
    fact: { id: "f_pub", statement: "码头灯塔熄灭", entities: ["码头"], witnessIds: "public", validFromTurn: 6, validUntilTurn: null },
  });
  const chapter = maybeBuildAutoSceneChapter(state, "酒馆", "", "她转身离开。", []);
  assert.ok(chapter);
  assert.ok(chapter!.summary.includes("码头灯塔熄灭"));
  assert.equal(chapter!.summary.includes("秘密暗杀计划"), false);

  // state_checkpoint restores baseline on post-compaction replay
  const fresh = createInitialRpState();
  applyRpTx(fresh, {
    kind: "state_checkpoint",
    turn: 42,
    day: 12,
    location: "长安城",
    era: "贞观三年",
    worldTimeLabel: "深秋",
    presentNpcs: ["李淳风"],
    flags: { met_master: true },
    stats: { player: { hp: 85 } },
  });
  assert.equal(fresh.turn, 42);
  assert.equal(fresh.location, "长安城");
  assert.equal(fresh.flags.met_master, true);
  assert.equal(isUndoTx({ kind: "stat_patch", actorId: "player", key: "hp", op: "set", value: 100, reason: "undo" }), true);
});

test("v9.1-4: Parser security (ReDoS polynomial/backref, @@depth, leading newline, prototype pollution, cleanup regex, BM25 proper nouns)", () => {
  assert.equal(isSafeRegexPattern(".*.*.*x"), false, "Polynomial ungrouped .*.* must be rejected");
  assert.equal(isSafeRegexPattern("(\\w+)\\1+"), false, "Repeated backreference must be rejected");

  const dec = parseV3Decorators("\n\n@@depth 2\n@@activate\n条目正文");
  assert.equal(dec.depthOverride, 2);
  assert.equal(dec.positionOverride, 4, "@@depth without @@position must default to position=4 (in_chat)");
  assert.equal(dec.cleanedContent, "条目正文");

  // Prototype pollution in ext.gate must be blocked
  const loreRes = compileLoreBook({
    entries: [
      {
        uid: 1,
        key: ["test"],
        content: "hello",
        delay: -5,
        probability: 150,
        extensions: { gate: JSON.parse('{"minTurn":3,"__proto__":{"polluted":true},"constructor":{"bad":1}}') },
      },
    ],
  });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(loreRes.entries[0]?.gate?.minTurn, 3);
  assert.equal(loreRes.entries[0]?.probability, 100);

  // Cleanup regex stripping HTML to plain text must NOT be misclassified as frontend injection
  assert.equal(
    isFrontendRegexScript({ findRegex: "/<div class=\"thought\">(.*?)<\\/div>/gs", replaceString: "（内心：$1）" }),
    false,
  );
  assert.equal(
    isFrontendRegexScript({ findRegex: "/foo/", replaceString: "<div style=\"display:flex\">bar</div>" }),
    true,
  );

  // BM25 preserves Chinese proper noun bigrams containing single-char stopwords
  const tokens = tokenizeBigram("一郎在大和所罗门的不夜城");
  assert.ok(tokens.includes("一郎"));
  assert.ok(tokens.includes("大和"));
  assert.ok(tokens.includes("所罗"));
  assert.ok(tokens.includes("不夜"));

  // Entity hygiene accepts non-top-80 surnames & Japanese/Western names while still rejecting venues
  assert.equal(isNonCharacterEntity("穆青林"), false);
  assert.equal(isNonCharacterEntity("星野海"), false);
  assert.equal(isNonCharacterEntity("银月酒馆"), true);
});

test("v9.1-5: PbtA 7-9 / Blades partial_success dice tier, Foresight selection & CHARX non-object card.json guard", () => {
  const pbtaPartial = rollDiceCheck({ expression: "2d6", deterministicRolls: [3, 5] });
  assert.equal(pbtaPartial.total, 8);
  assert.equal(pbtaPartial.tier, "partial_success");

  const pbtaFull = rollDiceCheck({ expression: "2d6", deterministicRolls: [5, 6] });
  assert.equal(pbtaFull.tier, "full_success");

  const d20Bargain = rollDiceCheck({ expression: "1d20", dc: 15, deterministicRolls: [13] });
  assert.equal(d20Bargain.success, false);
  assert.equal(d20Bargain.tier, "partial_success");

  // Direct foresight unit test
  const state = createInitialRpState();
  state.active = true;
  state.turn = 10;
  applyRpTx(state, {
    kind: "foresight_upsert",
    hook: { id: "h1", summary: "青铜怀表背后的裂纹", triggerHint: "检查怀表", plantedTurn: 2, status: "open", entities: ["青铜怀表"] },
  });
  const hooks = selectActiveForesights(state, "他低头看着青铜怀表", 3);
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0]?.id, "h1");

  // Non-object JSON input rejected cleanly
  assert.throws(() => unpackBuffer(Buffer.from("null", "utf8"), "bad.json"), /顶层必须是对象/);
});

test("v9.1-6: world_snapshot_clear resets state cleanly, macros never leak undefined tags & llm-helper repairs trailing commas", () => {
  const st = createInitialRpState();
  st.active = true;
  st.turn = 33;
  st.flags.old_flag = true;
  st.stats.player = { hp: 50 };
  applyRpTx(st, { kind: "world_snapshot_clear" });
  assert.equal(st.turn, 0);
  assert.equal(st.flags.old_flag, undefined);
  assert.deepEqual(st.stats, {});

  const evaled = evaluateMacros("时间:{{time}} 日期:{{date}} 槽位:{{outlet::missing}}", {
    charName: "艾琳",
    userName: "旅人",
  });
  assert.equal(evaled.includes("{{"), false, `Raw macro leaked: ${evaled}`);

  const parsed = extractJsonObject<{ a: number; b: string[] }>('{"a": 1, "b": ["x", "y",],}');
  assert.deepEqual(parsed, { a: 1, b: ["x", "y"] });
});
