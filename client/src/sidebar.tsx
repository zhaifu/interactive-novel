// 侧栏模块：Off-canvas Sidebar（默认隐藏、不占宽度）+ Edge-Snapping
// 悬浮吸附把手（短按展开，移动端长按拖动调节上下吸附位置，松手吸附并
// 记住位置，参照 iOS AssistiveTouch 交互；设置里可关，关掉只藏把手、
// 位置照记）+ 左上角折叠按钮 SidebarCycleButton（2026-12-16 与 AI
// 对话界面同步：折叠入口从侧栏底部移到顶栏左端，侧栏内不再留第二个）。
// 默认两态循环：仅图标（Tooltip 只显示完整名称）↔ 隐藏；带文字标签的
// 展开态（图标 + 下方两字标签，不换行）保留，设置里的「文字标签」打开后
// 才恢复三态：文字展开 → 仅图标 → 隐藏 → 文字展开。
// 条目本身由 App.tsx 传入，这里只管侧栏与把手。结构说明见根目录 MODULES.md。
// 动画（2026-12-16，用户要求与输入框同手感）：状态切换全部走 theme.css 的
// 280ms 滑行曲线（无过冲无回弹，连点可中途改向）——隐藏→仅图标/文字展开
// 整栏滑入、主内容同帧让位、把手淡出；文字展开→仅图标宽度平滑收缩、两字
// 标签只淡出不挤压；仅图标→隐藏整栏滑出、主内容平滑全宽、把手在吸附位
// 淡入。把手常驻挂载
// （只改透明度与可点性），否则淡入淡出无从发生；长按拖动时仍跟手即时，
// 只有松手吸附带短动画。
// 关闭手势（2026-12-16，左滑关闭 + 点外面关闭，移动端为主）：侧栏打开时
// 在栏上横向左滑，栏宽跟手（主内容同帧跟随，与状态动画同一套几何），
// 滑过约一半或快速左甩松手收起隐藏，未过半按原曲线弹回；横向意图明确
// （横移过阈值且明显大于竖移）才接管，竖滑与点按条目不误触。触摸/笔
// 点主内容任意处同样收起，且那一次点按被整个吞掉——不触发发送/分段/
// 下载等控件，也不改变输入框焦点；竖直滚动正文照常滚动、不收起。
// 鼠标点主内容不收起（桌面栏常驻不碍事），但鼠标拖栏左滑一样能关。
// 设置抽屉/书架/阅读器/弹窗等 fixed 覆盖层不算「外面」，里面的点按
// 一概不碰；左上角折叠按钮与把手也除外（data-sidebar-keep）。
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { PanelLeft, PanelLeftOpen, type LucideIcon } from "lucide-react";

export type SidebarState = "expanded" | "collapsed" | "hidden";

interface SidebarItem {
  id: string;
  /** 图标下方文字：不超过两个汉字 */
  label: string;
  /** Tooltip / 无障碍用的完整名称 */
  fullName: string;
  icon: LucideIcon;
  active: boolean;
  onClick: () => void;
}

/** 悬浮吸附开关的存储（设置抽屉里切换，App.tsx 持有状态）：
 *  独立键、默认开；关掉只藏把手，把手位置键不动，打开即回原吸附位。 */
const HANDLE_ENABLED_KEY = "jx-sidebar-handle-enabled";

