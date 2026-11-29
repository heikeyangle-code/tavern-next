/**
 * Conflict-free, mobile-first RP shortcuts registered via Pi's official `pi.registerShortcut` (14 core bindings).
 *
 * Clean, zero-duplication layout in `pi-android` 扩展中心:
 *   Band 1 (Per-turn micro-ops):  🔄 重摇回复 · ✂️ 局部改写 · ▶ 续写剧情
 *   Band 2 (Input assistance):    ⚡ 快捷回复 · ✍️ 代写回复 · 💡 行动建议 · 💭 场外提问
 *   Band 3 (Play progression):    🎲 掷骰/推演（快捷掷骰 · 推演切场 · 幕后小剧场 · 群像镜头）
 *   Band 4 (Core panels & hubs):  📜 任务板 · 👥 人物 · 🧠 记忆设定 · 🎬 导演台 · 📊 世界面板 · 🎭 换卡/书签
 */

import type { PiExtensionAPI, PiExtensionContext } from "../types.js";

export interface RpShortcutSpec {
  key: string;
  label: string;
  description: string;
}

export const RP_SHORTCUT_LIST: RpShortcutSpec[] = [
  // Band 1: Per-turn micro-ops
  { key: "alt+w", label: "重摇回复", description: "重摇上一条回复" },
  { key: "alt+g", label: "局部改写", description: "定向改写上一条回复" },
  { key: "alt+k", label: "续写剧情", description: "继续续写剧情" },
  // Band 2: Input assistance
  { key: "alt+e", label: "快捷回复", description: "快捷回复与动作宏" },
  { key: "alt+i", label: "代写回复", description: "帮我代写回复" },
  { key: "alt+a", label: "行动建议", description: "生成 3 个符合当下情境的行动建议" },
  { key: "alt+q", label: "场外提问", description: "零污染场外提问" },
  // Band 3: Play progression
  { key: "alt+d", label: "掷骰/推演", description: "快捷掷骰、推演切场、幕后小剧场与镜头切换" },
  // Band 4: 1-tap core panels & top-level hubs
  { key: "alt+l", label: "任务板", description: "打开统一任务、剧情卡与线索板" },
  { key: "alt+c", label: "人物", description: "切换马甲、查看人物档案、心态与背包" },
  { key: "alt+x", label: "记忆设定", description: "工作上下文调控、400K 知识库、世界书与记忆书" },
  { key: "alt+o", label: "导演台", description: "打开导演指令、节奏与文风设置" },
  { key: "alt+m", label: "世界面板", description: "打开 5 分区世界总控面板" },
  { key: "alt+r", label: "换卡/书签", description: "换卡、开场白、剧情书签、存档与退出会话" },
];

export interface RpShortcutHandlers {
  isActive(): boolean;
  openMenu(ctx: PiExtensionContext): Promise<void>;
  openDashboard(ctx: PiExtensionContext): Promise<void>;
  quickReplies(ctx: PiExtensionContext): Promise<void>;
  rerollLast(ctx: PiExtensionContext): Promise<void>;
  rewriteLast(ctx: PiExtensionContext): Promise<void>;
  continueStory(ctx: PiExtensionContext): Promise<void>;
  impersonate(ctx: PiExtensionContext): Promise<void>;
  sidePrompt(ctx: PiExtensionContext): Promise<void>;
  directorNote(ctx: PiExtensionContext): Promise<void>;
  openQuestBoard?(ctx: PiExtensionContext): Promise<void>;
  openCharacters?(ctx: PiExtensionContext): Promise<void>;
  openMemory?(ctx: PiExtensionContext): Promise<void>;
  openDirector?(ctx: PiExtensionContext): Promise<void>;
  openPlayActions?(ctx: PiExtensionContext): Promise<void>;
  // Optional legacy handler slots kept for backward compatibility with callers
  openXRay?(ctx: PiExtensionContext): Promise<void>;
  openKnowledge?(ctx: PiExtensionContext): Promise<void>;
  actionIdeas?(ctx: PiExtensionContext): Promise<void>;
  cyclePacing?(ctx: PiExtensionContext): Promise<void>;
  styleControl?(ctx: PiExtensionContext): Promise<void>;
  skipTime?(ctx: PiExtensionContext): Promise<void>;
  saveBookmark?(ctx: PiExtensionContext): Promise<void>;
  gotoBookmark?(ctx: PiExtensionContext): Promise<void>;
  cycleHud?(ctx: PiExtensionContext): Promise<void>;
  exitRp?(ctx: PiExtensionContext): Promise<void>;
}

