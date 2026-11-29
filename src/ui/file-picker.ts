import type { EmbeddingConfig } from "../types.js";
/**
 * Humanized Interactive File Picker & Smart Asset Sniffer for `/rp import`.
 *
 * Eliminates the pain of typing long paths:
 *  - Auto-scans current project, Downloads (`~/Downloads`, `/sdcard/Download`), Desktop, Documents,
 *    and last-used import directory (saved in global library `ui-prefs.json`).
 *  - Auto-sniffs every `.png`, `.charx`, `.json` file BEFORE import to display a real badge:
 *    `[角色卡 V3]`, `[角色卡 V2]`, `[CHARX]`, `[世界书]`, `[预设]`, plus file size & relative path.
 *  - Full directory navigation (`📁 子目录`, `↩ 上级目录`, quick-jump roots).
 *  - Cleanly parses drag-and-dropped paths (strips surrounding quotes and `\ ` escapes).
 *  - Supports single-file import OR batch-importing all character cards in a folder!
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PiExtensionContext, QuickReplyItem } from "../types.js";
import { getGlobalLibraryDir } from "../storage/workspace-store.js";
import { inspectImportFileQuick } from "../parser/unpack.js";

export interface CandidateFile {
  fullPath: string;
  displayPath: string;
  name: string;
  sizeBytes: number;
  mtimeMs: number;
  kindBadge: string;
  isCard: boolean;
}

interface UiPrefs {
  embeddingConfig?: EmbeddingConfig;
  lastImportDir?: string;
  lastPersonaId?: string;
  quickReplies?: QuickReplyItem[];
}

export const DEFAULT_QUICK_REPLIES: QuickReplyItem[] = [
  { id: "qr_push", label: "🎬 推进当前戏（引入自然变数）", text: "本回合用具体行动或外界突发细节自然推进场景，避免原地寒暄。", mode: "steer" },
  { id: "qr_detail", label: "🔍 细节特写与环境白描", text: "放慢这一拍，用光线、声响、触感与微表情刻画当下气氛，不直接点破心理。", mode: "steer" },
  { id: "qr_npc", label: "🗣 让在场配角主动开口/插话", text: "让在场的其他人物带着各自意图自然介入对话或做出反应，不要只围着主角转。", mode: "steer" },
  { id: "qr_antislop", label: "🛡 去 AI 味 & 严禁替主角越权", text: "保持克制白描，禁止陈词滥调与总结升华，绝不替玩家说话或做决定。", mode: "steer" },
  { id: "qr_silent", label: "🤫 沉默注视，把压力抛给对方", text: "我没有立刻接话，只是目光平静地看着对方，等对方先开口。", mode: "send" },
  { id: "qr_dialogue", label: "💬 预填动作+对白模板", text: "（动作与神态）「……」", mode: "editor" },
];


export const CN_SLOP_PACK: string[] = [
  "眼底闪过一丝",
  "空气仿佛凝固",
  "喉结滚动",
  "嘴角勾起一抹",
  "指节发白",
  "心头一震",
  "深吸一口气",
  "微微一怔",
];

export const EN_SLOP_PACK: string[] = [
  "shiver down",
  "couldn't help but",
  "a testament to",
  "let out a breath",
  "eyes darkened",
  "predatory smile",
  "pregnant pause",
  "ministrations",
];

const VALID_EXTS = new Set([".png", ".charx", ".json"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", ".cache"]);
const SKIP_JSON_NAMES = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "personas.json",
  "card.compiled.json",
  "card.raw.json",
  "ui-prefs.json",
  "world.json",
]);

function getPrefsPath(): string {
  return path.join(getGlobalLibraryDir(), "ui-prefs.json");
}

export function loadUiPrefs(): UiPrefs {
  try {
    const p = getPrefsPath();
    if (!fs.existsSync(p)) return {};
    return JSON.parse(fs.readFileSync(p, "utf8")) as UiPrefs;
  } catch {
    return {};
  }
}

export function saveUiPrefs(patch: Partial<UiPrefs>): void {
  try {
    const p = getPrefsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const next = { ...loadUiPrefs(), ...patch };
    const hasApiKey = Boolean(next.embeddingConfig?.apiKey);
    const tmp = `${p}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), hasApiKey ? { encoding: "utf8", mode: 0o600 } : "utf8");
    fs.renameSync(tmp, p);
    if (hasApiKey) {
      try {
        fs.chmodSync(p, 0o600);
      } catch {
        // Non-fatal on platforms without POSIX chmod
      }
    }
  } catch {
    // Non-fatal
  }
}

export function loadQuickReplies(): QuickReplyItem[] {
  const saved = loadUiPrefs().quickReplies;
  if (Array.isArray(saved) && saved.length > 0) return saved;
  return DEFAULT_QUICK_REPLIES.map((item) => ({ ...item }));
}

export function saveQuickReplies(items: QuickReplyItem[]): void {
  saveUiPrefs({ quickReplies: items });
}

/** Normalize user-pasted or dragged-and-dropped file paths (strip quotes, ~, escaped spaces). */
export function normalizeUserFilePath(raw: string, cwd: string): string {
  let cleaned = raw.trim();
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.slice(1, -1);
  }
  cleaned = cleaned.replace(/\\([ ()'"])/g, "$1");
  if (cleaned.startsWith("~/")) {
    cleaned = path.join(os.homedir(), cleaned.slice(2));
  }
  return path.isAbsolute(cleaned) ? cleaned : path.resolve(cwd, cleaned);
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Quickly inspect a file on disk to classify it without full compilation. */
export function classifyCandidateFile(fullPath: string, baseDisplayDir?: string): CandidateFile | null {
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return null;
    const ext = path.extname(fullPath).toLowerCase();
    if (!VALID_EXTS.has(ext)) return null;
    const name = path.basename(fullPath);
    if (SKIP_JSON_NAMES.has(name.toLowerCase())) return null;

    const quick = inspectImportFileQuick(fullPath);
    if (!quick) return null;

    const displayPath = baseDisplayDir ? path.relative(baseDisplayDir, fullPath) || name : fullPath;
    return {
      fullPath,
      displayPath,
      name,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      kindBadge: quick.badge,
      isCard: quick.kind === "card",
    };
  } catch {
    return null;
  }
}

/** Collect well-known candidate directories on Desktop, Linux, macOS, and Android/Termux. */
export function getQuickImportRoots(cwd: string): Array<{ label: string; dir: string }> {
  const home = os.homedir();
  const prefs = loadUiPrefs();
  const candidates: Array<{ label: string; dir: string }> = [];
  const seen = new Set<string>();

  const add = (label: string, dir: string | undefined) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        let canonical = resolved;
        try {
          canonical = fs.realpathSync(resolved);
        } catch {
          // Keep resolved path if realpath fails
        }
        if (seen.has(canonical)) return;
        seen.add(canonical);
        candidates.push({ label, dir: resolved });
      }
    } catch {
      // ignore inaccessible directories
    }
  };

  if (prefs.lastImportDir) add("🕘 上次导入目录", prefs.lastImportDir);
  add("📂 当前工作区", cwd);
  const isAndroidEnv = process.platform === "android" || fs.existsSync("/sdcard/Download");
  add("📥 下载目录 (Downloads)", path.join(home, "Downloads"));
  add("📥 Android 下载 (/sdcard/Download)", "/sdcard/Download");
  add("📥 Telegram 下载", "/sdcard/Download/Telegram");
  add("📥 Termux 下载 (~/storage/downloads)", path.join(home, "storage", "downloads"));
  if (!isAndroidEnv) {
    add("🖥 桌面 (Desktop)", path.join(home, "Desktop"));
    add("📄 文档 (Documents)", path.join(home, "Documents"));
  }
  add("🏠 用户主目录 (~)", home);

  return candidates;
}