export function loadHandleEnabled(): boolean {
  try {
    return localStorage.getItem(HANDLE_ENABLED_KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveHandleEnabled(enabled: boolean) {
  try {
    localStorage.setItem(HANDLE_ENABLED_KEY, enabled ? "1" : "0");
  } catch {
    // 存储不可用时本次会话内仍生效
  }
}

/** 文字标签开关的存储（设置抽屉里切换，App.tsx 持有状态）：
 *  独立键、默认关，所以侧栏默认只在仅图标与隐藏之间循环。 */
const TEXT_LABELS_ENABLED_KEY = "jx-sidebar-text-labels-enabled";

export function loadTextLabelsEnabled(): boolean {
  try {
    return localStorage.getItem(TEXT_LABELS_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveTextLabelsEnabled(enabled: boolean) {
  try {
    localStorage.setItem(TEXT_LABELS_ENABLED_KEY, enabled ? "1" : "0");
  } catch {
    // 存储不可用时本次会话内仍生效
  }
}

/** 折叠按钮与悬浮把手共用的下一态：文字标签关时仅图标 ↔ 隐藏；
 *  打开后恢复文字展开 → 仅图标 → 隐藏 → 文字展开。 */
export function nextSidebarState(
  state: SidebarState,
  textLabelsEnabled: boolean,
): SidebarState {
  if (state === "expanded") return "collapsed";
  if (state === "collapsed") return "hidden";
  return textLabelsEnabled ? "expanded" : "collapsed";
}

/** 左上角折叠按钮：默认点按循环仅图标 ↔ 隐藏，文字标签打开后三态循环。
 *  顶栏左端同一个按钮，把手关掉时隐藏态就靠它展开。 */
export function SidebarCycleButton({
  state,
  onCycle,
}: {
  state: SidebarState;
  onCycle: () => void;
}) {
  return (
    <button
      type="button"
      data-sidebar-keep="1"
      aria-label="侧栏"
      aria-expanded={state !== "hidden"}
      onClick={onCycle}
      className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--accent-soft)] hover:text-[var(--text)]"
    >
      <PanelLeft size={19} strokeWidth={1.7} />
    </button>
  );
}

/** 栏宽（与下面 w-[84px] / w-[60px] 同值）：左滑跟手与过半判定用 */
const SIDEBAR_EXPANDED_W = 84;
const SIDEBAR_COLLAPSED_W = 60;
/** 横向意图阈值：左移过它、且横移明显大于竖移，才接管为左滑关闭 */
const SWIPE_SLOP = 10;
/** 快速甩动的速度线（px/ms）：过线按甩的方向定收起/弹回，不看位置 */
const SWIPE_FLICK = 0.4;
/** 点外面的点按容差：挪动过它算滚动/拖动，不收起 */
const OUTSIDE_TAP_SLOP = 12;

export function Sidebar({
  items,
  bottomItems = [],
  state,
  onCycle,
  onClose,
  handleEnabled,
}: {
  items: SidebarItem[];
  /** 贴底的条目（设置）；与顶部条目同一套样子与动画 */
  bottomItems?: SidebarItem[];
  state: SidebarState;
  /** 按文字标签开关切到下一态（见 nextSidebarState） */
  onCycle: () => void;
  /** 左滑过半/甩动、点外面时直接收起隐藏（不走两态/三态循环） */
  onClose: () => void;
  /** 悬浮吸附把手开关（设置里切换）；关掉时隐藏态不显示把手 */
  handleEnabled: boolean;
}) {
  const expanded = state === "expanded";
  const hidden = state === "hidden";
  const navRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // 手势收尾吞掉紧随其后的那一次兼容鼠标事件 + click：左滑松手不误点
  // 栏上条目，点外面不误点主内容控件（mousedown 被吞，输入框焦点也不
  // 被这次点按改动）。常驻挂在 document 捕获段——侧栏状态已经变隐藏、
  // 外面点按的监听已卸，click 才姗姗来迟也照样接得住；下一次
  // pointerdown 先清掉残留标记，绝不误吞真正的新点按。
  const suppressClickUntil = useRef(0);
  const suppressNextClick = () => {
    suppressClickUntil.current = Date.now() + 400;
  };
  useEffect(() => {
    const clear = () => {
      suppressClickUntil.current = 0;
    };
    const swallow = (e: MouseEvent) => {
      if (Date.now() >= suppressClickUntil.current) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type === "click") suppressClickUntil.current = 0;
    };
    document.addEventListener("pointerdown", clear, true);
    document.addEventListener("mousedown", swallow, true);
    document.addEventListener("click", swallow, true);
    return () => {
      document.removeEventListener("pointerdown", clear, true);
      document.removeEventListener("mousedown", swallow, true);
      document.removeEventListener("click", swallow, true);
    };
  }, []);

  // 点外面关闭：不用遮罩层（遮罩会挡住正文滚动），而是侧栏打开期间在
  // document 捕获段认一次触摸/笔的点按。落点在主内容（顶栏+正文+输入
  // 胶囊）才算。pointerdown 只截住传播（主内容的长按计时不启动），
  // 绝不 preventDefault——那会让部分 WebView 把这次触摸当成已消费，
  // 竖滑正文要多点几次才滚得动；焦点保护靠松手后吞 mousedown/click
  // （suppressNextClick），输入框聚焦/键盘照样纹丝不动。竖滑由
  // touch-action: pan-y 交给浏览器原生滚动，pointercancel 后侧栏
  // 不收、正文一滑就滚。松手时没挪过容差 = 点按：只收栏、停留
  // 当前页（收栏只是少一层返回层级，见 back-stack.ts），并
  // 吞掉这次 click 不穿透到下层控件；挪过了只吞 click（拖过发送
  // 键松手也不误发）。鼠标不参与：桌面点主内容栏常驻。
  const outsideTap = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);
  useEffect(() => {
    if (hidden) {
      outsideTap.current = null;
      return;
    }
    const isOutside = (e: globalThis.PointerEvent) => {
      const nav = navRef.current;
      const root = nav?.parentElement;
      if (!nav || !root || !(e.target instanceof Element)) return false;
      const target = e.target;
      if (!root.contains(target) || nav.contains(target)) return false;
      if (target.closest("[data-sidebar-keep]")) return false;
      // fixed 覆盖层（设置抽屉/书架/阅读器/弹窗）里的点按不算外面：
      // 调色、选书不能被这里吞掉。
      let el: Element | null = target;
      while (el && el !== root) {
        if (getComputedStyle(el).position === "fixed") return false;
        el = el.parentElement;
      }
      return true;
    };
    const onDown = (e: globalThis.PointerEvent) => {
      if (e.pointerType === "mouse" || e.button > 0) return;
      if (!e.isPrimary) {
        // 第二根手指落下：这次不再算点按（双指缩放等）
        if (outsideTap.current) outsideTap.current.moved = true;
        return;
      }
      if (!isOutside(e)) return;
      // 只截传播、不 preventDefault：触摸放行给原生滚动（见上）。
      e.stopPropagation();
      outsideTap.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
      };
    };
    const onMove = (e: globalThis.PointerEvent) => {
      const t = outsideTap.current;
      if (!t || e.pointerId !== t.pointerId) return;
      if (Math.hypot(e.clientX - t.startX, e.clientY - t.startY) > OUTSIDE_TAP_SLOP) {
        t.moved = true;
      }
    };
    const onUp = (e: globalThis.PointerEvent) => {
      const t = outsideTap.current;
      if (!t || e.pointerId !== t.pointerId) return;
      outsideTap.current = null;
      suppressNextClick();
      if (t.moved) return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    const onCancel = (e: globalThis.PointerEvent) => {
      // 浏览器接管滚动会发 pointercancel：正文照滚，侧栏不收
      if (outsideTap.current?.pointerId === e.pointerId) {
        outsideTap.current = null;
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onCancel, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("pointermove", onMove, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onCancel, true);
    };
  }, [hidden]);

  // 左滑关闭：栏宽直接跟手（拖动中关过渡，主内容同帧让位/收回，与
  // 状态动画同一套几何）；松手把内联宽度交还给状态类，280ms 滑行曲线
  // 从手指停下的位置接着滑完——过半或快速左甩收起隐藏，未过半弹回。
  // 栏上 touch-action: pan-y：竖滑归浏览器（不误触），横移才送到这里；
  // 意图未明前不截事件，点按条目照常。仅图标态平时不裁剪（Tooltip 要
  // 露出来），拖动与落定期间临时裁剪，内层不溢到主内容上。
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [clipping, setClipping] = useState(false);
  const clipTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (clipTimer.current) clearTimeout(clipTimer.current);
    },
    [],
  );
  const clipThroughSettle = () => {
    setClipping(true);
    if (clipTimer.current) clearTimeout(clipTimer.current);
    clipTimer.current = setTimeout(() => setClipping(false), 340);
  };
  const swipe = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    base: number;
    phase: "pending" | "dragging" | "dead";
    /** 近 120ms 的横坐标样本，松手算甩动速度（停住再松手速度为零） */
    samples: { x: number; t: number }[];
  } | null>(null);
  const swipeWidthAt = (clientX: number) => {
    const g = swipe.current;
    if (!g) return 0;
    // 扣掉意图阈值：接管那一帧栏宽不跳，之后一比一跟手
    return Math.min(g.base, Math.max(0, g.base + (clientX - g.startX) + SWIPE_SLOP));
  };
  const onSwipeDown = (e: PointerEvent<HTMLElement>) => {
    if (hidden || e.button > 0 || !e.isPrimary) return;
    // 拖动中第二根手指不抢；上一次没接管的残留（鼠标移出栏外松手）
    // 直接被这次按下替换
    if (swipe.current?.phase === "dragging") return;
    swipe.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      base: expanded ? SIDEBAR_EXPANDED_W : SIDEBAR_COLLAPSED_W,
      phase: "pending",
      samples: [{ x: e.clientX, t: e.timeStamp }],
    };
  };
  const onSwipeMove = (e: PointerEvent<HTMLElement>) => {
    const g = swipe.current;
    if (!g || e.pointerId !== g.pointerId || g.phase === "dead") return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (g.phase === "pending") {
      if (Math.abs(dy) > SWIPE_SLOP && Math.abs(dy) >= Math.abs(dx)) {
        g.phase = "dead"; // 竖直意图：这次手势作废，滚动/点按都不误触
        return;
      }
      if (dx > -SWIPE_SLOP || Math.abs(dx) <= Math.abs(dy) * 1.4) return;
      g.phase = "dragging";
      if (clipTimer.current) clearTimeout(clipTimer.current);
      setClipping(true);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // 指针已失效时靠触摸的隐式捕获继续收移动
      }
    }
    e.preventDefault();
    g.samples = [
      ...g.samples.filter((s) => e.timeStamp - s.t <= 120),
      { x: e.clientX, t: e.timeStamp },
    ];
    setDragWidth(swipeWidthAt(e.clientX));
  };
  const onSwipeUp = (e: PointerEvent<HTMLElement>) => {
    const g = swipe.current;
    if (!g || e.pointerId !== g.pointerId) return;
    const width = swipeWidthAt(e.clientX);
    swipe.current = null;
    if (g.phase !== "dragging") return;
    suppressNextClick();
    const recent = g.samples.filter((s) => e.timeStamp - s.t <= 120);
    const first = recent[0];
    const velocity =
      first && e.timeStamp > first.t
        ? (e.clientX - first.x) / (e.timeStamp - first.t)
        : 0;
    setDragWidth(null);
    clipThroughSettle();
    // 栏只有 60/84px 宽，手指从栏中间起步滑到屏幕边也未必拖得过半，
    // 所以贴到左边缘松手同样收起；快速左甩真拖出一段就收，不必过半；
    // 甩回右边则哪怕已过半也弹回。
    const close =
      velocity >= SWIPE_FLICK
        ? false
        : e.clientX <= 8 ||
          width <= g.base / 2 ||
          (velocity <= -SWIPE_FLICK && width <= g.base - 8);
    if (close) onCloseRef.current();
  };
  const onSwipeCancel = (e: PointerEvent<HTMLElement>) => {
    const g = swipe.current;
    if (!g || e.pointerId !== g.pointerId) return;
    swipe.current = null;
    if (g.phase === "dragging") {
      setDragWidth(null);
      clipThroughSettle();
    }
  };

  return (
    <>
      <nav
        ref={navRef}
        aria-label="主导航"
        aria-hidden={hidden}
        onPointerDown={onSwipeDown}
        onPointerMove={onSwipeMove}
        onPointerUp={onSwipeUp}
        onPointerCancel={onSwipeCancel}
        style={
          dragWidth != null && !hidden
            ? { width: dragWidth, transition: "none" }
            : undefined
        }
        className={`sidebar-nav shrink-0 touch-pan-y border-r bg-[var(--sidebar)] select-none ${
          clipping ? "overflow-hidden" : ""
        } ${
          hidden
            ? "w-0 overflow-hidden border-transparent"
            : expanded
              ? "w-[84px] overflow-hidden border-[var(--border)]"
              : "w-[60px] border-[var(--border)]"
        }`}
      >
        {/* 内层与外层同曲线同长过渡，隐藏时保持图标栏宽度被裁掉，
            看起来是整栏滑出，图标不被挤压 */}
        <div
          className={`sidebar-inner pt-safe pb-safe flex h-full flex-col items-center gap-1 px-2 py-3 ${
            expanded ? "w-[84px]" : "w-[60px]"
          }`}
        >
          {items.map((item) => (
            <NavButton
              key={item.id}
              item={item}
              expanded={expanded}
              collapsed={state === "collapsed"}
              disabled={hidden}
            />
          ))}

          <div className="flex-1" />

          {bottomItems.map((item) => (
            <NavButton
              key={item.id}
              item={item}
              expanded={expanded}
              collapsed={state === "collapsed"}
              disabled={hidden}
            />
          ))}
        </div>
      </nav>

      {/* 常驻挂载：展开时淡出且不可点，隐藏时在吸附位淡入；
          悬浮吸附关掉时一直不显示（位置状态照留，打开即回原位） */}
      <EdgeHandle onOpen={onCycle} visible={hidden && handleEnabled} />
    </>
  );
}

