import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { compileCharacterCard } from "../src/parser/card-compiler.js";
import { compileSillyTavernPreset } from "../src/parser/preset.js";
import { evaluateMacros, evaluateMacrosStateful } from "../src/parser/macros.js";
import { applyRpTx, createInitialRpState } from "../src/engine/state-replay.js";
import { detectNarrativeStateShift, shouldTriggerDriftCatchup } from "../src/engine/drift-guard.js";
import { runSidecarLightSettlement } from "../src/engine/settlement.js";
import { attachZone3ToMessages, buildZone1FrozenPrefix, buildZone3TransientTail } from "../src/context/zone-builder.js";
import { registerRpTools } from "../src/tools/rp-tools.js";
import { FULL_RP_TOOLS, getDesiredRpTools } from "../src/index.js";
import type { PiExtensionAPI, PiExtensionContext, PiMessage, PiToolDefinition, PiAppendUsageRecord, RpTxEntry } from "../src/types.js";

function makeMockCard() {
  return compileCharacterCard(
    {
      spec: "chara_card_v2",
      data: {
        name: "林清雪",
        description: "长史府幕僚，行事谨慎。",
        scenario: "京城北门客栈",
        first_mes: "请坐。",
      },
    },
    "v2",
  );
}

test("v10-1: Zero Ghost Tools exposure matrix & official Pi SDK metadata on all 7 tools", () => {
  const state = createInitialRpState();
  state.active = true;
  state.turn = 2;
  state.archetype = "companion";

  // 1. full-tools exposes all 7 RP tools
  state.settlementMode = "full-tools";
  assert.deepEqual(getDesiredRpTools(state, null), [...FULL_RP_TOOLS]);
  assert.equal(getDesiredRpTools(state, null).length, 7);

  // 2. tool-assisted dynamically exposes rp_npc_deliberate on restricted secrets, multi-NPC, extra cast, or mystery/ensemble
  state.settlementMode = "tool-assisted";
  assert.ok(!getDesiredRpTools(state, null, 0).includes("rp_npc_deliberate"));
  assert.ok(getDesiredRpTools(state, null, 1).includes("rp_npc_deliberate"), "extra cast unlocks rp_npc_deliberate");

  applyRpTx(state, {
    kind: "fact_add",
    fact: {
      id: "f_hidden",
      statement: "玩家暗中偷走了令牌",
      entities: ["玩家"],
      witnessIds: ["玩家"],
      validFromTurn: 2,
      validUntilTurn: null,
    },
  });
  assert.ok(getDesiredRpTools(state, null, 0).includes("rp_npc_deliberate"), "restricted secret unlocks rp_npc_deliberate");

  // 3. opt-in exposeWriteTools unlocks rp_state_patch & rp_fact_commit in tool-assisted
  state.exposeWriteTools = true;
  const withWrites = getDesiredRpTools(state, null, 0);
  assert.ok(withWrites.includes("rp_state_patch") && withWrites.includes("rp_fact_commit"));

  // 4. Register all 7 tools and audit Pi SDK metadata contract
  const registered = new Map<string, PiToolDefinition>();
  const mockPi = {
    registerTool(t: PiToolDefinition) {
      registered.set(t.name, t);
    },
  } as unknown as PiExtensionAPI;
  registerRpTools(mockPi, {
    getState: () => state,
    getCard: () => makeMockCard(),
    getExtraCastCards: () => [],
    commitTx: () => {},
    refreshHud: () => {},
  });

  assert.equal(registered.size, 7);
  for (const [name, def] of registered) {
    assert.equal(def.defaultActive, false, `${name} must have defaultActive: false`);
    assert.ok(Array.isArray(def.promptGuidelines) && def.promptGuidelines.length > 0, `${name} must define promptGuidelines`);
    assert.ok(def.promptGuidelines[0]!.includes(name), `${name} promptGuidelines must explicitly name the tool`);
    assert.ok(def.annotations !== undefined, `${name} must declare MCP annotations`);
    if (name === "rp_recall" || name === "rp_history_recall" || name === "rp_npc_deliberate") {
      assert.equal(def.executionMode, "parallel", `${name} is read-only -> parallel`);
      assert.equal(def.annotations?.readOnlyHint, true);
      assert.equal(def.annotations?.idempotentHint, true);
    } else {
      assert.equal(def.executionMode, "sequential", `${name} mutates state -> sequential`);
      assert.equal(def.annotations?.readOnlyHint, false);
    }
  }
});

