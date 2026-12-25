/**
 * 渲染端历史视图的请求序号 / 版本闸门。
 *
 * 历史变更只广播版本与受影响 ID，列表与缩略图按需拉取；快速连续变化时
 * 旧请求可能晚于新请求返回 —— 用递增序号作废在途请求，并用版本号丢弃
 * 版本倒退的旧快照（例如切到「不保留」后旧列表的延迟返回）。
 */
export class HistoryViewSync {
  private seq = 0;
  private version = -1;

  /** 开始新一轮刷新：此前所有在途请求立即失效 */
  begin(): number {
    return ++this.seq;
  }

  /** 快照返回：序号过期或版本倒退时丢弃；通过则记录已应用版本 */
  accept(seq: number, version: number): boolean {
    if (seq !== this.seq || version < this.version) return false;
    this.version = version;
    return true;
  }

  /** 单条图片 / 缩略图请求返回：只认当前轮次 */
  current(seq: number): boolean {
    return seq === this.seq;
  }

  /** 当前已应用的快照版本（供调试 / 断言） */
  get appliedVersion(): number {
    return this.version;
  }
}
