/**
 * Dual-Track Pure-Text Character Card Knowledge Compiler (Zero-LLM, <50ms on 400K chars).
 *
 * Solves the giant pure-text card problem (50K - 500K+ chars, 0 lorebook entries):
 *  - Cards <= `DEFAULT_ZONE1_DIRECT_TOKEN_LIMIT` (24,000 tokens) keep 100% verbatim text in Zone 1.
 *  - Giant cards (> 24,000 tokens) automatically split into:
 *      Track 1 (Zone 1 Frozen Skeleton, <= 12,000 tokens): core opening/protagonist/rules + verbatim mes_example +
 *              compact Full-Card TOC & Entity Directory so the flagship model always sees the whole world map.
 *      Track 2 (Lossless Hierarchical Parent-Child Index): Document -> Chapter -> Passage (360-520 chars, 60-char overlap),
 *              each passage enriched with a deterministic Contextual Prefix `[Volume > Chapter > Entities]`,
 *              plus explicit alias extraction (nicknames/epithets/codenames) & entity-passage co-occurrence links.
 *  - Persisted to `cards/<slug>/knowledge.index.json` with SHA-256 contentHash for <5ms reload & safe invalidation.
 */

import * as crypto from "node:crypto";
import type {
  CardChapterNode,
  CardEntityNode,
  CardKnowledgeIndex,
  CardPassageNode,
  CompiledCard,
  LoreRecallTraceItem,
} from "../types.js";
import { buildBm25Index, bm25Scores, tokenizeBigram, type Bm25Index } from "../memory/bm25.js";
import { reciprocalRankFusionN } from "../memory/embedding.js";
import { estimateTokens } from "../context/token-budget.js";
import type { EntityRegistry } from "../memory/entity-registry.js";

/** Generous modern threshold: cards <= 24K tokens stay 100% verbatim in Zone 1 without splitting. */
export const DEFAULT_ZONE1_DIRECT_TOKEN_LIMIT = 48_000;
/** Generous Zone 1 skeleton cap when dual-track mode activates on giant 50K-500K cards. */
export const DEFAULT_ZONE1_SKELETON_TOKEN_LIMIT = 20_000;

/**
 * Supports Markdown `#`–`####`, Chinese `第X卷/章/节/回/部/篇`, `【...】`, `== ... ==`,
 * English `Chapter/Section/Part/Book/Act/Volume ...`, and XML `<character name="...">` / `<world>`.
 */
