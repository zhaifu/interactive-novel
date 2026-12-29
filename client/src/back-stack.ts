// 移动端返回的层级模型（2026-12-26 改版，用户实测：切换十几次
// 页面后，移动端返回要按十几次才能彻底退出）。
//
// 旧模型把每次切页都压一层浏览器历史（出发地点栈），切几次就叠
// 几层，返回只能一层层往回走。新模型不记「从哪来」，只数当前
// 界面有几层可退：
//
// - 顶级页面（主线／NTR／联想／阅读／角色／历史）之间切换是
//   replace，不压层；切十几次也只算「不在主页」一层。
// - 真正的下钻层才各占一层：重新开始确认框、覆盖层（书架／
//   指令／设置，三者互斥、同时只开一个）、侧栏（与覆盖层互斥，
//   打开覆盖层自动收栏）。侧栏里切页后侧栏还开着，点右边空白
//   只收栏、停留在当前页（上一版修的跳页问题不回潮）。
// - 不在主页（联想／阅读／角色／历史）占一层：返回回主页
//   （当前正文页，主线或 NTR）。
//
// 于是返回顺序固定：关确认框 → 关覆盖层 → 收侧栏 → 回主页 →
// 再返回退出空间。层数最多 2（下钻层＋不在主页），退出最多
// 按三下。App.tsx 按层数同步浏览器历史条目数（多退少补），
// 系统返回键／返回手势与左边缘右滑走同一条路。

export interface BackLayers {
  /** 重新开始确认框开着。 */
  dialog: boolean;
  /** 覆盖层（书架／内部指令／设置）开着。 */
  overlay: boolean;
  /** 侧栏开着。 */
  sidebar: boolean;
  /** 当前不在主页（联想／阅读／角色／历史）。 */
  awayFromHome: boolean;
}

/** 当前界面有几层可退，也就是该占几条浏览器历史。 */
export function backDepth(layers: BackLayers): number {
  return (
    (layers.dialog ? 1 : 0) +
    (layers.overlay ? 1 : 0) +
    (layers.sidebar ? 1 : 0) +
    (layers.awayFromHome ? 1 : 0)
  );
}

type BackAction =
  | "close-dialog"
  | "close-overlay"
  | "close-sidebar"
  | "go-home"
  | "none";

/** 按一次返回该退哪一层：下钻层先关，最后回主页；主页且无
 *  下钻层时 "none"——不拦截，浏览器／宿主直接退出空间。 */
export function nextBackAction(layers: BackLayers): BackAction {
  if (layers.dialog) return "close-dialog";
  if (layers.overlay) return "close-overlay";
  if (layers.sidebar) return "close-sidebar";
  if (layers.awayFromHome) return "go-home";
  return "none";
}

/** 把浏览器历史条目数同步到目标层数：层数变多就补压，变少就
 *  用 history.back() 消费多余条目（那些 popstate 由调用方按
 *  consume 计数忽略）。consume 不超过现有条目数——条目还没
 *  补上时手动退层，不能误退到宿主历史把空间退掉。 */
export function historySync(
  currentEntries: number,
  targetDepth: number,
): { push: number; consume: number } {
  const diff = targetDepth - currentEntries;
  if (diff > 0) return { push: diff, consume: 0 };
  if (diff < 0) {
    return { push: 0, consume: Math.min(-diff, currentEntries) };
  }
  return { push: 0, consume: 0 };
}