/** Smartly scan workspace + common download folders for verified RP assets (sorted newest first). */
const MAX_SNIFF_FILES = 40;

export function smartDiscoverRpFiles(cwd: string, limit = 24): CandidateFile[] {
  const rawCandidates: Array<{ full: string; canonical: string; rootDir: string; baseLabel: string; mtimeMs: number }> = [];
  const seen = new Set<string>();
  const home = os.homedir();
  const prefs = loadUiPrefs();

  const collectDir = (dir: string, maxDepth: number, baseLabel: string) => {
    const walk = (curr: string, depth: number) => {
      if (depth > maxDepth || rawCandidates.length >= MAX_SNIFF_FILES * 4) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(curr, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (rawCandidates.length >= MAX_SNIFF_FILES * 4) break;
        if (ent.name.startsWith(".") && ent.name !== ".pi") continue;
        const full = path.join(curr, ent.name);
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(ent.name)) continue;
          if (full.includes(`${path.sep}.pi${path.sep}rp${path.sep}cards`)) continue;
          walk(full, depth + 1);
        } else if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (!VALID_EXTS.has(ext)) continue;
          if (SKIP_JSON_NAMES.has(ent.name.toLowerCase())) continue;
          let canonical = path.resolve(full);
          let mtimeMs = 0;
          try {
            canonical = fs.realpathSync(full);
            mtimeMs = fs.statSync(full).mtimeMs;
          } catch {
            continue;
          }
          if (seen.has(canonical)) continue;
          seen.add(canonical);
          rawCandidates.push({ full, canonical, rootDir: dir, baseLabel, mtimeMs });
        }
      }
    };
    walk(dir, 0);
  };

  // Collect metadata first (fast stat), then sort newest-first BEFORE sniffing file headers!
  collectDir(cwd, 2, ".");
  if (prefs.lastImportDir && path.resolve(prefs.lastImportDir) !== path.resolve(cwd)) {
    collectDir(prefs.lastImportDir, 1, "上次目录");
  }
  const downloadDirs: Array<{ dir: string; label: string }> = [
    { dir: path.join(home, "Downloads"), label: "Downloads" },
    { dir: "/sdcard/Download", label: "Android/Download" },
  ];
  for (const { dir: dl, label } of downloadDirs) {
    if (fs.existsSync(dl)) {
      collectDir(dl, 1, label);
    }
  }

  rawCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const results: CandidateFile[] = [];
  for (const cand of rawCandidates.slice(0, MAX_SNIFF_FILES)) {
    if (results.length >= limit) break;
    const info = classifyCandidateFile(cand.full, cand.rootDir);
    if (info) {
      results.push({
        ...info,
        displayPath: cand.baseLabel ? `${cand.baseLabel}/${info.displayPath}` : info.displayPath,
      });
    }
  }

  return results;
}