test("v10-2: rp_npc_deliberate executes physically isolated SynchToM/FANToM sub-LLM pass & reports usage", async () => {
  const state = createInitialRpState();
  state.active = true;
  state.turn = 5;
  state.presentNpcs = ["林清雪", "周掌柜"];
  applyRpTx(state, {
    kind: "fact_add",
    fact: {
      id: "f_pub",
      statement: "城门已经落锁",
      entities: ["城门"],
      witnessIds: "public",
      validFromTurn: 3,
      validUntilTurn: null,
    },
  });
  applyRpTx(state, {
    kind: "fact_add",
    fact: {
      id: "f_secret",
      statement: "玩家袖中藏着伪造的虎符",
      entities: ["玩家"],
      witnessIds: ["玩家"],
      validFromTurn: 4,
      validUntilTurn: null,
    },
  });

  const registered = new Map<string, PiToolDefinition>();
  registerRpTools(
    { registerTool: (t: PiToolDefinition) => registered.set(t.name, t) } as unknown as PiExtensionAPI,
    {
      getState: () => state,
      getCard: () => makeMockCard(),
      getExtraCastCards: () => [],
      commitTx: () => {},
      refreshHud: () => {},
    },
  );

  const delibTool = registered.get("rp_npc_deliberate")!;
  let capturedPrompt = "";
  const mockCtx = {
    model: { provider: "mock", id: "mock-fast" },
    modelRegistry: {
      async complete(_model: unknown, context: { systemPrompt?: string; messages: Array<{ content: Array<{ text?: string }> }> }) {
        capturedPrompt = `${context.systemPrompt ?? ""}\n${context.messages[0]?.content[0]?.text ?? ""}`;
        return {
          content: [{ type: "text", text: "- 评估：城门已封，客栈人多眼杂。\n- 意图：先试探来客身份。\n- 反应：轻轻放下茶盏，微微一笑。" }],
          usage: { input: 120, output: 45, totalTokens: 165 },
        };
      },
    },
  } as unknown as PiExtensionContext;

  // 1. Isolated sub-LLM deliberation pass
  const res = await delibTool.execute("tc_1", { actor: "林清雪", situation: "玩家要求连夜出城" }, undefined, undefined, mockCtx);
  assert.ok(capturedPrompt.includes("城门已经落锁"), "NPC receives witnessed public fact");
  assert.ok(!capturedPrompt.includes("伪造的虎符"), "Physically isolated sub-LLM MUST NOT see unwitnessed player secret");
  assert.equal((res.details as { mode?: string }).mode, "isolated_llm");
  assert.equal(res.usage?.totalTokens, 165);
  assert.ok((res.content[0] as { text: string }).text.includes("Physically Isolated NPC Deliberation"));

  // 2. View-only fallback when deliberate: false
  const viewRes = await delibTool.execute("tc_2", { actor: "林清雪", deliberate: false }, undefined, undefined, mockCtx);
  assert.equal((viewRes.details as { mode?: string }).mode, "view_only");
  assert.equal(viewRes.usage, undefined);
});

test("v10-3: Adaptive low-tax Zone 1 protocol cuts companion cognitive tax & omits RP_DELTA in full-tools", () => {
  const card = makeMockCard();
  const persona = { id: "p1", name: "主角", description: "" };

  const z1Companion = buildZone1FrozenPrefix({
    card,
    initialPersona: persona,
    activeToolNames: ["rp_roll_check", "rp_recall", "rp_history_recall"],
    inlineDeltaEnabled: true,
    archetype: "companion",
  });
  assert.ok(z1Companion.includes("[[RP_DELTA]]"));
  assert.ok(z1Companion.includes("promise:") && z1Companion.includes("phys:"));
  assert.ok(!z1Companion.includes("clue:") && !z1Companion.includes("storylet_add:") && !z1Companion.includes("encounter:"));

  const z1FullTools = buildZone1FrozenPrefix({
    card,
    initialPersona: persona,
    activeToolNames: [...FULL_RP_TOOLS],
    inlineDeltaEnabled: false,
    archetype: "rpg-sandbox",
  });
  assert.ok(!z1FullTools.includes("[[RP_DELTA]]"), "full-tools mode must not inject [[RP_DELTA]] syntax");
  assert.ok(z1FullTools.includes("rp_state_patch") && z1FullTools.includes("rp_fact_commit"));
});