export function registerRpShortcuts(pi: PiExtensionAPI, handlers: RpShortcutHandlers): void {
  if (typeof pi.registerShortcut !== "function") return;

  // Always launch interactive shortcut UI non-blocking so mobile hosts (pi-android)
  // never hit the 30s `catalog.triggerShortcut` RPC timeout even when ctx.mode === "tui".
  const SHORTCUT_BUSY_WATCHDOG_MS = 20_000;
  let shortcutBusySince = 0;
  const runShortcut = (fn: (ctx: PiExtensionContext) => Promise<void>, ctx: PiExtensionContext): void => {
    const now = Date.now();
    if (shortcutBusySince > 0 && now - shortcutBusySince < SHORTCUT_BUSY_WATCHDOG_MS) {
      ctx.ui?.notify?.("已有面板打开中，请先关闭当前弹窗。", "info");
      return;
    }
    shortcutBusySince = now;
    const token = now;
    void Promise.resolve(fn(ctx))
      .catch((err) => {
        ctx.ui?.notify?.(`操作执行失败：${(err as Error).message}`, "error");
      })
      .finally(() => {
        if (shortcutBusySince === token) shortcutBusySince = 0;
      });
  };

  const requireActive = (fn: (ctx: PiExtensionContext) => Promise<void>) => (ctx: PiExtensionContext) => {
    if (!handlers.isActive()) {
      ctx.ui.notify("当前会话未开启角色扮演模式，请先点「换卡/书签」加载角色卡。", "info");
      return;
    }
    return runShortcut(fn, ctx);
  };

  // Band 1: Per-turn micro-ops
  pi.registerShortcut("alt+w", {
    description: "🔄 重摇回复",
    handler: requireActive(async (ctx) => {
      if (typeof ctx.navigateTree !== "function" && typeof ctx.fork !== "function") {
        ctx.ui.setEditorText?.("/rp reroll");
        ctx.ui.notify("已将 /rp reroll 填入输入框，按回车即可重摇上一条回复。", "info");
        return;
      }
      await handlers.rerollLast(ctx);
    }),
  });

  pi.registerShortcut("alt+g", {
    description: "✂️ 局部改写",
    handler: requireActive((ctx) => handlers.rewriteLast(ctx)),
  });

  pi.registerShortcut("alt+k", {
    description: "▶ 续写剧情",
    handler: requireActive((ctx) => handlers.continueStory(ctx)),
  });

  // Band 2: Input assistance
  pi.registerShortcut("alt+e", {
    description: "⚡ 快捷回复",
    handler: requireActive((ctx) => handlers.quickReplies(ctx)),
  });

  pi.registerShortcut("alt+i", {
    description: "✍️ 代写回复",
    handler: requireActive((ctx) => handlers.impersonate(ctx)),
  });

  pi.registerShortcut("alt+a", {
    description: "💡 行动建议",
    handler: requireActive((ctx) =>
      handlers.actionIdeas ? handlers.actionIdeas(ctx) : handlers.quickReplies(ctx),
    ),
  });

  pi.registerShortcut("alt+q", {
    description: "💭 场外提问",
    handler: requireActive((ctx) => handlers.sidePrompt(ctx)),
  });

  // Band 3: Play progression
  pi.registerShortcut("alt+d", {
    description: "🎲 掷骰/推演",
    handler: requireActive((ctx) =>
      handlers.openPlayActions ? handlers.openPlayActions(ctx) : handlers.openDashboard(ctx),
    ),
  });

  // Band 4: 1-tap core panels & top-level hubs
  pi.registerShortcut("alt+l", {
    description: "📜 任务板",
    handler: requireActive((ctx) =>
      handlers.openQuestBoard ? handlers.openQuestBoard(ctx) : handlers.openDashboard(ctx),
    ),
  });

  pi.registerShortcut("alt+c", {
    description: "👥 人物",
    handler: requireActive((ctx) =>
      handlers.openCharacters ? handlers.openCharacters(ctx) : handlers.openDashboard(ctx),
    ),
  });

  pi.registerShortcut("alt+x", {
    description: "🧠 记忆设定",
    handler: requireActive((ctx) =>
      handlers.openMemory
        ? handlers.openMemory(ctx)
        : handlers.openXRay
          ? handlers.openXRay(ctx)
          : handlers.openDashboard(ctx),
    ),
  });

  pi.registerShortcut("alt+o", {
    description: "🎬 导演台",
    handler: requireActive((ctx) =>
      handlers.openDirector ? handlers.openDirector(ctx) : handlers.directorNote(ctx),
    ),
  });

  pi.registerShortcut("alt+m", {
    description: "📊 世界面板",
    handler: requireActive((ctx) => handlers.openDashboard(ctx)),
  });

  pi.registerShortcut("alt+r", {
    description: "🎭 换卡/书签",
    handler: (ctx) => runShortcut((c) => handlers.openMenu(c), ctx),
  });
}