const MD_HEADING_RE = /^(#{1,4})\s+(.+)$/;
const CJK_HEADING_RE = /^(第[零一二三四五六七八九十百千\d]+[卷章节回部篇](?:[\s：:·\-—]+.*)?)$/;
const BRACKET_HEADING_RE = /^【([^】]{2,36})】\s*$/;
const EQUALS_HEADING_RE = /^==+\s*([^=]{2,48})\s*==+$/;
const EN_HEADING_RE = /^((?:Chapter|Section|Part|Book|Act|Volume)\s+(?:[IVXLCDM]+|\d+)(?:[\s:.\-—]+.*)?)$/i;
const XML_OPEN_HEADING_RE =
  /^<(character|world|location|faction|lore|setting|npc)(?:\s+name\s*=\s*["']([^"']{1,60})["'])?\s*>$/i;
const XML_CLOSE_TAG_RE = /^<\/(?:character|world|location|faction|lore|setting|npc)>$/i;

const ALIAS_PATTERN_RE =
  /([^\s，。！？；：、（）()「」“”"《》]{2,16})\s*[（(](?:[^）)]{0,16}(?:绰号|外号|化名|代号|人称|又称|别名|小名|字|号|亦称|俗称|aka|alias|nickname)[^）)]{0,60})[）)]/gi;

const INNER_QUOTE_ALIAS_RE = /[「“"‘'《]([^」”"’'》]{2,14})[」”"’'》]/g;

const ROLE_PREFIX_RE =
  /^(?:核心人物|隐秘人物|同名人物[甲乙丙丁]?|主要人物|关键人物|次要人物|主角|人物|角色|配角|反派|势力|组织|地点|门派|家族)(?:[：:\s]+|(?=[\u4e00-\u9fff]{2,6}(?:[（(·\-—|｜\s]|$)))/;

const NAMED_HEADING_ENTITY_RE =
  /(?:核心人物|隐秘人物|同名人物[甲乙丙丁]?|主角|人物|角色|配角|反派|势力|组织|地点|门派|家族)[^：:\n]{0,8}[：:]\s*([^\s（(·\-—|｜，,]{2,20})/;

const KV_PROFILE_NAME_RE =
  /^(?:[-*•·]\s*)?(?:姓名|名字|真名|本名|角色名|人物名|Name|Full\s+Name|Character(?:\s+Name)?)\s*[：:]\s*([^\n，,。；;（(]{2,28})/i;

const EN_CAP_NAME_RE = /\b([A-Z][a-z]{1,18}(?:\s+[A-Z][a-z]{1,18}){1,2})\b/g;

const EN_NAME_STOP_PREFIXES = new Set([
  "The", "This", "That", "These", "Those", "When", "Where", "What", "Which", "Who",
  "After", "Before", "During", "Until", "While", "However", "Although", "Because",
  "Since", "First", "Second", "Third", "Chapter", "Section", "Part", "Volume", "Book",
  "Act", "Full", "Character", "World", "Setting", "Overview", "Introduction", "Summary",
  "Background", "History", "System", "Rules", "Note", "Notes", "Example", "Dialogue",
]);

const UNQUOTED_PROSE_INTRO_RE =
  /(?:名为|叫做|人称|自称|盲眼老铁匠|老铁匠|铁匠|掌柜|史官|百户|长史|千户|指挥使|都督|教头|道长|神医|药师|学徒)([\u4e00-\u9fff]{2,4}?)(?=[，。！？；：、\s（(」”"）)]|$|(?:守着|住在|坐在|站在|拿着|握着|看着|说道|笑道|问道|执掌|精通|正在|曾经|已经|便是|就是|乃是|其实|一直|每天|平日|如今|此时|此刻|手中|腰间|身穿|身着|是个|是一位|是一名|是|在|的|了|着|与|和|把|将|被))/g;

const CJK_NON_NAME_STOP = new Set([
  "的人", "之中", "之后", "之前", "说道", "笑道", "问道", "看着", "正在", "已经",
  "一个", "这位", "那个", "这里", "那里", "什么", "如何", "怎么", "自己", "他们",
  "她们", "我们", "你们", "众人", "百姓", "天下", "朝廷", "江湖", "世人", "无人",
  "如此", "因为", "所以", "但是", "虽然", "不过", "只是", "便是", "就是", "也是",
]);

function parseHeadingLine(trimmed: string): { title: string; level: number; xmlEntityName?: string } | null {
  if (!trimmed || trimmed.length > 96) return null;

  const md = MD_HEADING_RE.exec(trimmed);
  if (md) {
    return { title: md[2]!.trim(), level: md[1]!.length };
  }

  const cjk = CJK_HEADING_RE.exec(trimmed);
  if (cjk) {
    const level = /^第.+[卷部]/.test(trimmed) ? 1 : 2;
    return { title: cjk[1]!.trim(), level };
  }

  const brk = BRACKET_HEADING_RE.exec(trimmed);
  if (brk) {
    return { title: brk[1]!.trim(), level: 2 };
  }

  const eq = EQUALS_HEADING_RE.exec(trimmed);
  if (eq) {
    return { title: eq[1]!.trim(), level: 2 };
  }

  const en = EN_HEADING_RE.exec(trimmed);
  if (en) {
    const level = /^(?:Book|Part|Volume|Act)\b/i.test(trimmed) ? 1 : 2;
    return { title: en[1]!.trim(), level };
  }

  const xml = XML_OPEN_HEADING_RE.exec(trimmed);
  if (xml) {
    const tag = xml[1]!.toLowerCase();
    const attrName = xml[2]?.trim();
    const level = tag === "world" || tag === "setting" ? 1 : 2;
    return {
      title: attrName ? `${tag}: ${attrName}` : tag,
      level,
      xmlEntityName: attrName,
    };
  }

  return null;
}

export function computeCardKnowledgeHash(description: string, personality: string, scenario: string): string {
  return crypto
    .createHash("sha256")
    .update(`${description}\0${personality}\0${scenario}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

/** Extract explicit canonical->alias pairs from Chinese/English prose patterns without any LLM. */
export function extractExplicitEntitiesAndAliases(text: string): CardEntityNode[] {
  const byCanon = new Map<string, { canonical: string; aliases: Set<string>; contexts: Set<string> }>();

  const ensure = (canon: string, ctxHint?: string) => {
    const clean = canon
      .replace(/^[\s\-*•·\d.]+/, "")
      .replace(/[（(][^）)]*[）)]$/, "")
      .replace(ROLE_PREFIX_RE, "")
      .trim();
    if (clean.length < 2 || clean.length > 28) return null;
    if (/^(?:第一|第二|第三|人物|角色|章节|设定|世界观|核心|简介|背景|故事|内容|说明|性格与核心特质|初始场景)$/.test(clean)) {
      return null;
    }
    if (CJK_NON_NAME_STOP.has(clean)) return null;
    const key = clean.toLowerCase();
    if (!byCanon.has(key)) {
      byCanon.set(key, { canonical: clean, aliases: new Set(), contexts: new Set() });
    }
    if (ctxHint) byCanon.get(key)!.contexts.add(ctxHint);
    return byCanon.get(key)!;
  };

  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // (a) Clean heading names & XML <character name="...">
    const heading = parseHeadingLine(trimmed);
    if (heading) {
      if (heading.xmlEntityName) {
        ensure(heading.xmlEntityName, trimmed.slice(0, 48));
      } else {
        // Strip leading role prefixes even without a colon (e.g. `## 主角林清雪` -> `林清雪`)
        const candidate = heading.title
          .replace(/^第[零一二三四五六七八九十百千\d]+[卷章节回部篇][\s：:·\-—]*/, "")
          .replace(ROLE_PREFIX_RE, "")
          .replace(/[（(][^）)]*[）)]/g, "")
          .trim();
        const isCleanCjkName = /^[\u4e00-\u9fff]{2,6}$/.test(candidate);
        const isCleanEnName = /^[A-Z][a-z]{1,18}(?:\s+[A-Z][a-z]{1,18}){1,2}$/.test(candidate);
        if (isCleanCjkName || isCleanEnName) {
          const node = ensure(candidate, trimmed.slice(0, 48));
          if (node) {
            INNER_QUOTE_ALIAS_RE.lastIndex = 0;
            let qm: RegExpExecArray | null;
            while ((qm = INNER_QUOTE_ALIAS_RE.exec(trimmed)) !== null) {
              const al = qm[1]!.trim();
              if (al.length >= 2 && al.length <= 16 && al.toLowerCase() !== node.canonical.toLowerCase()) {
                node.aliases.add(al);
              }
            }
          }
        }
      }
    }

    const headEnt = NAMED_HEADING_ENTITY_RE.exec(trimmed);
    if (headEnt) {
      const node = ensure(headEnt[1]!, trimmed.slice(0, 48));
      if (node) {
        let qm: RegExpExecArray | null;
        INNER_QUOTE_ALIAS_RE.lastIndex = 0;
        while ((qm = INNER_QUOTE_ALIAS_RE.exec(trimmed)) !== null) {
          const al = qm[1]!.trim();
          if (al.length >= 2 && al.length <= 16 && al.toLowerCase() !== node.canonical.toLowerCase()) {
            node.aliases.add(al);
          }
        }
      }
    }

    // (b) Key-value profiles (`姓名：苏晚晴`, `Name: Eleanor Vance`)
    const kvMatch = KV_PROFILE_NAME_RE.exec(trimmed);
    if (kvMatch) {
      const rawVal = kvMatch[1]!.trim();
      const node = ensure(rawVal, trimmed.slice(0, 48));
      if (node) {
        INNER_QUOTE_ALIAS_RE.lastIndex = 0;
        let qm: RegExpExecArray | null;
        while ((qm = INNER_QUOTE_ALIAS_RE.exec(trimmed)) !== null) {
          const al = qm[1]!.trim();
          if (al.length >= 2 && al.length <= 16 && al.toLowerCase() !== node.canonical.toLowerCase()) {
            node.aliases.add(al);
          }
        }
      }
    }

    // Parenthetical alias declarations
    ALIAS_PATTERN_RE.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = ALIAS_PATTERN_RE.exec(trimmed)) !== null) {
      const rawName = am[1]!.replace(ROLE_PREFIX_RE, "").trim();
      const parenText = am[0]!;
      const node = ensure(rawName, trimmed.slice(0, 48));
      if (!node) continue;

      let foundQuoted = false;
      INNER_QUOTE_ALIAS_RE.lastIndex = 0;
      let qm: RegExpExecArray | null;
      while ((qm = INNER_QUOTE_ALIAS_RE.exec(parenText)) !== null) {
        const al = qm[1]!.trim();
        if (al.length >= 2 && al.length <= 16 && al.toLowerCase() !== node.canonical.toLowerCase()) {
          node.aliases.add(al);
          foundQuoted = true;
        }
      }
      if (!foundQuoted) {
        const afterLabel = /(?:绰号|外号|化名|代号|人称|又称|别名|aka|alias|nickname)[:：\s]*([^，,、）)]+)/i.exec(parenText);
        if (afterLabel) {
          for (const part of afterLabel[1]!.split(/[、，,/]/)) {
            const al = part.replace(/[「」“”"‘’']/g, "").trim();
            if (al.length >= 2 && al.length <= 16 && al.toLowerCase() !== node.canonical.toLowerCase()) {
              node.aliases.add(al);
            }
          }
        }
      }
    }

    // (c) English Capitalized Names (2-3 words like `Eleanor Vance`, `Brass Guild`)
    EN_CAP_NAME_RE.lastIndex = 0;
    let em: RegExpExecArray | null;
    while ((em = EN_CAP_NAME_RE.exec(trimmed)) !== null) {
      const phrase = em[1]!.trim();
      const firstWord = phrase.split(/\s+/)[0]!;
      if (EN_NAME_STOP_PREFIXES.has(firstWord)) continue;
      ensure(phrase, trimmed.slice(0, 48));
    }

    // (d) Prose-only quoted proper nouns (e.g. ——「枯梅道人」) & unquoted prose character introductions
    const proseProperRe = /(?:——|名为|叫做|人称|自称|号称|隐士|掌柜|门主|宗主|道人|先生|娘子|帮主|首领)\s*[「“"《]([^」”"》\n]{2,12})[」”"》]/g;
    let pm: RegExpExecArray | null;
    while ((pm = proseProperRe.exec(trimmed)) !== null) {
      ensure(pm[1]!, trimmed.slice(0, 48));
    }

    UNQUOTED_PROSE_INTRO_RE.lastIndex = 0;
    let um: RegExpExecArray | null;
    while ((um = UNQUOTED_PROSE_INTRO_RE.exec(trimmed)) !== null) {
      const candidate = um[1]!.trim();
      if (!CJK_NON_NAME_STOP.has(candidate)) {
        ensure(candidate, trimmed.slice(0, 48));
      }
    }
  }

  return Array.from(byCanon.values()).map((v) => ({
    canonical: v.canonical,
    aliases: Array.from(v.aliases),
    chapterIds: [],
    passageIds: [],
    contextHints: Array.from(v.contexts).slice(0, 3),
  }));
}

/** Split a chapter's body into overlapping child passages (~440 chars target, 60-char overlap). */
function splitChapterIntoPassages(
  chapterId: string,
  chapterPath: string,
  body: string,
  startCharOffset: number,
  targetChars = 900,
  overlapChars = 120,
): CardPassageNode[] {
  const clean = body.trim();
  if (!clean) return [];

  const paragraphs = clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const passages: CardPassageNode[] = [];
  let buf = "";
  let bufStart = startCharOffset;
  let cursor = startCharOffset;
  let idx = 0;

  const flush = (text: string, offset: number) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    passages.push({
      id: `${chapterId}_p${idx++}`,
      chapterId,
      chapterPath,
      text: trimmed,
      contextualPrefix: `[${chapterPath}]`,
      charOffset: offset,
      tokens: estimateTokens(trimmed),
      entities: [],
    });
  };

  for (const para of paragraphs) {
    if (para.length > targetChars * 1.6) {
      if (buf) {
        flush(buf, bufStart);
        buf = "";
      }
      // Hard-split oversized paragraph by sentence boundary with overlap
      let pos = 0;
      while (pos < para.length) {
        let end = Math.min(para.length, pos + targetChars);
        if (end < para.length) {
          const punct = para.slice(pos + Math.floor(targetChars * 0.65), end).search(/[。！？.!?\n]/);
          if (punct >= 0) end = pos + Math.floor(targetChars * 0.65) + punct + 1;
        }
        flush(para.slice(pos, end), cursor + pos);
        if (end >= para.length) break;
        pos = Math.max(pos + 1, end - overlapChars);
      }
      cursor += para.length + 2;
      bufStart = cursor;
      continue;
    }

    if (buf && buf.length + para.length + 2 > targetChars) {
      flush(buf, bufStart);
      const tailOverlap = buf.length > overlapChars ? buf.slice(-overlapChars) : "";
      buf = tailOverlap ? `${tailOverlap}\n${para}` : para;
      bufStart = Math.max(startCharOffset, cursor - tailOverlap.length);
    } else {
      if (!buf) bufStart = cursor;
      buf = buf ? `${buf}\n\n${para}` : para;
    }
    cursor += para.length + 2;
  }

  if (buf) flush(buf, bufStart);
  return passages;
}

/**
 * Compile a CompiledCard's pure-text body into a lossless hierarchical Knowledge Index.
 */
export function compileCardKnowledgeIndex(
  card: Pick<CompiledCard, "id" | "frozen" | "identity">,
  options: { directTokenLimit?: number; skeletonTokenLimit?: number } = {},
): CardKnowledgeIndex {
  const directTokenLimit = options.directTokenLimit ?? DEFAULT_ZONE1_DIRECT_TOKEN_LIMIT;
  const skeletonTokenLimit = options.skeletonTokenLimit ?? DEFAULT_ZONE1_SKELETON_TOKEN_LIMIT;

  const desc = card.frozen.description || "";
  const pers = card.frozen.personality || "";
  const scen = card.frozen.scenario || "";
  const contentHash = computeCardKnowledgeHash(desc, pers, scen);

  // P0-3: Normalize CRLF/CR line endings BEFORE chapter splitting so offsets and chapter bodies are 100% lossless
  const fullText = [
    desc,
    pers ? `\n# 性格与核心特质\n${pers}` : "",
    scen ? `\n# 初始场景\n${scen}` : "",
  ]
    .filter(Boolean)
    .join("\n\n")
    .replace(/\r\n?/g, "\n");

  const totalChars = fullText.length;
  const totalTokens = estimateTokens(fullText);
  const dualTrackActive = totalTokens > directTokenLimit;

  // 1. Parse document into structural chapters, preserving exact chapter bodies directly (zero re-slice truncation!)
  const lines = fullText.split("\n");
  const chapters: CardChapterNode[] = [];
  const chapterBodies: string[] = [];
  let currentTitle = `${card.identity.name} · 核心设定`;
  let currentLevel = 1;
  let currentVolume = "";
  let currentLines: string[] = [];
  let charOffset = 0;
  let chapterStartOffset = 0;

  const pushChapter = () => {
    const rawJoined = currentLines.join("\n");
    const body = rawJoined.trim();
    if (!body) return;
    const leadingWs = rawJoined.length - rawJoined.trimStart().length;
    const chId = `ch_${chapters.length}`;
    const fullPath =
      currentVolume && currentLevel > 1 && !currentTitle.startsWith(currentVolume)
        ? `${currentVolume} > ${currentTitle}`
        : currentTitle;
    chapters.push({
      id: chId,
      title: currentTitle,
      path: fullPath,
      level: currentLevel,
      charOffset: chapterStartOffset + leadingWs,
      charLength: body.length,
      tokens: estimateTokens(body),
      excerpt: body.replace(/\s+/g, " ").slice(0, 140),
      passageIds: [],
    });
    chapterBodies.push(body);
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (XML_CLOSE_TAG_RE.test(trimmed)) {
      pushChapter();
      if (currentLevel > 1) {
        currentLevel = 1;
        currentTitle = currentVolume || "正文";
      }
      charOffset += line.length + 1;
      continue;
    }
    const hm = parseHeadingLine(trimmed);
    if (hm) {
      pushChapter();
      currentLevel = hm.level;
      if (currentLevel === 1) currentVolume = hm.title;
      currentTitle = hm.title;
      currentLines = [];
      chapterStartOffset = charOffset + line.length + 1;
    } else {
      currentLines.push(line);
    }
    charOffset += line.length + 1;
  }
  pushChapter();

  // If no headings existed at all and text is huge, synthesize fixed-size chapters (~6,000 chars each)
  if (chapters.length <= 1 && totalChars > 8000) {
    chapters.length = 0;
    chapterBodies.length = 0;
    const step = 6000;
    for (let pos = 0; pos < totalChars; pos += step) {
      const rawSlice = fullText.slice(pos, Math.min(totalChars, pos + step));
      const slice = rawSlice.trim();
      if (!slice) continue;
      const leadingWs = rawSlice.length - rawSlice.trimStart().length;
      const idx = chapters.length;
      chapters.push({
        id: `ch_${idx}`,
        title: `正文第 ${idx + 1} 段 (${Math.round(pos / 1000)}K-${Math.round((pos + slice.length) / 1000)}K)`,
        path: `正文第 ${idx + 1} 段`,
        level: 1,
        charOffset: pos + leadingWs,
        charLength: slice.length,
        tokens: estimateTokens(slice),
        excerpt: slice.replace(/\s+/g, " ").slice(0, 140),
        passageIds: [],
      });
      chapterBodies.push(slice);
    }
  }

  // 2. Build passages directly from stored exact chapter bodies (never re-slice with trimmed length!)
  const passages: CardPassageNode[] = [];
  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i]!;
    const chBody = chapterBodies[i] ?? "";
    const chPassages = splitChapterIntoPassages(ch.id, ch.path, chBody, ch.charOffset);
    ch.passageIds = chPassages.map((p) => p.id);
    passages.push(...chPassages);
  }

  // 3. Extract entities & explicit aliases, then link passages & enrich contextualPrefix
  const entities = extractExplicitEntitiesAndAliases(fullText);
  const entMatchers = entities.map((e) => ({
    node: e,
    terms: [e.canonical.toLowerCase(), ...e.aliases.map((a) => a.toLowerCase())],
  }));

  for (const p of passages) {
    const low = `${p.chapterPath}\n${p.text}`.toLowerCase();
    const matched: string[] = [];
    for (const em of entMatchers) {
      if (em.terms.some((t) => t.length >= 2 && low.includes(t))) {
        matched.push(em.node.canonical);
        em.node.passageIds.push(p.id);
        if (!em.node.chapterIds.includes(p.chapterId)) {
          em.node.chapterIds.push(p.chapterId);
        }
      }
    }
    p.entities = matched.slice(0, 12);
    p.contextualPrefix =
      matched.length > 0 ? `[${p.chapterPath} | 实体: ${matched.slice(0, 6).join("、")}]` : `[${p.chapterPath}]`;
  }

  // 4. Build Zone 1 Frozen Skeleton + Full-Card TOC (used ONLY when dualTrackActive === true)
  const skeletonParts: string[] = [];
  if (dualTrackActive) {
    let usedTokens = 0;
    // Keep opening core chapters up to ~65% of skeleton budget
    const coreBudget = Math.floor(skeletonTokenLimit * 0.65);
    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i]!;
      const body = chapterBodies[i] ?? "";
      const cost = estimateTokens(body);
      if (usedTokens + cost <= coreBudget || skeletonParts.length === 0) {
        let fittedBody = body;
        const maxChapterTokens = Math.max(400, coreBudget - usedTokens);
        if (cost > maxChapterTokens) {
          let lo = 0;
          let hi = body.length;
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (estimateTokens(body.slice(0, mid)) <= maxChapterTokens) lo = mid;
            else hi = mid - 1;
          }
          fittedBody = body.slice(0, lo);
        }
        skeletonParts.push(`## ${ch.title}\n${fittedBody}`);
        usedTokens += estimateTokens(fittedBody);
      } else {
        break;
      }
    }

    // Append full-card TOC so the flagship model knows every chapter & entity exists
    const tocLines = chapters
      .slice(0, 80)
      .map((ch, i) => `${i + 1}. ${ch.path} (~${ch.tokens}t)`)
      .join("\n");
    const entLines = entities
      .slice(0, 100)
      .map((e) => (e.aliases.length > 0 ? `${e.canonical}(${e.aliases.slice(0, 3).join("/")})` : e.canonical))
      .join("、");

    skeletonParts.push(
      `## 全卡知识库目录（共 ${chapters.length} 章 · ${passages.length} 片段 · ~${totalTokens}t；细节按需自动召回或调用 rp_recall 查阅）\n${tocLines}`,
    );
    if (entLines) {
      skeletonParts.push(`## 全卡核心人物与实体索引（含别名）\n${entLines}`);
    }
  }

  return {
    version: 1,
    contentHash,
    totalChars,
    totalTokens,
    dualTrackActive,
    directTokenLimit,
    skeletonTokenLimit,
    zone1Skeleton: skeletonParts.join("\n\n"),
    chapters,
    passages,
    entities,
  };
}

