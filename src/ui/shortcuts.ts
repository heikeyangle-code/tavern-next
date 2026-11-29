/**
 * Conflict-free, mobile-first RP shortcuts registered via Pi's official `pi.registerShortcut` (12 core bindings).
 *
 * Renders as 4 clean rows of 3 tappable pills in `pi-android` 扩展中心:
 *   Row 1 (Per-turn micro-ops):   重摇回复 · 局部改写 · 续写剧情
 *   Row 2 (Input assistance):     快捷回复 · 代写回复 · 场外提问
 *   Row 3 (1-tap core panels):    任务板   · 人物档案 · 导演台
 *   Row 4 (Context & session):    工作上下文 · 世界面板 · 换卡/书签
 */

import type { PiExtensionAPI, PiExtensionContext } from "../types.js";

export interface RpShortcutSpec {
  key: string;
  label: string;
  description: string;
}

export const RP_SHORTCUT_LIST: RpShortcutSpec[] = [
  // Row 1: Per-turn micro-ops
  { key: "alt+w", label: "重摇回复", description: "重摇上一条回复" },
  { key: "alt+g", label: "局部改写", description: "定向改写上一条回复" },
  { key: "alt+k", label: "续写剧情", description: "继续续写剧情" },
  // Row 2: Input assistance
  { key: "alt+e", label: "快捷回复", description: "快捷回复与动作宏" },
  { key: "alt+i", label: "代写回复", description: "帮我代写回复" },
  { key: "alt+q", label: "场外提问", description: "零污染场外提问" },
  // Row 3: 1-tap high-frequency panels
  { key: "alt+l", label: "任务板", description: "打开统一任务与动态板" },
  { key: "alt+c", label: "人物", description: "打开人物档案、心态与背包" },
  { key: "alt+o", label: "导演台", description: "打开导演指令与文风节奏设置" },
  // Row 4: Working context & top-level hubs
  { key: "alt+x", label: "工作上下文", description: "上下文透视、临时置顶与静音屏蔽 (X-Ray)" },
  { key: "alt+m", label: "世界面板", description: "打开 5 分区世界总控面板" },
  { key: "alt+r", label: "换卡/书签", description: "启动器、书签分叉、换卡与会话工具" },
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
  openDirector?(ctx: PiExtensionContext): Promise<void>;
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
  const SHORTCUT_BUSY_WATCHDOG_MS = 60_000;
  let shortcutBusySince = 0;
  const runShortcut = (fn: (ctx: PiExtensionContext) => Promise<void>, ctx: PiExtensionContext): void => {
    const now = Date.now();
    if (shortcutBusySince > 0 && now - shortcutBusySince < SHORTCUT_BUSY_WATCHDOG_MS) return;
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

  // Row 1: Per-turn micro-ops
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

  // Row 2: Input assistance
  pi.registerShortcut("alt+e", {
    description: "⚡ 快捷回复",
    handler: requireActive((ctx) => handlers.quickReplies(ctx)),
  });

  pi.registerShortcut("alt+i", {
    description: "✍️ 代写回复",
    handler: requireActive((ctx) => handlers.impersonate(ctx)),
  });

  pi.registerShortcut("alt+q", {
    description: "💭 场外提问",
    handler: requireActive((ctx) => handlers.sidePrompt(ctx)),
  });

  // Row 3: 1-tap high-frequency panels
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

  pi.registerShortcut("alt+o", {
    description: "🎬 导演台",
    handler: requireActive((ctx) =>
      handlers.openDirector ? handlers.openDirector(ctx) : handlers.directorNote(ctx),
    ),
  });

  // Row 4: Working context & top-level hubs
  pi.registerShortcut("alt+x", {
    description: "🔍 工作上下文",
    handler: requireActive((ctx) =>
      handlers.openXRay ? handlers.openXRay(ctx) : handlers.openDashboard(ctx),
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
