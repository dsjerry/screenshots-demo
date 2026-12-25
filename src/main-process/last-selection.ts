import type { DisplayLayout, InitialSelection, Rect } from 'electron-snip';

/**
 * 「上次选区」（§4.D）：只保留最近一次成功复制 / 保存 / 钉住时的原始选区与显示器布局。
 *
 * **仅主进程内存**：不落盘，应用重启即清空。布局比对交给 electron-snip
 * （`start({ initialSelection })`）：显示器拔插 / 缩放 / 排列变化或区域无效时，
 * 包侧自动回退普通框选并通知宿主（`onInitialSelectionIgnored`），宿主据此清掉这里。
 */

let lastSelection: InitialSelection | null = null;

/** 矩形是否可用于预选区域：有限数值 + 正宽高（虚拟屏 DIP 可负） */
function isUsableRect(rect: Rect | null | undefined): rect is Rect {
  if (!rect) return false;
  return (
    [rect.x, rect.y, rect.width, rect.height].every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

/** 显示器布局快照是否完整：至少一块屏，每条都带有效边界与正缩放 */
function isUsableLayout(layout: DisplayLayout | null | undefined): layout is DisplayLayout {
  if (!layout || !Array.isArray(layout.displays) || layout.displays.length === 0) return false;
  return layout.displays.every(
    (entry) =>
      !!entry &&
      typeof entry.id === 'number' &&
      Number.isFinite(entry.id) &&
      isUsableRect(entry.bounds) &&
      typeof entry.scale === 'number' &&
      Number.isFinite(entry.scale) &&
      entry.scale > 0,
  );
}

/**
 * 校验并复制一份初始选区；无效返回 null。
 * 回调和 IPC 边界都可能拿到残缺 / 非有限数值，先过这里再交给包。
 */
export function cloneInitialSelection(value: unknown): InitialSelection | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<InitialSelection>;
  if (!isUsableRect(candidate.region) || !isUsableLayout(candidate.layout)) return null;
  const r = candidate.region;
  return {
    region: { x: r.x, y: r.y, width: r.width, height: r.height },
    layout: {
      displays: candidate.layout.displays.map((d) => ({
        id: d.id,
        bounds: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
        scale: d.scale,
      })),
    },
  };
}

/** 记录一次成功动作（copy / save / pin）的选区与布局；无效数据不写入，返回是否写入 */
export function rememberLastSelection(selection: Rect, layout: DisplayLayout): boolean {
  const next = cloneInitialSelection({ region: selection, layout });
  if (!next) return false;
  lastSelection = next;
  return true;
}

/** 读取上次选区（返回副本，调用方改不到内存里的值；没有可用值返回 null） */
export function getLastSelection(): InitialSelection | null {
  return lastSelection ? cloneInitialSelection(lastSelection) : null;
}

/** 当前是否存有可用的上次选区（HUD 菜单项显隐 / 查询接口用） */
export function hasLastSelection(): boolean {
  return lastSelection !== null;
}

/** 清掉内存里的上次选区（布局变化 / 区域无效 / 退出清空） */
export function clearLastSelection(): void {
  lastSelection = null;
}
