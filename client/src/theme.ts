// 主题模块（2026-12-16，用户要求护眼预设 + 自定义实时色盘）：全站颜色
// 本来就全部走 theme.css 的 CSS 变量，所以换主题 = 把一整套变量写到
// <html> 的内联样式上，对话/书架/阅读/角色/历史、输入胶囊、面板、弹窗
// 同一帧一起变，不经过 React 重渲染，拖色盘时整页实时跟随也不卡。
// 默认「夜读」护眼暗色（没存过选择时）；「北欧」是 theme.css 本身
// （跟随系统明/暗），选它就是撤掉全部内联变量；
// 其余预设与自定义都是明确配色，不随系统变。自定义是谷歌 Material 3 /
// Material You 式的动态配色（2026-12-16 用户要求，取代逐个控件搭配四色）：
// 只选一个种子色，按 M3 色调体系生成整套角色色（primary/secondary/
// tertiary/neutral/neutralVariant/error 六条色调阶 → 背景、侧栏、卡片、
// 文字、边框、容器、按钮），主线用 primary、NTR 用 tertiary 区分。
// 选择与推导好的变量一起存
// localStorage：index.html 的内联脚本首帧就按存下的变量上色（不闪旧
// 主题），main.tsx 挂载前再按选择重算一遍对齐。

export interface Palette {
  bg: string;
  surface: string;
  text: string;
  accent: string;
  sidebar: string;
  dim: string;
  border: string;
  accentStrong: string;
  onAccent: string;
  accentSoft: string;
  vermilion: string;
  danger: string;
  // 种子色动态配色多出的角色色（预设不带，paletteVars 按对比推导兜底）
  secondary?: string;
  onVermilion?: string;
  onDanger?: string;
}

export type Scheme = "light" | "dark";

interface ThemePreset {
  id: string;
  name: string;
  scheme: Scheme;
  palette: Palette;
}

// 北欧明/暗与 theme.css 的 :root 逐值相同（改一边要改另一边）：色块预览
// 与「从北欧开始自定义」的起点用它，真正生效靠撤内联变量回 CSS。
const NORDIC_LIGHT: Palette = {
  bg: "#f6f4ef", sidebar: "#efebe2", surface: "#fdfcfa", text: "#2e3330",
  dim: "#646c65", border: "#e3ded2", accent: "#5f7161",
  accentStrong: "#435447", onAccent: "#f7f5f0", accentSoft: "#e2e7de",
  vermilion: "#9c5a38", danger: "#a8442c",
};
const NORDIC_DARK: Palette = {
  bg: "#1c1f1d", sidebar: "#171a18", surface: "#242824", text: "#e8e6df",
  dim: "#a8afa5", border: "#313631", accent: "#93a894",
  accentStrong: "#b7c8b4", onAccent: "#1c1f1d", accentSoft: "#2d362e",
  vermilion: "#cf9a72", danger: "#e08a6d",
};

const NORDIC_ID = "nordic";
// 夜间默认护眼（2026-12-26 整理版六.1）：没存过选择时默认「夜读」
// 暗灰绿低对比暖底；存过选择的照存的选择走，不覆盖。北欧仍可切回
// （跟随系统明/暗），恢复默认回到夜读。
export const DEFAULT_PRESET_ID = "night";
export const CUSTOM_ID = "custom";

