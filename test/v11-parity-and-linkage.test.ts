import { reportOutOfBandUsage } from "../src/engine/llm-helper.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { unpackFile } from "../src/parser/unpack.js";
import { compileSillyTavernPreset, promptMatchesTrigger } from "../src/parser/preset.js";
import { buildZone1FrozenPrefix, buildZone3TransientTail } from "../src/context/zone-builder.js";
import { renderRpHud } from "../src/ui/hud.js";
import { applyRpTx, createInitialRpState } from "../src/engine/state-replay.js";
import { evaluateCausalCascades } from "../src/engine/causal-bus.js";
import { detectNarrativeStateShift } from "../src/engine/drift-guard.js";
import { compileCharacterCard } from "../src/parser/card-compiler.js";
import { getDesiredRpTools } from "../src/index.js";
import type { CompiledCard, PiExtensionContext, RpTxEntry } from "../src/types.js";

function makeMinimalCard(): CompiledCard {
  return compileCharacterCard(
    {
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: {
        name: "Lin",
        description: "A detective in Neo-Shanghai.",
        personality: "Sharp, skeptical, caffeinated.",
        scenario: "Rainy midnight at the harbor precinct.",
        first_mes: "The rain never stops here.",
        mes_example: "<START>\n{{user}}: Anything new?\n{{char}}: Three cold leads and a dead battery.",
      },
    },
    "v2",
  );
}