/** Interactive directory browser letting the user click through folders & pick 1 or batch files. */
async function browseDirectory(ctx: PiExtensionContext, startDir: string): Promise<string[] | null> {
  let currentDir = path.resolve(startDir);
  let page = 0;
  const pageSize = 20;

  while (true) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      ctx.ui.notify(`无法读取目录：${currentDir}`, "warning");
      return null;
    }

    const subdirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));

    const files: CandidateFile[] = [];
    for (const e of entries) {
      if (!e.isFile()) continue;
      const ext = path.extname(e.name).toLowerCase();
      if (!VALID_EXTS.has(ext)) continue;
      const info = classifyCandidateFile(path.join(currentDir, e.name), currentDir);
      if (info) files.push(info);
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const parentDir = path.dirname(currentDir);
    const options: string[] = [];
    const actions: Array<() => Promise<string[] | "continue" | null>> = [];

    if (parentDir !== currentDir) {
      options.push(`↩ 上级目录 (${parentDir})`);
      actions.push(async () => {
        currentDir = parentDir;
        page = 0;
        return "continue";
      });
    }

    const cardFiles = files.filter((f) => f.isCard);
    if (cardFiles.length >= 2) {
      options.push(`📦 一键批量导入本目录全部 ${cardFiles.length} 张角色卡`);
      actions.push(async () => cardFiles.map((f) => f.fullPath));
    }

    const combinedItems: Array<{ label: string; run: () => Promise<string[] | "continue" | null> }> = [
      ...files.map((f) => ({
        label: `${f.kindBadge} ${f.name}  (${formatFileSize(f.sizeBytes)})`,
        run: async () => [f.fullPath],
      })),
      ...subdirs.map((d) => ({
        label: `📁 ${d}/`,
        run: async () => {
          currentDir = path.join(currentDir, d);
          page = 0;
          return "continue" as const;
        },
      })),
    ];

    const totalPages = Math.max(1, Math.ceil(combinedItems.length / pageSize));
    if (page >= totalPages) page = totalPages - 1;
    const pageSlice = combinedItems.slice(page * pageSize, (page + 1) * pageSize);

    for (const item of pageSlice) {
      options.push(item.label);
      actions.push(item.run);
    }

    if (page > 0) {
      options.push(`◀ 上一页 (${page}/${totalPages})`);
      actions.push(async () => {
        page -= 1;
        return "continue";
      });
    }
    if (page + 1 < totalPages) {
      options.push(`▶ 下一页 (${page + 2}/${totalPages})`);
      actions.push(async () => {
        page += 1;
        return "continue";
      });
    }

    options.push("← 返回导入入口");
    actions.push(async () => null);

    const shortDir = currentDir.length > 52 ? `…${currentDir.slice(-49)}` : currentDir;
    const pageBadge = totalPages > 1 ? ` · 第 ${page + 1}/${totalPages} 页` : "";
    const pick = await ctx.ui.select(
      `📂 浏览目录：${shortDir}（${files.length} 文件 / ${subdirs.length} 目录${pageBadge}）`,
      options,
    );
    if (!pick) return null;
    const idx = options.indexOf(pick);
    if (idx < 0) return null;
    const res = await actions[idx]!();
    if (res === "continue") continue;
    return res;
  }
}