// 护眼向预设：底色压低亮度、不纯白不纯黑，正文对比约 9:1（北欧约
// 12:1），次要文字仍在 4.5:1 上下，长读不刺眼也读得清。
export const THEME_PRESETS: ThemePreset[] = [
  { id: NORDIC_ID, name: "北欧", scheme: "light", palette: NORDIC_LIGHT },
  {
    id: "rice", name: "米白", scheme: "light",
    palette: {
      bg: "#f4eee1", sidebar: "#ece3d0", surface: "#faf6ec", text: "#4a4033",
      dim: "#716653", border: "#ddd2bd", accent: "#6f7355",
      accentStrong: "#54583f", onAccent: "#faf6ec", accentSoft: "#e4e0cd",
      vermilion: "#9a5a34", danger: "#a8442c",
    },
  },
  {
    id: "grey", name: "浅灰", scheme: "light",
    palette: {
      bg: "#e9eae9", sidebar: "#dfe0df", surface: "#f5f5f4", text: "#3c3f3e",
      dim: "#616664", border: "#d2d4d2", accent: "#5f6d66",
      accentStrong: "#46524b", onAccent: "#f5f5f4", accentSoft: "#dde1dd",
      vermilion: "#96593a", danger: "#a2432c",
    },
  },
  {
    id: "wood", name: "木质", scheme: "light",
    palette: {
      bg: "#efe3d3", sidebar: "#e6d5bd", surface: "#f7efe2", text: "#4b3826",
      dim: "#715a45", border: "#d9c4a6", accent: "#85613c",
      accentStrong: "#684a2b", onAccent: "#f8f1e6", accentSoft: "#e8d9c2",
      vermilion: "#a04a28", danger: "#9e3f24",
    },
  },
  {
    id: "sage", name: "豆沙绿", scheme: "light",
    palette: {
      bg: "#e7ecdf", sidebar: "#dbe3d0", surface: "#f1f4ea", text: "#37402f",
      dim: "#5c6652", border: "#ccd6bf", accent: "#5d7350",
      accentStrong: "#44563a", onAccent: "#f1f4ea", accentSoft: "#d6dfca",
      vermilion: "#965631", danger: "#a2432c",
    },
  },
  {
    id: "mist", name: "雾蓝", scheme: "light",
    palette: {
      bg: "#e6eaed", sidebar: "#dbe1e6", surface: "#f0f3f5", text: "#333c43",
      dim: "#57636c", border: "#cbd3da", accent: "#54707f",
      accentStrong: "#3e5664", onAccent: "#f0f3f5", accentSoft: "#d5dde3",
      vermilion: "#94583a", danger: "#a2432c",
    },
  },
  {
    id: "night", name: "夜读", scheme: "dark",
    palette: {
      bg: "#232823", sidebar: "#1c201c", surface: "#2a2f2a", text: "#d8dcd0",
      dim: "#9aa392", border: "#363c35", accent: "#8fa583",
      accentStrong: "#b3c4a6", onAccent: "#1e241e", accentSoft: "#323a30",
      vermilion: "#cd9670", danger: "#e08a6d",
    },
  },
  {
    id: "warm-grey", name: "暖灰", scheme: "dark",
    palette: {
      bg: "#262320", sidebar: "#201d1a", surface: "#2e2a26", text: "#ddd6cc",
      dim: "#a79c8e", border: "#3a352f", accent: "#b3a284",
      accentStrong: "#cbbc9e", onAccent: "#26211a", accentSoft: "#38322a",
      vermilion: "#cd9670", danger: "#e08a6d",
    },
  },
  {
    id: "deep-brown", name: "深棕", scheme: "dark",
    palette: {
      bg: "#241d18", sidebar: "#1e1813", surface: "#2c241d", text: "#e0d4c4",
      dim: "#ab9a86", border: "#3d3227", accent: "#c19a6b",
      accentStrong: "#d4b183", onAccent: "#2a1f14", accentSoft: "#3a2f22",
      vermilion: "#d08a5f", danger: "#e08a6d",
    },
  },
];

/** 预设当前真正呈现的配色：北欧跟随系统明/暗，其余就是它自己。 */
export function presetPalette(preset: ThemePreset): Palette {
  if (preset.id !== NORDIC_ID) return preset.palette;
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? NORDIC_DARK
    : NORDIC_LIGHT;
}

// ---------------------------------------------------------------------------
// 颜色运算
// ---------------------------------------------------------------------------

type Rgb = [number, number, number];

export function isHex(v: unknown): v is string {
  return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v);
}