describe("v11 SillyTavern Official Preset Parity", () => {
  it("unwraps .dsh-preset.json single-file wrapper and compiles bundled regex_scripts + auto-prefill + triggers", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tavern-v11-"));
    const filePath = path.join(tmpDir, "cyber.dsh-preset.json");
    const wrapped = {
      format: "dsh-preset-enhance",
      version: 1,
      metadata: { name: "Cyber Noir Pro" },
      preset: {
        format: "sillytavern",
        data: {
          temperature: 0.85,
          top_p: 0.92,
          min_p: 0.05,
          repetition_penalty: 1.08,
          seed: 42,
          reasoning_effort: "medium",
          custom_stopping_strings: ["\n{{user}}:", "### END"],
          prompt_post_processing: "semi",
          wi_format: "[LORE]\n{0}\n[/LORE]",
          personality_format: "[TRAITS] {{personality}}",
          scenario_format: "[SCENE] {{scenario}}",
          continue_prefill: true,
          continue_postfix: "\n",
          send_if_empty: "...",
          names_behavior: 1,
          prompts: [
            { identifier: "main", name: "Main", role: "system", content: "Write noir prose.", enabled: true },
            { identifier: "charDescription", marker: true },
            { identifier: "chatHistory", marker: true },
            {
              identifier: "depth_sys",
              role: "system",
              injection_position: 1,
              injection_depth: 2,
              injection_order: 10,
              content: "System @D2",
              enabled: true,
            },
            {
              identifier: "depth_user",
              role: "user",
              injection_position: 1,
              injection_depth: 2,
              injection_order: 50,
              content: "User @D2",
              enabled: true,
            },
            {
              identifier: "depth_asst",
              role: "assistant",
              injection_position: 1,
              injection_depth: 2,
              injection_order: 30,
              content: "Asst @D2",
              enabled: true,
            },
            {
              identifier: "continue_only",
              role: "system",
              injection_position: 1,
              injection_depth: 1,
              injection_trigger: ["continue"],
              content: "Continue only nudge",
              enabled: true,
            },
            {
              identifier: "trailing_prefill",
              role: "assistant",
              content: "<story>\n",
              enabled: true,
            },
          ],
          prompt_order: [
            {
              character_id: 100001,
              order: [
                { identifier: "main", enabled: true },
                { identifier: "charDescription", enabled: true },
                { identifier: "chatHistory", enabled: true },
                { identifier: "depth_sys", enabled: true },
                { identifier: "depth_user", enabled: true },
                { identifier: "depth_asst", enabled: true },
                { identifier: "continue_only", enabled: true },
                { identifier: "trailing_prefill", enabled: true },
              ],
            },
          ],
          extensions: {
            regex_scripts: [
              {
                id: "r1",
                scriptName: "Strip OOC tag",
                findRegex: "/\\[OOC\\].*?\\[\\/OOC\\]/gi",
                replaceString: "",
                placement: [2],
                markdownOnly: true,
                promptOnly: false,
                disabled: false,
              },
              {
                id: "r2",
                scriptName: "Prompt normalize",
                findRegex: "/foo/g",
                replaceString: "bar",
                placement: [1],
                markdownOnly: false,
                promptOnly: true,
                disabled: false,
              },
            ],
          },
        },
      },
    };
    fs.writeFileSync(filePath, JSON.stringify(wrapped), "utf-8");

    try {
      const unpacked = unpackFile(filePath);
      assert.equal(unpacked.kind, "preset");

      const compiled = compileSillyTavernPreset(unpacked.rawJson, { name: "Cyber Noir Pro" });
      assert.equal(compiled.postProcessing?.squashPrompts, true);
      assert.equal(compiled.postProcessing?.promptPostProcessing, "semi");
      assert.equal(compiled.postProcessing?.assistantPrefill?.trim(), "<story>");
      assert.equal(compiled.sampling.minP, 0.05);
      assert.equal(compiled.sampling.repetitionPenalty, 1.08);
      assert.equal(compiled.sampling.seed, 42);
      assert.equal(compiled.sampling.reasoningEffort, "medium");
      assert.deepEqual(compiled.sampling.stopStrings, ["\n{{user}}:", "### END"]);
      assert.equal(compiled.utilityPrompts.personalityFormat, "[TRAITS] {{personality}}");
      assert.equal(compiled.utilityPrompts.scenarioFormat, "[SCENE] {{scenario}}");
      assert.equal(compiled.utilityPrompts.continuePrefill, true);
      assert.equal(compiled.utilityPrompts.namesBehavior, 1);

      // Bundled regex_scripts compiled cleanly
      assert.equal(compiled.displayRegexRules?.length, 1);
      assert.equal(compiled.promptRegexRules?.length, 1);

      // Official SillyTavern same-depth role ordering: user -> assistant -> system
      const depth2 = compiled.zone3Prompts.filter((p) => p.isDepthInjection && p.depth === 2);
      assert.deepEqual(
        depth2.map((p) => p.role),
        ["user", "assistant", "system"],
      );

      // Trigger filtering
      const contPrompt = compiled.zone3Prompts.find((p) => p.identifier === "continue_only");
      assert.ok(contPrompt);
      assert.equal(promptMatchesTrigger(contPrompt, "normal"), false);
      assert.equal(promptMatchesTrigger(contPrompt, "continue"), true);

      // Zone 1 applies personalityFormat & scenarioFormat, Zone 3 filters continue_only on normal turn
      const card = makeMinimalCard();
      const state = createInitialRpState();
      const z1 = buildZone1FrozenPrefix({
        card,
        initialPersona: state.currentPersona,
        preset: compiled,
      });
      assert.ok(z1.includes("[TRAITS] Sharp, skeptical, caffeinated."));
      assert.ok(z1.includes("[SCENE] Rainy midnight at the harbor precinct."));

      const z3 = buildZone3TransientTail({
        card,
        state,
        recalledLore: [],
        recentText: "test",
        preset: compiled,
      });
      assert.ok(!z3.includes("Continue only nudge"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("sniffs prompt-only SillyTavern preset JSON without sampling keys", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tavern-v11-po-"));
    const filePath = path.join(tmpDir, "minimal-preset.json");
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        prompts: [{ identifier: "main", role: "system", content: "Minimal system prompt", enabled: true }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: "main", enabled: true }] }],
      }),
      "utf-8",
    );
    try {
      const unpacked = unpackFile(filePath);
      assert.equal(unpacked.kind, "preset");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("v11 HUD Redesign & Bug Fixes", () => {
  it("eliminates duplicate combat round badge, suppresses default pacing clutter, and surfaces urgent alerts", () => {
    const card = makeMinimalCard();
    const state = createInitialRpState();
    const txs: RpTxEntry[] = [
      {
        kind: "bind",
        cardId: card.id,
        cardSlug: card.slug,
        cardSource: "project",
        worldDir: "/tmp",
        greetingIndex: 0,
        activeCharacters: [card.slug],
      },
      {
        kind: "encounter_set",
        encounter: {
          title: "Dockyard Ambush",
          stakes: "Survive the sniper",
          round: 3,
          combatants: [
            { name: "Player", position: "Cover", status: "Ready" },
            { name: "Syndicate Sniper", position: "Roof", status: "Aiming" },
          ],
          startedTurn: 1,
        },
      },
      {
        kind: "commitment_upsert",
        commitment: {
          id: "c1",
          actor: "Player",
          target: "Lin",
          promise: "Meet informant at Pier 7",
          dueTurn: 1,
          status: "active",
          createdTurn: 0,
        },
      },
      {
        kind: "faction_upsert",
        faction: {
          name: "Triad Watch",
          standing: -40,
          heat: 4,
          stance: "hostile",
          note: "Lock down harbor",
          updatedTurn: 1,
        },
      },
      {
        kind: "roll_record",
        roll: {
          turn: 1,
          actor: "Player",
          expression: "2d6+1",
          statKey: "Stealth",
          rolls: [3, 4],
          keptRolls: [3, 4],
          modifier: 1,
          total: 8,
          dc: 10,
          success: false,
          critical: null,
          source: "tool",
        },
      },
      { kind: "clock_tick", beatDelta: 1 },
    ];
    for (const tx of txs) applyRpTx(state, tx);

    const widgets: Record<string, string[] | undefined> = {};
    let statusLine: string | undefined;
    const fakeCtx = {
      cwd: "/tmp",
      hasUI: true,
      sessionManager: { getBranch: () => [] },
      ui: {
        setWidget: (k: string, v: string[] | undefined) => {
          widgets[k] = v;
        },
        setStatus: (_k: string, v: string | undefined) => {
          statusLine = v;
        },
        notify: () => {},
        confirm: async () => false,
        select: async () => undefined,
        input: async () => undefined,
      },
    } as unknown as PiExtensionContext;

    renderRpHud(fakeCtx, state, card);
    const lines = widgets["rp-hud"] ?? [];
    const joined = lines.join("\n");

    // 1. Zero redundant `⚔R3` in widget meta line; statusLine carries `⚔R3` once, Band 2 carries `⚔ 遭遇  R3`
    assert.equal((joined.match(/⚔R\d+/g) ?? []).length, 0);
    assert.ok(joined.includes("⚔ 遭遇  R4"));
    assert.equal((statusLine?.match(/⚔R4/g) ?? []).length, 1);

    // 2. Default pacing `节奏:均衡` and redundant `扮演:` are NOT shown
    assert.ok(!joined.includes("节奏:均衡"));
    assert.ok(!joined.includes("扮演:"));

    // 3. Urgent due commitment and high-heat faction alerts ARE surfaced
    assert.ok(joined.includes("⏰ 约定"));
    assert.ok(joined.includes("Meet informan"));
    assert.ok(joined.includes("🔥 局势"));
    assert.ok(joined.includes("Triad Watch"));
    assert.ok(statusLine && /T\d+/.test(statusLine));
  });
});

describe("v11 Cross-Subsystem Causal Linkage & Genre-Universal De-Specialization", () => {
  it("cascades roll_record criticals, belief_update -> pair_bond, encounter_set -> tension, and universal stat danger conditions", () => {
    const state = createInitialRpState();
    state.active = true;
    state.turn = 2;
    state.sceneTension = 5;
    applyRpTx(state, {
      kind: "pair_bond_upsert",
      bond: {
        id: "lin|player",
        actorA: "Lin",
        actorB: state.currentPersona.name,
        stance: "neutral",
        note: "partners",
        tension: 10,
        updatedTurn: 1,
      },
    });

    const batch: RpTxEntry[] = [
      {
        kind: "roll_record",
        roll: {
          turn: 2,
          actor: "Lin",
          expression: "1d20",
          statKey: "Hacking",
          rolls: [1],
          keptRolls: [1],
          modifier: 0,
          total: 1,
          dc: 12,
          success: false,
          critical: "nat_min",
          source: "tool",
        },
      },
      {
        kind: "belief_update",
        actorId: "Lin",
        target: state.currentPersona.name,
        activatingEvent: "Player hid the keycard",
        belief: "Player cannot be trusted",
        emotionalTone: "suspicious",
        turn: 2,
      },
      {
        kind: "encounter_set",
        encounter: {
          title: "Server Breach",
          stakes: "Extract logs before lockout",
          round: 1,
          combatants: [{ name: "Lin", position: "Terminal" }],
          startedTurn: 2,
        },
      },
      {
        kind: "stat_patch",
        actorId: state.currentPersona.name,
        key: "sanity",
        op: "set",
        value: 10,
        min: 0,
        max: 100,
      },
    ];

    const allDerived: RpTxEntry[] = [];
    for (const tx of batch) {
      const prevLoc = state.location;
      applyRpTx(state, tx);
      const derived = evaluateCausalCascades({ tx, prevLocation: prevLoc, state });
      allDerived.push(...derived);
    }

    assert.ok(allDerived.some((e) => e.kind === "tension_set" && e.value > 5), "should elevate tension");
    assert.ok(allDerived.some((e) => e.kind === "consequence_upsert"), "should record critical roll echo");
    assert.ok(allDerived.some((e) => e.kind === "pair_bond_upsert"), "should sync belief emotionalTone to pair_bond");
    assert.ok(allDerived.some((e) => e.kind === "condition_upsert"), "should trigger universal sanity danger condition");
  });

  it("detects narrative shifts across modern/sci-fi/mystery genres in drift-guard", () => {
    const shift1 = detectNarrativeStateShift("我把钥匙递给了林探员，然后推开门离开码头。");
    assert.ok(shift1.score >= 2);
    const shift2 = detectNarrativeStateShift("警报拉响，飞船护盾跌破临界值，真相终于败露。");
    assert.ok(shift2.score >= 1);
    const shift3 = detectNarrativeStateShift("雨还在轻轻地下着，空气有些潮湿。");
    assert.equal(shift3.score, 0);
  });
});

describe("v11 Same-Model Dual-Pass Optimal Defaults", () => {
  it("defaults to zero-config same-model dual-pass (sidecar-light + applyPresetSampling + dynamic rp_npc_deliberate)", () => {
    const state = createInitialRpState();
    assert.equal(state.settlementMode, "sidecar-light");
    assert.equal(state.sidecarModel, undefined);
    assert.equal(state.applyPresetSampling, true);
    assert.equal(state.antiGodmoding, true);

    // In default sidecar-light mode, rp_npc_deliberate dynamically unlocks when secrets or multiple NPCs exist
    state.active = true;
    const baseTools = getDesiredRpTools(state, null, 0);
    assert.ok(!baseTools.includes("rp_npc_deliberate"));
    state.presentNpcs = ["Lin", "Chen"];
    const multiTools = getDesiredRpTools(state, null, 0);
    assert.ok(multiTools.includes("rp_npc_deliberate"), "default sidecar-light must unlock isolated NPC deliberation");
  });
});

it("reportOutOfBandUsage emits nested Pi SDK UsageEntry payload (prevents getSessionStats reading 'input' crash)", () => {
  const captured: unknown[] = [];
  const fakePi = {
    appendUsage(record: unknown) {
      captured.push(record);
    },
  } as any;

  reportOutOfBandUsage(
    fakePi,
    { input: 1200, output: 180, cacheRead: 400, provider: "deepseek", model: "deepseek-flash" },
    { kind: "rp_sidecar", note: "segment_settlement" },
  );

  assert.equal(captured.length, 1);
  const entry = captured[0] as any;
  assert.equal(entry.kind, "rp_sidecar");
  assert.equal(entry.provider, "deepseek");
  assert.equal(entry.model, "deepseek-flash");
  assert.equal(entry.note, "segment_settlement");
  assert.equal(typeof entry.usage, "object");
  assert.equal(entry.usage.input, 1200);
  assert.equal(entry.usage.output, 180);
  assert.equal(entry.usage.cacheRead, 400);
  assert.equal(entry.usage.cacheWrite, 0);
  assert.equal(entry.usage.totalTokens, 1780);
  assert.equal(entry.usage.cost.input, 0);
  assert.equal(entry.usage.cost.total, 0);

  // Zero-token / empty records must be skipped cleanly
  reportOutOfBandUsage(fakePi, { provider: "deepseek", model: "deepseek-flash" });
  assert.equal(captured.length, 1);
});