/**
 * Launch the Humanized Interactive Import Picker.
 * Returns one or more resolved absolute file paths to import, or `null` if cancelled.
 */
export async function pickFilesToImport(ctx: PiExtensionContext): Promise<string[] | null> {
  const discovered = smartDiscoverRpFiles(ctx.cwd, 18);
  const roots = getQuickImportRoots(ctx.cwd);

  while (true) {
    const options: string[] = [];
    const handlers: Array<() => Promise<string[] | "continue" | null>> = [];

    // 1. Direct smart-discovered files right at the top (1-click import!)
    if (discovered.length > 0) {
      for (const f of discovered.slice(0, 8)) {
        options.push(`${f.kindBadge} ${f.name}  ·  ${f.displayPath} (${formatFileSize(f.sizeBytes)})`);
        handlers.push(async () => [f.fullPath]);
      }
      if (discovered.length > 8) {
        options.push(`🔎 查看全部 ${discovered.length} 个已自动识别的文件…`);
        handlers.push(async () => {
          const subOpts = [
            ...discovered.map((f) => `${f.kindBadge} ${f.name} · ${f.displayPath} (${formatFileSize(f.sizeBytes)})`),
            "← 返回",
          ];
          const chosen = await ctx.ui.select("🔎 自动识别的 RP 文件（按最近修改排序）", subOpts);
          if (!chosen || chosen === "← 返回") return "continue";
          const i = subOpts.indexOf(chosen);
          return i >= 0 && discovered[i] ? [discovered[i]!.fullPath] : "continue";
        });
      }
    }

    // 2. Directory browser shortcuts
    for (const root of roots) {
      options.push(`${root.label} — 浏览文件夹`);
      handlers.push(async () => {
        const picked = await browseDirectory(ctx, root.dir);
        return picked ?? "continue";
      });
    }

    // 3. Manual / drag-and-drop fallback
    options.push("⌨️ 输入或粘贴文件路径（支持相对路径、~ 与引号）");
    handlers.push(async () => {
      const raw = await ctx.ui.input(
        "粘贴或拖入 .png / .charx / .json 路径",
        "./character.png",
      );
      if (!raw?.trim()) return "continue";
      const resolved = normalizeUserFilePath(raw, ctx.cwd);
      if (!fs.existsSync(resolved)) {
        ctx.ui.notify(`找不到文件：${resolved}`, "error");
        return "continue";
      }
      let isDir = false;
      try {
        isDir = fs.statSync(resolved).isDirectory();
      } catch {
        ctx.ui.notify(`无法读取路径：${resolved}`, "error");
        return "continue";
      }
      if (isDir) {
        const picked = await browseDirectory(ctx, resolved);
        return picked ?? "continue";
      }
      return [resolved];
    });

    options.push("✕ 取消导入");
    handlers.push(async () => null);

    const title =
      discovered.length > 0
        ? `📥 导入角色卡 / 世界书 / 预设（已自动识别 ${discovered.length} 个文件，点选即导入）`
        : "📥 导入角色卡 / 世界书 / 预设（选择目录浏览或拖入路径）";

    const choice = await ctx.ui.select(title, options);
    if (!choice) return null;
    const idx = options.indexOf(choice);
    if (idx < 0) return null;
    const result = await handlers[idx]!();
    if (result === "continue") continue;
    if (result && result.length > 0) {
      saveUiPrefs({ lastImportDir: path.dirname(result[0]!) });
    }
    return result;
  }
}
