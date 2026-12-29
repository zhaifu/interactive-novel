// 设置模块：侧栏底部「设置」打开的底部抽屉——「悬浮吸附」「文字标签」
// 开关（侧栏把手显隐与折叠态数，状态与存储在 sidebar.tsx / App.tsx）
// +「主题」一节：
// 护眼预设色块 + M3 种子色自定义（选一个色，整页成套渲染）。主题的
// 数据、动态配色算法与存储全在 theme.ts，
// 这里只有面板 UI；以后改主题只动 theme.ts（预设/推导）和本文件的
// 主题一节。抽屉不用暗色遮罩：调色时后面的整页要看得见、颜色不被
// 遮罩染偏，点抽屉外关闭。打开/关闭与侧栏同手感（280ms 滑行曲线、
// 无回弹）。种子色盘是页内自绘的色相圆盘（角度=色相、半径=浓淡，
// 正好是 M3 种子色用到的两个量）：手机上原生取色弹窗要确认才回值，
// 做不到拖动实时；这里指针每动一帧就按种子色重算整套变量写到
// <html>（theme.ts applyThemeState），整页同帧跟着变，不点保存。
// 旁边是明暗胶囊、种子色点、色值输入与原生取色器。无解释性提示
// 文字：只有名称与控件。
import {
useEffect,
useRef,
useState,
type KeyboardEvent,
type PointerEvent,
} from "react";
import { Check, Moon, Sun, X } from "lucide-react";
import {
CUSTOM_ID,
DEFAULT_PRESET_ID,
SEED_DOTS,
THEME_PRESETS,
applyThemeState,
dynamicPalette,
isHex,
loadThemeState,
presetPalette,
schemeOf,
seedFromHex,
seedFromHue,
seedHex,
type Palette,
type Scheme,
type SeedTheme,
type ThemeState,
} from "./theme";