function NavButton({
  item,
  expanded,
  collapsed,
  disabled,
}: {
  item: SidebarItem;
  expanded: boolean;
  collapsed: boolean;
  disabled: boolean;
}) {
  const Icon = item.icon;
  return (
    <button
      type="button"
      onClick={item.onClick}
      disabled={disabled}
      aria-label={item.fullName}
      aria-current={item.active ? "page" : undefined}
      className={`sidebar-item group relative flex w-full items-center justify-center rounded-2xl ${
        expanded ? "h-[60px]" : "h-11"
      } ${
        item.active
          ? "bg-[var(--surface)] text-[var(--accent-strong)] shadow-[var(--shadow-soft)]"
          : "text-[var(--dim)] hover:bg-[var(--accent-soft)] hover:text-[var(--text)]"
      }`}
    >
      {/* 图标随标签出现上移让位，收起时滑回正中——与栏宽同曲线 */}
      <span
        className="sidebar-item-icon flex"
        style={{ transform: expanded ? "translateY(-8px)" : "translateY(0)" }}
      >
        <Icon size={20} strokeWidth={item.active ? 2 : 1.7} />
      </span>
      {/* 标签常驻挂载、绝对定位、不换行：只淡入淡出，栏宽变化时
          不逐字挤没、不瞬间蹦出或消失（样式见 theme.css） */}
      <span
        aria-hidden="true"
        className={`sidebar-item-label pointer-events-none absolute top-1/2 left-1/2 text-xs leading-none whitespace-nowrap ${
          expanded ? "sidebar-item-label-shown" : ""
        } ${item.active ? "font-medium" : ""}`}
      >
        {item.label}
      </span>
      {collapsed && <Tooltip text={item.fullName} />}
    </button>
  );
}