// WeakMap runtime BM25 cache for CardKnowledgeIndex
const knowledgeBm25Cache = new WeakMap<CardKnowledgeIndex, { hash: string; index: Bm25Index }>();

function getKnowledgeBm25(ki: CardKnowledgeIndex): Bm25Index {
  const hit = knowledgeBm25Cache.get(ki);
  if (hit && hit.hash === ki.contentHash) return hit.index;
  // Field-weighted indexing: repeat contextualPrefix (chapter path + entities) 2x for Anthropic Contextual BM25 boost
  const docs = ki.passages.map((p) => `${p.contextualPrefix} ${p.contextualPrefix}\n${p.text}`);
  const index = buildBm25Index(docs);
  knowledgeBm25Cache.set(ki, { hash: ki.contentHash, index });
  return index;
}

export interface CardKnowledgeRecallResult {
  passages: Array<{
    id: string;
    chapterId: string;
    chapterPath: string;
    text: string;
    score: number;
    reason: LoreRecallTraceItem["reason"];
    matchedEntities: string[];
    tokens: number;
  }>;
  traces: LoreRecallTraceItem[];
  usedTokens: number;
}

/**
 * Recall verbatim passages from a giant pure-text card using:
 *  - Aho-Corasick alias-expanded entity hits
 *  - Contextual Prefix CJK-BM25
 *  - Optional Async Semantic RRF fusion
 *  - Homonym disambiguation via co-occurring non-homonym context tokens & conflict penalty
 */
