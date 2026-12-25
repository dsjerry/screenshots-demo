/**
 * Electron accelerator 与界面显示的互转（纯逻辑，HUD 与 /tmp 验证脚本共用）。
 *
 * 平台判定由调用方传入（渲染端用 navigator.platform），这里不碰 DOM / Electron。
 */

/**
 * Electron accelerator → 平台原生写法：mac 用 ⌃⌥⇧⌘ 符号（Apple 顺序），
 * 其余平台原样（Ctrl+Shift+A）。修饰键大小写与别名（Super / Cmd /
 * CommandOrControl…）统一归一后映射。
 */
export function formatAccelerator(acc: string, isMac: boolean): string {
  if (!isMac) return acc;
  const SYMBOL: Record<string, string> = {
    ctrl: '⌃',
    control: '⌃',
    alt: '⌥',
    option: '⌥',
    shift: '⇧',
    super: '⌘',
    cmd: '⌘',
    command: '⌘',
    commandorcontrol: '⌘',
    cmdorctrl: '⌘',
  };
  const ORDER = ['⌃', '⌥', '⇧', '⌘'];
  const tokens = acc.split('+');
  const key = tokens.pop() ?? '';
  const syms = [...new Set(tokens.map((m) => SYMBOL[m.toLowerCase()] ?? m))].sort(
    (a, b) => ORDER.indexOf(a) - ORDER.indexOf(b),
  );
  return syms.join('') + key;
}

/** KeyboardEvent 里与本模块相关的字段（方便验证脚本构造） */
export interface KeyComboInput {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/** 键盘事件 → Electron accelerator；不含修饰键或按键无法映射时返回 null */
export function acceleratorFromKey(e: KeyComboInput): string | null {
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.metaKey) parts.push('Super');
  if (e.shiftKey) parts.push('Shift');
  const named: Record<string, string> = {
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Escape: 'Esc',
    ' ': 'Space',
    Plus: 'Plus',
    Minus: '-',
  };
  let key: string | null = null;
  if (/^[a-z]$/i.test(e.key)) key = e.key.toUpperCase();
  else if (/^[0-9]$/.test(e.key)) key = e.key;
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.key)) key = e.key;
  else if (e.key in named) key = named[e.key];
  if (!key) return null;
  parts.push(key);
  // 全局快捷键必须有修饰键，裸键注册不了
  return parts.length > 1 ? parts.join('+') : null;
}