/**
 * 隐藏状态的边缘吸附唤出按钮：小巧贴边，短按轻点展开侧栏；
 * 移动端长按约 450ms 才进入移动状态（放大 + 阴影 + 轻震），再上下拖动
 * 调节吸附高度（拖过中线可换边），松手吸附停住并存 localStorage 记住位置。
 * 长按前滑动只会作废这次手势，滚动页面不误移；长按 / 拖动不误触展开。
 * 桌面端鼠标可直接拖动（位移阈值区分点击）。
 */
const HANDLE_W = 28;
const HANDLE_HALF_H = 28;
const DRAG_THRESHOLD = 8;
const LONG_PRESS_MS = 450;
const HANDLE_KEY = "jx-sidebar-handle-position";

interface DockedPosition {
  side: "left" | "right";
  /** 按钮中心高度占容器高度的比例，0–1 */
  y: number;
}

function loadHandlePosition(): DockedPosition {
  try {
    const raw = localStorage.getItem(HANDLE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DockedPosition>;
      if ((parsed.side === "left" || parsed.side === "right") && typeof parsed.y === "number" && Number.isFinite(parsed.y)) {
        return { side: parsed.side, y: Math.min(1, Math.max(0, parsed.y)) };
      }
    }
  } catch {
    // 存储不可用时用默认位置
  }
  return { side: "left", y: 0.5 };
}