export function SettingsPanel({
  open,
  onClose,
  handleEnabled,
  onHandleEnabledChange,
  textLabelsEnabled,
  onTextLabelsEnabledChange,
}: {
  open: boolean;
  onClose: () => void;
  /** 悬浮吸附把手开关（状态与持久化在 App.tsx / sidebar.tsx） */
  handleEnabled: boolean;
  onHandleEnabledChange: (enabled: boolean) => void;
  /** 文字标签开关：关=仅图标/隐藏两态，开=恢复三态（同上） */
  textLabelsEnabled: boolean;
  onTextLabelsEnabledChange: (enabled: boolean) => void;
}) {
  // 关闭动画要播完才卸载：mounted 管在不在，shown 管滑到哪
  const [mounted, setMounted] = useState(false);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (open) {
      setMounted(true);
      const raf = requestAnimationFrame(() =>
        requestAnimationFrame(() => setShown(true)),
      );
      return () => cancelAnimationFrame(raf);
    }
    setShown(false);
    const t = setTimeout(() => setMounted(false), 300);
    return () => clearTimeout(t);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!mounted) return null;
  return (
    <div
      // 关闭动画期间整层放行触摸：抽屉滑走的 300ms 里不挡正文滚动/点按
      className={`fixed inset-0 z-40 flex items-end justify-center ${shown ? "" : "pointer-events-none"}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        style={{
          transform: shown ? "translateY(0)" : "translateY(105%)",
          transition: "transform 280ms var(--ease-glide)",
        }}
        className="pb-safe max-h-[86dvh] w-full max-w-lg overflow-y-auto rounded-t-3xl bg-[var(--surface)] shadow-[var(--shadow-composer)]"
      >
        <div className="px-4 pt-3 pb-5">
          <div className="flex items-center gap-2">
            <h2 className="min-w-0 flex-1 text-base font-medium text-[var(--text)]">
              设置
            </h2>
            <button
              type="button"
              aria-label="关闭设置"
              onClick={onClose}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--accent-soft)] hover:text-[var(--text)]"
            >
              <X className="h-5 w-5" strokeWidth={1.7} />
            </button>
          </div>
          <div className="border-b border-[var(--border)] pt-2 pb-3">
            <SettingSwitch
              label="悬浮吸附"
              enabled={handleEnabled}
              onChange={onHandleEnabledChange}
            />
            <SettingSwitch
              label="文字标签"
              enabled={textLabelsEnabled}
              onChange={onTextLabelsEnabledChange}
            />
          </div>
          <ThemeSection />
        </div>
      </div>
    </div>
  );
}

/** 设置开关行：名称 + 同一套开关，悬浮吸附与文字标签共用。 */
function SettingSwitch({
  label,
  enabled,
  onChange,
}: {
  label: string;
  enabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <div className="flex min-h-11 items-center gap-2">
      <span className="min-w-0 flex-1 text-sm font-medium text-[var(--text)]">
        {label}
      </span>
      <button
        type="button"
        role="switch"
        aria-label={label}
        aria-checked={enabled}
        onClick={() => onChange(!enabled)}
        className={`flex h-8 w-[52px] shrink-0 items-center rounded-full p-1 ${
          enabled ? "bg-[var(--accent)]" : "bg-[var(--sidebar)]"
        }`}
      >
        <span
          aria-hidden="true"
          className={`h-6 w-6 rounded-full shadow-[var(--shadow-soft)] transition-[transform,background-color] ${
            enabled
              ? "translate-x-5 bg-[var(--on-accent)]"
              : "translate-x-0 bg-[var(--surface)]"
          }`}
        />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 主题一节：预设色块 + 自定义色盘。状态只活在本组件里，换色直写 CSS
// 变量——拖色盘时重渲染的只有这个面板，整页靠变量同帧变色。
// ---------------------------------------------------------------------------

function ThemeSection() {
  const [state, setState] = useState<ThemeState>(loadThemeState);
  const seed = currentSeed(state);

  const commit = (next: ThemeState) => {
    setState(next);
    applyThemeState(next);
  };

  /** 动种子色（色盘/色点/色值/明暗）就进自定义：整页按种子色成套重算。 */
  const setSeed = (next: SeedTheme) =>
    commit({ active: CUSTOM_ID, custom: next });

  return (
    <section aria-label="主题" className="pt-4">
      <h3 className="text-sm font-medium text-[var(--text)]">主题</h3>

      <div className="grid grid-cols-4 gap-2.5 pt-3">
        {THEME_PRESETS.map((preset) => (
          <Swatch
            key={preset.id}
            name={preset.name}
            palette={presetPalette(preset)}
            selected={state.active === preset.id}
            onClick={() => commit({ ...state, active: preset.id })}
          />
        ))}
        {state.custom && (
          <Swatch
            name="自定义"
            palette={dynamicPalette(state.custom)}
            selected={state.active === CUSTOM_ID}
            onClick={() => commit({ ...state, active: CUSTOM_ID })}
          />
        )}
      </div>

      <div className="flex items-center gap-2 pt-5">
        <h4 className="min-w-0 flex-1 text-sm font-medium text-[var(--text)]">
          自定义
        </h4>
        <button
          type="button"
          aria-label="恢复默认主题"
          onClick={() => commit({ ...state, active: DEFAULT_PRESET_ID })}
          className="inline-flex min-h-9 shrink-0 items-center rounded-full border border-[var(--border)] px-3.5 text-sm text-[var(--text)]"
        >
          恢复默认
        </button>
      </div>

      <div className="flex items-center gap-4 pt-3">
        <SeedDisc
          seed={seed}
          onChange={(hue, intensity) =>
            setSeed(seedFromHue(hue, intensity, seed.scheme))
          }
        />
        <div className="min-w-0 flex-1">
          <div
            role="group"
            aria-label="明暗"
            className="flex items-center gap-0.5 rounded-full bg-[var(--sidebar)] p-1"
          >
            {(
              [
                ["light", "浅色", Sun],
                ["dark", "深色", Moon],
              ] as const
            ).map(([key, label, Icon]) => {
              const active = seed.scheme === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-label={`${label}配色`}
                  aria-pressed={active}
                  onClick={() => setSeed({ ...seed, scheme: key as Scheme })}
                  className={`flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-full text-sm whitespace-nowrap ${
                    active
                      ? "bg-[var(--surface)] font-medium text-[var(--accent-strong)] shadow-[var(--shadow-soft)]"
                      : "text-[var(--dim)] hover:text-[var(--text)]"
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" strokeWidth={1.7} />
                  {label}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-4 gap-1.5 pt-3">
            {SEED_DOTS.map((dot) => {
              const hueGap = Math.min(
                Math.abs(seed.hue - dot.hue),
                360 - Math.abs(seed.hue - dot.hue),
              );
              const selected =
                state.active === CUSTOM_ID &&
                hueGap < 2 &&
                Math.abs(seed.intensity - dot.intensity) < 0.03;
              return (
                <button
                  key={dot.name}
                  type="button"
                  aria-label={`种子色：${dot.name}`}
                  aria-pressed={selected}
                  onClick={() =>
                    setSeed(seedFromHue(dot.hue, dot.intensity, seed.scheme))
                  }
                  className="flex min-h-9 items-center justify-center rounded-full"
                >
                  <span
                    aria-hidden="true"
                    style={{ background: seedHex(dot.hue, dot.intensity) }}
                    className={`h-7 w-7 rounded-full border border-[var(--border)] ${
                      selected
                        ? "ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[var(--surface)]"
                        : ""
                    }`}
                  />
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 pt-3">
            <HexField
              hex={seed.seed}
              onChange={(value) =>
                setSeed(seedFromHex(value, seed.scheme, seed.hue))
              }
            />
            <input
              type="color"
              aria-label="系统取色器"
              value={seed.seed}
              onInput={(e) => {
                const value = e.currentTarget.value;
                if (isHex(value)) {
                  setSeed(seedFromHex(value, seed.scheme, seed.hue));
                }
              }}
              className="theme-native h-9 w-10 shrink-0 cursor-pointer"
            />
          </div>
        </div>
      </div>
    </section>
  );
}

/** 色盘正显示的种子：自定义生效时是它自己；预设生效时拿预设的强调色
 *  作种子、背景定明暗，一拖就从当前色味接着走，整页不跳色。 */
function currentSeed(state: ThemeState): SeedTheme {
  if (state.active === CUSTOM_ID && state.custom) return state.custom;
  const preset =
    THEME_PRESETS.find((p) => p.id === state.active) ?? THEME_PRESETS[0];
  const p = presetPalette(preset as (typeof THEME_PRESETS)[number]);
  return seedFromHex(p.accent, schemeOf(p.bg));
}

/** 预设色块：一眼看出整套——侧栏条、底、卡片、正文线、强调与陶土点。 */
function Swatch({
  name,
  palette,
  selected,
  onClick,
}: {
  name: string;
  palette: Palette;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={`主题：${name}`}
      aria-pressed={selected}
      onClick={onClick}
      className="flex min-h-11 flex-col items-center gap-1.5"
    >
      <span
        aria-hidden="true"
        style={{ background: palette.bg }}
        className={`relative flex h-12 w-full overflow-hidden rounded-2xl border border-[var(--border)] ${
          selected
            ? "ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[var(--surface)]"
            : ""
        }`}
      >
        <span style={{ background: palette.sidebar }} className="w-1/4 shrink-0" />
        <span className="flex min-w-0 flex-1 p-1.5">
          <span
            style={{ background: palette.surface }}
            className="flex w-full flex-col justify-center gap-1 rounded-lg px-1.5"
          >
            <span
              style={{ background: palette.text }}
              className="h-1 w-3/4 rounded-full opacity-70"
            />
            <span className="flex items-center gap-1">
              <span
                style={{ background: palette.accent }}
                className="h-2 w-2 rounded-full"
              />
              <span
                style={{ background: palette.vermilion }}
                className="h-2 w-2 rounded-full"
              />
            </span>
          </span>
        </span>
        {selected && (
          <span className="absolute top-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)]">
            <Check className="h-3 w-3" strokeWidth={2.5} />
          </span>
        )}
      </span>
      <span
        className={`text-xs leading-none whitespace-nowrap ${
          selected ? "font-medium text-[var(--text)]" : "text-[var(--dim)]"
        }`}
      >
        {name}
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// 种子色盘：色相圆盘，角度=色相、半径=浓淡（中心近灰、边缘最浓）。
// 指针拖动逐帧回值（捕获指针，拖出盘外也跟手并钳在边缘），键盘方向键
// 同样能调（左右转色相、上下调浓淡）。touch-none 防拖动时抽屉跟着滚。
// 盘面颜色用 theme.ts 的 seedHex 逐 15° 生成，和拖出来的种子色同源，
// 不是另画一套近似色。
// ---------------------------------------------------------------------------

const DISC_BACKGROUND = `radial-gradient(circle closest-side, ${seedHex(148, 0)} 0%, transparent 100%), conic-gradient(${Array.from(
  { length: 25 },
  (_, i) => `${seedHex(i * 15, 1)} ${i * 15}deg`,
).join(", ")})`;

function SeedDisc({
  seed,
  onChange,
}: {
  seed: SeedTheme;
  onChange: (hue: number, intensity: number) => void;
}) {
  const point = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const dx = (e.clientX - r.left - r.width / 2) / (r.width / 2);
    const dy = (e.clientY - r.top - r.height / 2) / (r.height / 2);
    const radius = Math.min(1, Math.hypot(dx, dy));
    // 盘心附近角度读不准，沿用当前色相，圆点不乱甩
    const hue =
      radius < 0.03
        ? seed.hue
        : ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
    onChange(hue, radius);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const clamp = (v: number) => Math.min(1, Math.max(0, v));
    if (e.key === "ArrowLeft") {
      onChange(seed.hue - (e.shiftKey ? 18 : 4), seed.intensity);
    } else if (e.key === "ArrowRight") {
      onChange(seed.hue + (e.shiftKey ? 18 : 4), seed.intensity);
    } else if (e.key === "ArrowUp") {
      onChange(seed.hue, clamp(seed.intensity + 0.05));
    } else if (e.key === "ArrowDown") {
      onChange(seed.hue, clamp(seed.intensity - 0.05));
    } else return;
    e.preventDefault();
  };
  const rad = (seed.hue * Math.PI) / 180;
  return (
    <div
      role="slider"
      aria-label="种子色"
      aria-valuemin={0}
      aria-valuemax={360}
      aria-valuenow={Math.round(seed.hue)}
      tabIndex={0}
      onKeyDown={onKey}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        point(e);
      }}
      onPointerMove={(e) => {
        if (e.buttons > 0) point(e);
      }}
      style={{ background: DISC_BACKGROUND }}
      className="relative h-[152px] w-[152px] shrink-0 touch-none rounded-full border border-[var(--border)] select-none"
    >
      <span
        aria-hidden="true"
        style={{
          left: `${50 + seed.intensity * 50 * Math.sin(rad)}%`,
          top: `${50 - seed.intensity * 50 * Math.cos(rad)}%`,
          background: seed.seed,
        }}
        className="pointer-events-none absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_1px_4px_rgb(0_0_0/0.35)]"
      />
    </div>
  );
}

/** 色值：显示当前值，改到合法的六位十六进制立刻生效。 */
function HexField({
  hex,
  onChange,
}: {
  hex: string;
  onChange: (hex: string) => void;
}) {
  const [draft, setDraft] = useState(hex);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setDraft(hex);
  }, [hex]);
  return (
    <input
      type="text"
      aria-label="色值"
      value={draft}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      onFocus={() => {
        focused.current = true;
      }}
      onBlur={() => {
        focused.current = false;
        setDraft(hex);
      }}
      onChange={(e) => {
        const raw = e.currentTarget.value;
        setDraft(raw);
        const value = raw.startsWith("#") ? raw : `#${raw}`;
        if (isHex(value)) onChange(value.toLowerCase());
      }}
      className="min-h-9 min-w-0 flex-1 rounded-full border border-[var(--border)] bg-[var(--bg)] px-3.5 font-mono text-[var(--text)] uppercase outline-none focus:border-[var(--accent)]"
    />
  );
}