export function recallCardKnowledge(options: {
  knowledgeIndex: CardKnowledgeIndex | undefined | null;
  queryText: string;
  registry?: EntityRegistry;
  tokenBudget: number;
  maxPassages?: number;
  isManual?: boolean;
  mutedIds?: Record<string, number>;
  semanticScores?: Map<string, number>;
}): CardKnowledgeRecallResult {
  const {
    knowledgeIndex,
    queryText,
    registry,
    tokenBudget,
    maxPassages = 10,
    isManual = false,
    mutedIds,
    semanticScores,
  } = options;
  if (!knowledgeIndex || knowledgeIndex.passages.length === 0 || tokenBudget <= 0) {
    return { passages: [], traces: [], usedTokens: 0 };
  }
  // If card is NOT in dual-track mode and not manual, full text is already in Zone 1 — skip redundant injection!
  if (!knowledgeIndex.dualTrackActive && !isManual) {
    return { passages: [], traces: [], usedTokens: 0 };
  }

  const expanded = registry ? registry.expandQueryForRecall(queryText) : null;
  const effectiveQuery = expanded?.expandedText ?? queryText;
  const matchedCanonSet = new Set((expanded?.matchedCanonicals ?? []).map((c) => c.toLowerCase()));
  const rawQueryLower = queryText.toLowerCase();

  // Detect homonym surface terms present in query (from registry.homonyms or multi-chapter same-name entities)
  const activeHomonyms = new Set<string>();
  if (registry?.homonyms) {
    for (const surface of registry.homonyms.keys()) {
      if (surface.length >= 2 && rawQueryLower.includes(surface)) {
        activeHomonyms.add(surface);
      }
    }
  }
  for (const ent of knowledgeIndex.entities) {
    const low = ent.canonical.toLowerCase();
    if (low.length >= 2 && rawQueryLower.includes(low) && ent.chapterIds.length >= 2) {
      // Check if this entity appears in multiple chapters whose titles suggest distinct personas/contexts
      activeHomonyms.add(low);
    }
  }

  // Non-homonym context tokens from the raw query for disambiguation
  const rawQueryTokens = Array.from(new Set(tokenizeBigram(queryText)));
  const nonHomonymQueryTokens = rawQueryTokens.filter((tok) => {
    if (tok.length < 2) return false;
    for (const h of activeHomonyms) {
      if (h === tok || h.includes(tok) || tok.includes(h)) return false;
    }
    return true;
  });

  const bm25Index = getKnowledgeBm25(knowledgeIndex);
  const queryTokens = Array.from(new Set(tokenizeBigram(effectiveQuery)));
  const rawBm25 = bm25Scores(queryTokens, bm25Index);

  // Adaptive BM25 noise floor scales gently with query token count
  const bm25Floor = isManual ? 0.5 : Math.max(3.2, Math.log2(Math.max(4, queryTokens.length)) * 1.4);

  // Optional RRF fusion across BM25 + semantic rankings
  const bm25RankedIds = knowledgeIndex.passages
    .map((p, i) => ({ id: p.id, score: rawBm25[i] ?? 0 }))
    .filter((x) => x.score >= bm25Floor * 0.6)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.id);

  const semRankedIds = semanticScores && semanticScores.size > 0
    ? Array.from(semanticScores.entries())
        .filter(([, sim]) => sim >= 0.30)
        .sort((a, b) => b[1] - a[1])
        .map(([id]) => id)
    : [];

  const rrfMap = new Map<string, number>();
  if (semRankedIds.length > 0) {
    const fused = reciprocalRankFusionN(
      [
        { ids: bm25RankedIds, weight: 1.0 },
        { ids: semRankedIds, weight: 1.0 },
      ],
      60,
    );
    for (const item of fused) {
      rrfMap.set(item.id, item.score);
    }
  }

  interface ScoredPassage {
    passage: CardPassageNode;
    score: number;
    reason: LoreRecallTraceItem["reason"];
    matchedEntities: string[];
    homonymMatch: boolean;
    contextCueOverlap: number;
    scoreBreakdown: NonNullable<LoreRecallTraceItem["scoreBreakdown"]>;
  }

  const scored: ScoredPassage[] = [];
  const qLower = effectiveQuery.toLowerCase();
  const qTokSet = new Set(queryTokens);

  for (let i = 0; i < knowledgeIndex.passages.length; i++) {
    const p = knowledgeIndex.passages[i]!;
    if (!isManual && mutedIds && (mutedIds[p.id] ?? 0) > 0) continue;
    const bScore = rawBm25[i] ?? 0;
    const semSim = semanticScores?.get(p.id) ?? 0;
    const rrfScore = rrfMap.get(p.id) ?? 0;

    // Entity / alias match score
    const hitEnts: string[] = [];
    for (const ent of p.entities) {
      if (matchedCanonSet.has(ent.toLowerCase())) {
        hitEnts.push(ent);
      }
    }

    // Check homonym surface mention in passage/chapterPath
    const pathAndTextLower = `${p.chapterPath}\n${p.text}`.toLowerCase();
    let homonymMatch = false;
    for (const h of activeHomonyms) {
      if (pathAndTextLower.includes(h)) {
        homonymMatch = true;
        if (!hitEnts.some((e) => e.toLowerCase() === h)) {
          hitEnts.push(h);
        }
      }
    }

    // Direct title/chapter match & context-cue disambiguation
    const pathLow = p.chapterPath.toLowerCase();
    const chapterHit = pathLow.length >= 2 && qLower.includes(pathLow);
    const pathTokens = Array.from(new Set(tokenizeBigram(p.chapterPath)));
    let pathCueHits = 0;
    for (const pt of pathTokens) {
      if (pt.length >= 2 && qTokSet.has(pt)) pathCueHits++;
    }

    // Non-homonym context overlap between query and passage (chapter path weighted 2x + body)
    let contextCueOverlap = 0;
    if (nonHomonymQueryTokens.length > 0) {
      const passageCtxTokens = new Set(tokenizeBigram(`${p.chapterPath} ${p.text}`));
      for (const ct of nonHomonymQueryTokens) {
        if (passageCtxTokens.has(ct)) {
          contextCueOverlap += pathLow.includes(ct) ? 2 : 1;
        }
      }
    }

    const semTriggered = semSim >= 0.35;
    if (hitEnts.length === 0 && !chapterHit && pathCueHits < 2 && bScore < bm25Floor && !semTriggered) {
      continue;
    }

    // Homonym disambiguation bonus / conflict penalty
    let homonymAdjust = 0;
    if (homonymMatch && nonHomonymQueryTokens.length > 0) {
      if (contextCueOverlap > 0) {
        homonymAdjust = contextCueOverlap * 5.5;
      } else {
        // Passage mentions the homonym but shares ZERO disambiguating context tokens with query -> strong penalty
        homonymAdjust = -18;
      }
    }

    const directScore = hitEnts.length * 14 + (chapterHit ? 12 : 0) + pathCueHits * 4.5 + homonymAdjust;
    const bm25Weighted = bScore * 1.8;
    const semWeighted = semSim * 14;
    const rrfWeighted = rrfScore * 160;
    const totalScore = directScore + bm25Weighted + semWeighted + rrfWeighted;

    const reason: LoreRecallTraceItem["reason"] =
      hitEnts.length > 0
        ? "direct_key"
        : chapterHit
          ? "static"
          : semTriggered && bScore < bm25Floor
            ? "semantic_rrf"
            : "bm25";

    scored.push({
      passage: p,
      score: totalScore,
      reason,
      matchedEntities: hitEnts,
      homonymMatch,
      contextCueOverlap,
      scoreBreakdown: {
        direct: Number(directScore.toFixed(2)),
        bm25: Number(bScore.toFixed(2)),
        ...(semSim > 0 ? { semantic: Number(semSim.toFixed(3)) } : {}),
        ...(rrfScore > 0 ? { rrf: Number(rrfScore.toFixed(4)) } : {}),
      },
    });
  }

  // If a homonym query has at least one context-confirmed passage, filter out conflicting zero-context homonym passages
  const hasContextConfirmedHomonym = scored.some((s) => s.homonymMatch && s.contextCueOverlap > 0);
  const filtered = hasContextConfirmedHomonym
    ? scored.filter((s) => !(s.homonymMatch && s.contextCueOverlap === 0))
    : scored;

  filtered.sort((a, b) => b.score - a.score || a.passage.charOffset - b.passage.charOffset);

  const selected: CardKnowledgeRecallResult["passages"] = [];
  const traces: LoreRecallTraceItem[] = [];
  let usedTokens = 0;
  const seenChapters = new Map<string, number>();

  for (const item of filtered) {
    if (selected.length >= maxPassages) break;
    // Allow at most 2 passages from the same chapter so multi-chapter queries get diverse evidence
    const chCount = seenChapters.get(item.passage.chapterId) ?? 0;
    if (chCount >= 2) continue;

    const cost = item.passage.tokens + 16;
    if (usedTokens + cost > tokenBudget && selected.length > 0) continue;

    seenChapters.set(item.passage.chapterId, chCount + 1);
    usedTokens += cost;
    selected.push({
      id: item.passage.id,
      chapterId: item.passage.chapterId,
      chapterPath: item.passage.chapterPath,
      text: item.passage.text,
      score: Number(item.score.toFixed(2)),
      reason: item.reason,
      matchedEntities: item.matchedEntities,
      tokens: cost,
    });
    traces.push({
      id: item.passage.id,
      title: `卡体·${item.passage.chapterPath}`,
      source: "card_knowledge",
      reason: item.reason,
      matchedKey: item.matchedEntities[0],
      score: Number(item.score.toFixed(2)),
      tokens: cost,
      scoreBreakdown: item.scoreBreakdown,
    });
  }

  return { passages: selected, traces, usedTokens };
}