function EdgeHandle({
  onOpen,
  visible,
}: {
  onOpen: () => void;
  /** 侧栏隐藏时才可见可点；展开/收起时淡出并退出交互与无障碍树 */
  visible: boolean;
}) {
  const [docked, setDocked] = useState<DockedPosition>(loadHandlePosition);
  const [drag, setDrag] = useState<{ left: number; top: number } | null>(null);
  const [armed, setArmed] = useState(false);
  const gesture = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    grabDX: number;
    grabDY: number;
    rect: DOMRect;
    moved: boolean;
    /** 是否已可移动：鼠标按下即是，触摸要长按满 LONG_PRESS_MS */
    canMove: boolean;
    invalid: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const suppressClick = useRef(false);

  const positionAt = (e: PointerEvent<HTMLButtonElement>) => {
    const g = gesture.current;
    if (!g) return null;
    const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
    return {
      left: clamp(e.clientX - g.rect.left - g.grabDX, 0, g.rect.width - HANDLE_W),
      top: clamp(e.clientY - g.rect.top - g.grabDY, HANDLE_HALF_H + 8, g.rect.height - HANDLE_HALF_H - 8),
    };
  };

  return (
    <button
      type="button"
      data-sidebar-keep="1"
      aria-label="展开侧栏"
      aria-expanded={false}
      aria-hidden={!visible}
      tabIndex={visible ? undefined : -1}
      disabled={!visible}
      onContextMenu={(e) => e.preventDefault()}
      onClick={() => {
        if (suppressClick.current) {
          suppressClick.current = false;
          return;
        }
        onOpen();
      }}
      onPointerDown={(e) => {
        if (e.button > 0) return;
        const container = e.currentTarget.parentElement;
        if (!container) return;
        suppressClick.current = false;
        const btn = e.currentTarget.getBoundingClientRect();
        gesture.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          grabDX: e.clientX - btn.left,
          grabDY: e.clientY - (btn.top + btn.height / 2),
          rect: container.getBoundingClientRect(),
          moved: false,
          canMove: e.pointerType === "mouse",
          invalid: false,
          timer: null,
        };
        if (e.pointerType !== "mouse") {
          const id = e.pointerId;
          gesture.current.timer = setTimeout(() => {
            const g = gesture.current;
            if (!g || g.pointerId !== id || g.invalid) return;
            g.canMove = true;
            setArmed(true);
            navigator.vibrate?.(15);
          }, LONG_PRESS_MS);
        }
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const g = gesture.current;
        if (!g || e.pointerId !== g.pointerId || g.invalid) return;
        const dist = Math.hypot(e.clientX - g.startX, e.clientY - g.startY);
        if (!g.canMove) {
          // 长按未满就滑动：作废手势，滚动 / 滑过都不移动按钮，也不展开
          if (dist > 10) {
            g.invalid = true;
            if (g.timer) clearTimeout(g.timer);
            suppressClick.current = true;
          }
          return;
        }
        if (!g.moved && dist < DRAG_THRESHOLD) return;
        g.moved = true;
        setDrag(positionAt(e));
      }}
      onPointerUp={(e) => {
        const g = gesture.current;
        if (!g || e.pointerId !== g.pointerId) return;
        if (g.timer) clearTimeout(g.timer);
        const pos = g.moved ? positionAt(e) : null;
        // 长按过（哪怕没拖）或拖动过，松手都不展开
        if (g.moved || armed) suppressClick.current = true;
        gesture.current = null;
        setDrag(null);
        setArmed(false);
        if (!pos) return;
        const next: DockedPosition = {
          side: pos.left + HANDLE_W / 2 < g.rect.width / 2 ? "left" : "right",
          y: g.rect.height > 0 ? pos.top / g.rect.height : 0.5,
        };
        setDocked(next);
        try {
          localStorage.setItem(HANDLE_KEY, JSON.stringify(next));
        } catch {
          // 存储不可用时本次会话内仍生效
        }
      }}
      onPointerCancel={() => {
        if (gesture.current?.timer) clearTimeout(gesture.current.timer);
        gesture.current = null;
        setDrag(null);
        setArmed(false);
      }}
      style={{
        left: drag ? drag.left : docked.side === "left" ? 0 : `calc(100% - ${HANDLE_W}px)`,
        top: drag
          ? drag.top
          : `clamp(${HANDLE_HALF_H + 8}px, ${docked.y * 100}%, calc(100% - ${HANDLE_HALF_H + 8}px))`,
        // 拖动中 left/top 不进过渡，跟手即时无延迟；松手吸附 280ms
        // 同侧栏曲线。淡出立即（侧栏滑入不与把手重叠），淡入稍等
        // 侧栏滑出过半再出现，落点就是记住的吸附位。
        transition: drag
          ? "scale 280ms var(--ease-glide), opacity 0.14s ease-out"
          : `left 280ms var(--ease-glide), top 280ms var(--ease-glide), scale 280ms var(--ease-glide), opacity ${
              visible ? "180ms ease-out 110ms" : "140ms ease-out"
            }, background-color 280ms var(--ease-glide), color 280ms var(--ease-glide), box-shadow 280ms var(--ease-glide)`,
      }}
      className={`absolute z-20 flex h-14 w-7 -translate-y-1/2 cursor-grab touch-none select-none items-center justify-center border border-[var(--border)] hover:bg-[var(--accent-soft)] hover:text-[var(--text)] active:cursor-grabbing ${
        visible ? "opacity-100" : "pointer-events-none opacity-0"
      } ${
        armed || drag
          ? "scale-110 bg-[var(--accent-soft)] text-[var(--accent-strong)] shadow-[0_4px_16px_rgb(0_0_0/0.18)]"
          : "bg-[var(--sidebar)] text-[var(--dim)] shadow-[var(--shadow-soft)]"
      } ${drag ? "rounded-2xl" : docked.side === "left" ? "rounded-r-2xl border-l-0" : "rounded-l-2xl border-r-0"}`}
    >
      <PanelLeftOpen size={16} strokeWidth={1.7} />
    </button>
  );
}

function Tooltip({ text }: { text: string }) {
  return (
    <span
      role="tooltip"
      className="pointer-events-none absolute left-full top-1/2 z-50 ml-3 -translate-y-1/2 whitespace-nowrap rounded-full bg-[var(--text)] px-3 py-1.5 text-xs text-[var(--bg)] opacity-0 shadow-[var(--shadow-soft)] transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
    >
      {text}
    </span>
  );
}