test("v10-4: Drift-Guard catches silent state desync & Sidecar reports out-of-band usage via pi.appendUsage", async () => {
  const state = createInitialRpState();
  state.active = true;
  state.turn = 4;
  state.settlementMode = "tool-assisted";

  const shift = detectNarrativeStateShift(
    "林清雪转身走进后院，将一枚铜钥匙递给你。次日清晨，你们在密室发现了一条新线索。",
    "我接过钥匙，跟她走进后院。",
  );
  assert.ok(shift.score >= 3, `expected >=3 shift signals, got ${shift.signals.join(",")}`);

  // Strong shift without delta -> trigger catch-up immediately
  const d1 = shouldTriggerDriftCatchup({
    state,
    isOocTurn: false,
    hadInlineDelta: false,
    hadWriteToolCall: false,
    consecutiveMissedTurns: 1,
    prose: "林清雪转身走进后院，将一枚铜钥匙递给你。次日清晨，你们在密室发现了一条新线索，决定立刻出发前往北门调查真相。",
    userText: "我接过钥匙。",
  });
  assert.equal(d1.shouldCatchup, true);

  // Already synced -> no catch-up
  const dSynced = shouldTriggerDriftCatchup({
    state,
    isOocTurn: false,
    hadInlineDelta: true,
    hadWriteToolCall: false,
    consecutiveMissedTurns: 0,
    prose: "林清雪走进后院递给你钥匙。",
  });
  assert.equal(dSynced.shouldCatchup, false);

  // OOC -> never catch-up
  const dOoc = shouldTriggerDriftCatchup({
    state,
    isOocTurn: true,
    hadInlineDelta: false,
    hadWriteToolCall: false,
    consecutiveMissedTurns: 5,
    prose: "林清雪走进后院递给你钥匙并受伤流血。",
  });
  assert.equal(dOoc.shouldCatchup, false);

  // Sidecar reports out-of-band usage via pi.appendUsage
  const recordedUsage: PiAppendUsageRecord[] = [];
  const committed: RpTxEntry[] = [];
  const mockPi = {
    appendUsage: (u: PiAppendUsageRecord) => recordedUsage.push(u),
  } as unknown as PiExtensionAPI;
  const mockCtx = {
    model: { provider: "mock", id: "mock-mini" },
    modelRegistry: {
      async complete() {
        return {
          content: [{ type: "text", text: JSON.stringify({ location: "后院密室", presentNpcs: ["林清雪"] }) }],
          usage: { input: 200, output: 50, totalTokens: 250 },
        };
      },
    },
  } as unknown as PiExtensionContext;

  const count = await runSidecarLightSettlement({
    pi: mockPi,
    ctx: mockCtx,
    state,
    commitTx: (tx) => {
      committed.push(tx);
      applyRpTx(state, tx);
    },
    lastUserText: "我跟她走进后院。",
    lastAssistantText: "你们推开门走进后院密室。",
    allowDriftCatchup: true,
  });
  assert.ok(count > 0);
  assert.equal(recordedUsage.length, 1);
  assert.equal(recordedUsage[0]!.kind, "rp_sidecar");
  assert.equal(recordedUsage[0]!.provider, "mock");
  assert.equal(recordedUsage[0]!.model, "mock-mini");
  assert.equal(recordedUsage[0]!.usage.input, 200);
  assert.equal(recordedUsage[0]!.usage.output, 50);
  assert.equal(recordedUsage[0]!.usage.totalTokens, 250);
  assert.equal(state.location, "后院密室");
});