function toRgb(hex: string): Rgb {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

function toHex([r, g, b]: Rgb): string {
  const c = (v: number) =>
    Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

function luminance(hex: string): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = toRgb(hex);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** 压在底色上的字色：近白 / 近黑里对比高的那个。 */
function bestOn(bg: string): string {
  return contrast("#fdfcfa", bg) >= contrast("#1f2320", bg)
    ? "#fdfcfa"
    : "#1f2320";
}

// ---------------------------------------------------------------------------
// 自定义：一个种子色 → M3 动态配色整套
//
// 和谷歌 Material You 同一套思路：种子色只提供色相与浓淡，先拆成六条
// 色调阶（primary 种子色相、secondary 同色相低彩度、tertiary 色相 +60°、
// neutral / neutralVariant 带一点种子色味的中性阶、error 固定红），
// 每个界面角色再从对应色调阶上取固定明度的一档——所以换任何种子色，
// 背景/卡片/文字/边框/按钮永远成套协调、对比度永远一样，不用逐个搭配。
// 色彩空间用 OKLCH（与 M3 的 HCT 同为感知均匀，明度定了对比就定了，
// 黄和蓝不会一个刺眼一个发灰）；超出屏幕色域的彩度自动收回色域内。
// 护眼取向：各阶彩度封顶在 M3 Tonal Spot 量级再压一点，浅色背景明度
// 0.925（不纯白）、深色 0.245（不纯黑），种子色再艳也只生成柔和整页。
// 实测（全色相 × 全浓淡脚本扫过）：正文对背景约 9.5:1（深色约 10:1）、
// 次要文字约 5:1、强调/第三色作字与按钮底都在 4.5:1 以上。
// ---------------------------------------------------------------------------

export interface SeedTheme {
  /** 种子色本身（色值输入与色盘圆点显示它） */
  seed: string;
  /** OKLCH 色相 0–360 */
  hue: number;
  /** 浓淡 0–1：色盘中心 0（近灰）到边缘 1（最浓，仍封顶护眼） */
  intensity: number;
  scheme: Scheme;
}

/** 种子色点：一排现成的种子，点中整页立刻成套。 */
export const SEED_DOTS: { name: string; hue: number; intensity: number }[] = [
  { name: "陶土", hue: 35, intensity: 0.75 },
  { name: "琥珀", hue: 75, intensity: 0.8 },
  { name: "鼠尾草", hue: 145, intensity: 0.55 },
  { name: "青瓷", hue: 185, intensity: 0.7 },
  { name: "雾蓝", hue: 240, intensity: 0.7 },
  { name: "紫", hue: 295, intensity: 0.75 },
  { name: "粉", hue: 350, intensity: 0.75 },
  { name: "灰", hue: 148, intensity: 0 },
];

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** OKLCH → hex；彩度超出 sRGB 色域时二分收回刚好能显示的那一档。 */
function oklchHex(l: number, c: number, h: number): string {
  const linear = (chroma: number): Rgb => {
    const rad = (h * Math.PI) / 180;
    const a = chroma * Math.cos(rad);
    const b = chroma * Math.sin(rad);
    const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = l - 0.0894841775 * a - 1.291485548 * b;
    const [lc, mc, sc] = [l_ ** 3, m_ ** 3, s_ ** 3];
    return [
      4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc,
      -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc,
      -0.0041960863 * lc - 0.7034186147 * mc + 1.707614701 * sc,
    ];
  };
  const fits = (rgb: Rgb) => rgb.every((v) => v >= -1e-6 && v <= 1 + 1e-6);
  let rgb = linear(c);
  if (!fits(rgb)) {
    let lo = 0;
    let hi = c;
    for (let i = 0; i < 28; i++) {
      const mid = (lo + hi) / 2;
      if (fits(linear(mid))) lo = mid;
      else hi = mid;
    }
    rgb = linear(lo);
  }
  const encode = (v: number) => {
    const x = clamp01(v);
    return (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055) * 255;
  };
  return toHex([encode(rgb[0]), encode(rgb[1]), encode(rgb[2])]);
}

function hexToOklch(hex: string): { l: number; c: number; h: number } {
  const decode = (v: number) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = toRgb(hex).map(decode) as Rgb;
  const l_ = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m_ = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s_ = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const l = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const bb = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;
  return {
    l,
    c: Math.hypot(a, bb),
    h: ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360,
  };
}

/** 色盘上某个位置的种子色本身（固定明度，浓淡即彩度）。 */
export function seedHex(hue: number, intensity: number): string {
  return oklchHex(0.68, 0.16 * clamp01(intensity), hue);
}

export function seedFromHue(
  hue: number,
  intensity: number,
  scheme: Scheme,
): SeedTheme {
  const h = ((hue % 360) + 360) % 360;
  const t = clamp01(intensity);
  return { seed: seedHex(h, t), hue: h, intensity: t, scheme };
}

/** 任意色值作种子：只取它的色相与浓淡（明度由色调阶决定，和 M3 一样）；
 *  近灰色读不出色相时沿用 fallbackHue，色盘圆点不乱跳。 */
export function seedFromHex(
  hex: string,
  scheme: Scheme,
  fallbackHue = 148,
): SeedTheme {
  const { c, h } = hexToOklch(hex);
  return {
    seed: hex.toLowerCase(),
    hue: c < 0.005 ? fallbackHue : h,
    intensity: clamp01(c / 0.17),
    scheme,
  };
}

export function schemeOf(bg: string): Scheme {
  return luminance(bg) < 0.18 ? "dark" : "light";
}

/** 种子色 → 整套角色色，映射到全站 CSS 变量用的 Palette。 */
export function dynamicPalette(custom: SeedTheme): Palette {
  const { hue, scheme } = custom;
  // 浓淡只缩放各阶彩度；留 8% 地板，近灰种子也有一丝色味不死灰
  const k = 0.08 + 0.92 * clamp01(custom.intensity);
  const primary = { h: hue, c: 0.092 * k };
  const secondary = { h: hue, c: 0.042 * k };
  const tertiary = { h: (hue + 60) % 360, c: 0.076 * k };
  const neutral = { h: hue, c: 0.0155 * k };
  const neutralVariant = { h: hue, c: 0.024 * k };
  const error = { h: 27, c: 0.115 };
  const tone = (p: { h: number; c: number }, l: number, cm = 1) =>
    oklchHex(l, p.c * cm, p.h);

  if (scheme === "light") {
    return {
      // surface / surfaceContainer（侧栏）/ surfaceContainerLowest（卡片）
      bg: tone(neutral, 0.925),
      sidebar: tone(neutral, 0.892, 1.15),
      surface: tone(neutral, 0.962, 0.65),
      // onSurface / 次要文字走 secondary 阶（带种子色味的灰）/ outlineVariant
      text: tone(neutral, 0.335, 0.9),
      dim: tone(secondary, 0.488, 0.8),
      border: tone(neutralVariant, 0.842),
      // primary / 更深一档的 primary（选中字、光标）/ onPrimary / primaryContainer
      accent: tone(primary, 0.472),
      accentStrong: tone(primary, 0.398),
      onAccent: tone(primary, 0.978, 0.12),
      accentSoft: tone(primary, 0.885, 0.42),
      secondary: tone(secondary, 0.472),
      // NTR = tertiary，与主线 primary 永远差 60° 色相
      vermilion: tone(tertiary, 0.472),
      onVermilion: tone(tertiary, 0.978, 0.12),
      danger: tone(error, 0.495),
      onDanger: tone(error, 0.978, 0.09),
    };
  }
  return {
    bg: tone(neutral, 0.245),
    sidebar: tone(neutral, 0.212),
    surface: tone(neutral, 0.288, 0.9),
    text: tone(neutral, 0.848, 0.7),
    dim: tone(secondary, 0.668, 0.8),
    border: tone(neutralVariant, 0.368),
    // 深色下 primary/tertiary 抬到亮档、按钮字压回暗档（M3 dark 同法）
    accent: tone(primary, 0.745, 0.85),
    accentStrong: tone(primary, 0.825, 0.7),
    onAccent: tone(primary, 0.238, 0.5),
    accentSoft: tone(primary, 0.342, 0.55),
    secondary: tone(secondary, 0.745),
    vermilion: tone(tertiary, 0.745, 0.9),
    onVermilion: tone(tertiary, 0.238, 0.5),
    danger: oklchHex(0.755, 0.095, 27),
    onDanger: oklchHex(0.238, 0.04, 27),
  };
}

function paletteVars(p: Palette, scheme: Scheme): Record<string, string> {
  const [r, g, b] = scheme === "dark" ? [0, 0, 0] : toRgb(p.text);
  const shade = (a: number) => `rgb(${r} ${g} ${b} / ${a})`;
  return {
    "--bg": p.bg,
    "--sidebar": p.sidebar,
    "--surface": p.surface,
    "--text": p.text,
    "--dim": p.dim,
    "--border": p.border,
    "--accent": p.accent,
    "--accent-strong": p.accentStrong,
    "--on-accent": p.onAccent,
    "--accent-soft": p.accentSoft,
    "--secondary": p.secondary ?? p.dim,
    "--clay": p.vermilion,
    "--danger": p.danger,
    "--on-danger": p.onDanger ?? bestOn(p.danger),
    "--vermilion": p.vermilion,
    "--on-vermilion": p.onVermilion ?? bestOn(p.vermilion),
    "--shadow-soft":
      scheme === "dark"
        ? `0 1px 2px ${shade(0.2)}, 0 8px 24px ${shade(0.25)}`
        : `0 1px 2px ${shade(0.04)}, 0 8px 24px ${shade(0.06)}`,
    "--shadow-composer":
      scheme === "dark"
        ? `0 2px 6px ${shade(0.28)}, 0 12px 32px ${shade(0.38)}`
        : `0 2px 6px ${shade(0.06)}, 0 12px 32px ${shade(0.1)}`,
  };
}

const VAR_NAMES = Object.keys(paletteVars(NORDIC_LIGHT, "light"));

// ---------------------------------------------------------------------------
// 应用 + 持久化
// ---------------------------------------------------------------------------

const THEME_KEY = "jx-theme";

export interface ThemeState {
  /** 预设 id 或 CUSTOM_ID */
  active: string;
  /** 选过的种子色；没选过为 null（切去预设也不丢） */
  custom: SeedTheme | null;
}

/** 存下的自定义：种子色新格式直接用；旧四色格式（逐个控件搭配那版）
 *  拿它的强调色作种子、背景定明暗，迁过来不丢用户调过的色味。 */
function parseCustom(c: unknown): SeedTheme | null {
  if (!c || typeof c !== "object") return null;
  const v = c as Record<string, unknown>;
  if (isHex(v.seed)) {
    const scheme: Scheme = v.scheme === "dark" ? "dark" : "light";
    if (
      typeof v.hue === "number" &&
      Number.isFinite(v.hue) &&
      typeof v.intensity === "number" &&
      Number.isFinite(v.intensity)
    ) {
      return {
        seed: v.seed.toLowerCase(),
        hue: ((v.hue % 360) + 360) % 360,
        intensity: clamp01(v.intensity),
        scheme,
      };
    }
    return seedFromHex(v.seed, scheme);
  }
  if (isHex(v.accent) && isHex(v.bg)) {
    return seedFromHex(v.accent, schemeOf(v.bg));
  }
  return null;
}

export function loadThemeState(): ThemeState {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (raw) {
      const v = JSON.parse(raw) as { active?: unknown; custom?: unknown };
      const custom = parseCustom(v.custom);
      const active =
        v.active === CUSTOM_ID && custom
          ? CUSTOM_ID
          : THEME_PRESETS.some((p) => p.id === v.active)
            ? (v.active as string)
            : DEFAULT_PRESET_ID;
      return { active, custom };
    }
  } catch {
    // 存储不可用 / 数据坏了：回默认
  }
  return { active: DEFAULT_PRESET_ID, custom: null };
}

// 换色期间压住全部过渡（theme.css 的 .theme-switching）：按钮本有
// 0.2s 背景过渡，不压的话底色瞬间变、按钮慢慢褪，拖色盘时整页
// 拖泥带水、点预设像闪。最后一次换色后 150ms 放开，拖动中一直压着。
let switchingTimer: ReturnType<typeof setTimeout> | null = null;

function paint(vars: Record<string, string> | null, scheme: Scheme | null) {
  const root = document.documentElement;
  root.classList.add("theme-switching");
  if (switchingTimer) clearTimeout(switchingTimer);
  switchingTimer = setTimeout(() => root.classList.remove("theme-switching"), 150);
  for (const name of VAR_NAMES) {
    const value = vars?.[name];
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  }
  root.style.colorScheme = scheme ?? "";
  // index.html 内联脚本首帧给 <html> 写了内联底色，这里跟着走
  root.style.background = vars?.["--bg"] ?? "";
  // 宿主边缘色与底色一致；回北欧时恢复 index.html 的两个值
  const metas = document.querySelectorAll<HTMLMetaElement>(
    'meta[name="theme-color"]',
  );
  metas.forEach((m) => {
    m.content =
      vars?.["--bg"] ??
      (m.media.includes("dark") ? NORDIC_DARK.bg : NORDIC_LIGHT.bg);
  });
}

/** 按选择算出整套变量、立刻上色并存下（存下的变量供首帧脚本用）。 */
export function applyThemeState(state: ThemeState) {
  let vars: Record<string, string> | null = null;
  let scheme: Scheme | null = null;
  if (state.active === CUSTOM_ID && state.custom) {
    scheme = state.custom.scheme;
    vars = paletteVars(dynamicPalette(state.custom), scheme);
  } else {
    const preset = THEME_PRESETS.find((p) => p.id === state.active);
    if (preset && preset.id !== NORDIC_ID) {
      scheme = preset.scheme;
      vars = paletteVars(preset.palette, scheme);
    }
  }
  paint(vars, scheme);
  try {
    localStorage.setItem(THEME_KEY, JSON.stringify({ ...state, vars, scheme }));
  } catch {
    // 存储不可用时本次会话内仍生效
  }
}

/** main.tsx 挂载前调用：按存下的选择重算对齐（首帧脚本已先上过色）。 */
export function applyStoredTheme() {
  applyThemeState(loadThemeState());
}