test("v10-5: Anchor-Frozen @D depth injection preserves KV-Cache prefix stability + SPreset squash & prefill", () => {
  const preset = compileSillyTavernPreset(
    {
      name: "spreset-depth-test",
      squash_system_messages: true,
      assistant_prefill: "（她垂下眼帘）",
      prompts: [
        { identifier: "main", name: "Main", role: "system", content: "Write vivid prose.", injection_position: 0, enabled: true },
        { identifier: "depth_rule", name: "Depth Rule", role: "system", content: "Keep tension razor-sharp.", injection_position: 1, injection_depth: 2, enabled: true },
        { identifier: "tail_jb", name: "Tail", role: "system", content: "End on an open beat.", injection_position: 1, injection_depth: 0, enabled: true },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: "main", enabled: true },
            { identifier: "chatHistory", enabled: true },
            { identifier: "depth_rule", enabled: true },
            { identifier: "tail_jb", enabled: true },
          ],
        },
      ],
    },
    { name: "spreset-depth-test" },
  );

  const depthEntry = preset.zone3Prompts.find((p) => p.identifier === "depth_rule");
  assert.equal(depthEntry?.isDepthInjection, true);
  assert.equal(depthEntry?.depth, 2);
  assert.equal(preset.postProcessing?.squashPrompts, true);
  assert.equal(preset.postProcessing?.assistantPrefill, "（她垂下眼帘）");

  // Zone 3 tail excludes @D depth>0 when excludeDepthInjected is true
  const state = createInitialRpState();
  state.active = true;
  state.turn = 3;
  const z3 = buildZone3TransientTail({
    card: makeMockCard(),
    state,
    preset,
    excludeDepthInjected: true,
    recalledLore: [],
    recentText: "客栈",
  });
  assert.ok(!z3.includes("Keep tension razor-sharp."), "Depth-injected prompt is not duplicated in Zone 3 tail");
  assert.ok(z3.includes("End on an open beat."), "depth=0 prompt remains in Zone 3 tail");

  // Anchor-Frozen @D injection across Turn 4 -> Turn 5 preserves exact Zone 2 prefix hashes!
  const anchorMap = new Map<string, string>();
  const depthPrompts = [{ id: "p:depth_rule", depth: 2, role: "system" as const, content: "Keep tension razor-sharp." }];
  const baseMsgs: PiMessage[] = [
    { entryId: "m1", role: "user", content: "第1轮输入" },
    { entryId: "m2", role: "assistant", content: "第1轮回复" },
    { entryId: "m3", role: "user", content: "第2轮输入" },
    { entryId: "m4", role: "assistant", content: "第2轮回复" },
    { entryId: "m5", role: "user", content: "第3轮输入" },
  ];

  const turnA = attachZone3ToMessages(baseMsgs, "[Z3_A]", new Set(), undefined, {
    depthPrompts,
    anchorMap,
    assistantPrefill: preset.postProcessing?.assistantPrefill,
  });
  const depthIdxA = turnA.findIndex((m) => m.customType === "rp:depth_prompt");
  assert.equal(depthIdxA, 3, "Initial @D=2 inserts right after index 2 (m3)");
  assert.equal(turnA[turnA.length - 1]!.customType, "rp:prefill", "Assistant prefill appended cleanly");

  const nextMsgs: PiMessage[] = [
    ...baseMsgs,
    { entryId: "m6", role: "assistant", content: "第3轮回复" },
    { entryId: "m7", role: "user", content: "第4轮输入" },
  ];
  const turnB = attachZone3ToMessages(nextMsgs, "[Z3_B]", new Set(), undefined, {
    depthPrompts,
    anchorMap,
  });
  const depthIdxB = turnB.findIndex((m) => m.customType === "rp:depth_prompt");
  assert.equal(depthIdxB, depthIdxA, "Anchor-Frozen @D keeps exact same index on next turn (ZERO KV-Cache prefix shift!)");

  const hashMsg = (m: PiMessage) => createHash("sha256").update(JSON.stringify(m)).digest("hex");
  for (let i = 0; i <= depthIdxA; i++) {
    assert.equal(hashMsg(turnB[i]!), hashMsg(turnA[i]!), `Prefix message[${i}] stays 100% byte-identical`);
  }
});

test("v10-6: Live stateful SillyTavern macros (setvar/addvar/incvar/decvar/flushvar) & {{if}} conditionals", () => {
  const res = evaluateMacrosStateful(
    "{{setvar::gold::100}}{{addvar::gold::25}}{{incvar::gold}}{{decvar::gold}}金币={{getvar::gold}} {{if gold >= 120}}富足{{else}}拮据{{/if}}{{flushvar::temp}}",
    {
      charName: "林清雪",
      userName: "主角",
      vars: { temp: "old" },
    },
  );
  assert.equal(res.text, "金币=125 富足");
  assert.equal(res.mutatedVars.gold, 125);
  assert.deepEqual(res.flushedVars, ["temp"]);
  assert.equal(res.vars.temp, undefined);

  const falsy = evaluateMacros("{{if gold < 50}}穷{{else}}稳{{/if}}", {
    charName: "林清雪",
    userName: "主角",
    vars: { gold: 125 },
  });
  assert.equal(falsy, "稳");
});
