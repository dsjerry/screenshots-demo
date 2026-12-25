import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * 截图历史的纯存储核心（不依赖 Electron，便于用 /tmp 脚本隔离验证）。
 *
 * 负责：
 * - 加载持久化索引用同一个 Promise 服务启动 / 列表 / 首次写入（上层 history.ts 持有该 Promise）；
 * - 缺失索引（首次运行）与损坏索引（保留原文件 + 从 images/ 恢复）的区分；
 * - 所有写操作（新增 / 删除 / 淘汰 / 迁移 / 策略切换）同一条串行队列；
 * - 分配 id 时取「索引 next」与「现存最大 id + 1」的较大值，写图片用独占创建（wx）重试；
 * - 先写图片再原子替换索引（临时文件 + rename），提交成功后才更新内存、广播并清理淘汰项；
 * - 索引提交失败时保留旧列表并回收本次新增文件；
 * - 启动时识别 images/ 里没进索引的残留文件，优先保留可恢复数据。
 */

export const SESSION_MAX = 20;
export const PERSIST_MAX_ENTRIES = 200;
export const PERSIST_MAX_BYTES = 500 * 1024 * 1024;

/** 索引里落盘的条目元数据（不含像素） */
export interface StoredMeta {
  id: number;
  width: number;
  height: number;
  time: number;
  app?: string;
  size: number;
}

/** 内存里的条目：session 形态带 png，persistent 形态带 file */
export interface Entry extends StoredMeta {
  png?: Buffer;
  file?: string;
}

export interface HistoryChangePayload {
  version: number;
  affectedIds: number[];
}

export interface HistoryListInfo {
  id: number;
  width: number;
  height: number;
  time: number;
  app?: string;
}

export interface HistoryWriteResult {
  ok: boolean;
  id?: number;
  error?: string;
  /** off 策略下不记录，不算失败 */
  skipped?: boolean;
}

export interface HistoryActionResult {
  ok: boolean;
  error?: string;
  canceled?: boolean;
  path?: string;
}

export interface HistorySnapshotData {
  version: number;
  entries: HistoryListInfo[];
  /** 当前条目占用字节数（上层据此拼「已用 / 上限」摘要） */
  totalBytes: number;
  /** 需要提示用户的历史异常（索引损坏已备份恢复 / 目录清理失败等） */
  notice?: string;
}

export interface CoreLimits {
  sessionMax: number;
  persistMaxEntries: number;
  persistMaxBytes: number;
}

export interface CoreOptions {
  /** userData/shot-history */
  rootDir: string;
  onChange?: (payload: HistoryChangePayload) => void;
  /** 容量上限（默认见上方常量；隔离验证可注入较小值） */
  limits?: Partial<CoreLimits>;
}

export interface PushInput {
  png: Buffer;
  width: number;
  height: number;
  time: number;
  app?: string;
}

interface ScannedFile {
  id: number;
  file: string;
  size: number;
  time: number;
}

/** 从 PNG 头部读尺寸（IHDR）：恢复残留文件时无需解整张图 */
export function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) return null;
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

/**
 * 编号分配：取「索引 next」与「现存最大编号 + 1」的较大值。
 * 现存编号包含索引条目与磁盘上已存在的 images/<id>.png（残留文件可能尚未入索引）。
 */
export function allocateNextId(
  rawNext: unknown,
  entries: readonly { id: number }[],
  fileIds: readonly number[] = [],
): number {
  const maxEntry = entries.reduce((max, e) => (Number.isFinite(e.id) ? Math.max(max, e.id) : max), 0);
  const maxFile = fileIds.reduce((max, id) => (Number.isFinite(id) ? Math.max(max, id) : max), 0);
  const next = typeof rawNext === 'number' && Number.isInteger(rawNext) && rawNext > 0 ? rawNext : 1;
  return Math.max(next, maxEntry + 1, maxFile + 1);
}

/** 按时间倒序（同一毫秒用 id 倒序兜底，与 unshift 的新旧顺序一致） */
export function sortByTimeDesc<T extends { time: number; id: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => b.time - a.time || b.id - a.id);
}

export interface CapsResult {
  kept: Entry[];
  evicted: Entry[];
}

/**
 * 超出张数 / 字节上限时从最旧（列表尾部）开始淘汰。
 * 返回新列表与被淘汰项，不修改原数组 —— 调用方在索引提交成功后才落地并清理文件。
 */
export function enforceCaps(entries: readonly Entry[], maxEntries: number, maxBytes: number): CapsResult {
  const kept = [...entries];
  const evicted: Entry[] = [];
  let bytes = kept.reduce((sum, e) => sum + e.size, 0);
  while (kept.length > 0 && (kept.length > maxEntries || bytes > maxBytes)) {
    const old = kept.pop();
    if (!old) break;
    bytes -= old.size;
    evicted.push(old);
  }
  return { kept, evicted };
}

export function toStoredMeta(e: StoredMeta): StoredMeta {
  const meta: StoredMeta = {
    id: e.id,
    width: e.width,
    height: e.height,
    time: e.time,
    size: e.size,
  };
  if (e.app !== undefined) meta.app = e.app;
  return meta;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hasCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code;
}

function normalizeMeta(value: unknown): StoredMeta | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const { id, width, height, time, size } = raw;
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null;
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) return null;
  if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return null;
  if (typeof time !== 'number' || !Number.isFinite(time)) return null;
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return null;
  const app = typeof raw.app === 'string' ? raw.app : undefined;
  const meta: StoredMeta = { id, width, height, time, size };
  if (app !== undefined) meta.app = app;
  return meta;
}

type IndexRead =
  { status: 'missing' } | { status: 'ok'; next: unknown; entries: StoredMeta[] } | { status: 'corrupt'; error: string };

export class HistoryStore {
  private readonly rootDir: string;
  private readonly imagesDir: string;
  private readonly indexPath: string;
  private readonly onChange?: (payload: HistoryChangePayload) => void;
  private readonly limits: CoreLimits;

  private entries: Entry[] = [];
  private nextId = 1;
  private version = 0;
  private mode: 'session' | 'persistent' = 'session';
  /** 损坏索引无法备份时禁止写入，避免把原文件覆盖成空库 */
  private writeBlocked = false;
  private notice: string | undefined;
  private tmpSeq = 0;

  private queueTail: Promise<void> = Promise.resolve();

  constructor(options: CoreOptions) {
    this.rootDir = options.rootDir;
    this.imagesDir = path.join(this.rootDir, 'images');
    this.indexPath = path.join(this.rootDir, 'index.json');
    this.onChange = options.onChange;
    this.limits = {
      sessionMax: options.limits?.sessionMax ?? SESSION_MAX,
      persistMaxEntries: options.limits?.persistMaxEntries ?? PERSIST_MAX_ENTRIES,
      persistMaxBytes: options.limits?.persistMaxBytes ?? PERSIST_MAX_BYTES,
    };
  }

  // --------------------------------------------------------------- 加载

  /** 非持久化策略启动：不留任何盘上痕迹（隐私原则） */
  async initNonPersistent(): Promise<void> {
    this.mode = 'session';
    this.entries = [];
    this.nextId = 1;
    this.version = 0;
    this.writeBlocked = false;
    try {
      await fs.rm(this.rootDir, { recursive: true, force: true });
      this.notice = undefined;
    } catch (err) {
      this.notice = `清理历史目录失败：${errorMessage(err)}`;
    }
  }

  /** 持久化策略启动：恢复索引、区分缺失/损坏、识别残留文件并尽量恢复 */
  async loadPersistent(): Promise<void> {
    this.mode = 'persistent';
    this.version = 0;
    this.writeBlocked = false;
    try {
      const read = await this.readIndex();
      const corrupt = read.status === 'corrupt';
      const metas = read.status === 'ok' ? read.entries : [];
      const scan = await this.scanImages();

      const fileMap = new Map<number, ScannedFile>();
      for (const f of scan.files) fileMap.set(f.id, f);

      const restored: Entry[] = [];
      const referenced = new Set<number>();
      for (const meta of metas) {
        if (referenced.has(meta.id)) continue;
        const f = fileMap.get(meta.id);
        if (!f) continue; // 索引有、文件没了：丢
        restored.push({ ...meta, size: f.size, file: f.file });
        referenced.add(meta.id);
      }

      // 启动时识别残留文件：images/ 里有、索引里没有的 PNG 优先恢复而非删除
      const leftovers = scan.files.filter((f) => !referenced.has(f.id));
      const adopted: Entry[] = [];
      for (const f of leftovers) {
        let buf: Buffer;
        try {
          buf = await fs.readFile(f.file);
        } catch {
          continue;
        }
        const dim = pngSize(buf);
        if (!dim) continue; // 无法识别的文件原样保留，不删
        adopted.push({
          id: f.id,
          width: dim.width,
          height: dim.height,
          time: f.time,
          size: f.size,
          file: f.file,
        });
      }

      const entries = sortByTimeDesc([...restored, ...adopted]);
      const next = allocateNextId(read.status === 'ok' ? read.next : undefined, entries, [scan.maxId]);
      let dirty = adopted.length > 0;
      let notice: string | undefined;

      if (corrupt) {
        const preserved = await this.preserveCorruptIndex();
        if (preserved.error !== undefined) {
          this.writeBlocked = true;
          notice =
            `历史索引已损坏，但无法备份原文件（${preserved.error}）；` +
            `已从图片文件恢复 ${adopted.length} 张，为避免覆盖原索引已暂停写入。`;
        } else {
          notice = `历史索引已损坏，已备份原索引为 ${preserved.name}，并已从图片文件恢复 ${adopted.length} 张。`;
        }
        dirty = true;
      } else if (adopted.length > 0) {
        notice = `已从残留图片文件恢复 ${adopted.length} 张历史记录。`;
      }

      this.entries = entries;
      this.nextId = next;
      this.notice = notice;

      if (dirty && !this.writeBlocked) {
        try {
          await this.writeIndexAtomic(this.entries, this.nextId);
        } catch (err) {
          this.notice = `${notice ?? '恢复历史索引失败'}（写入恢复索引失败：${errorMessage(err)}，当前仅在内存保留）`;
        }
      }
    } catch (err) {
      // 加载出现未预期异常：保留保护模式，绝不把空列表当成恢复结果写回磁盘
      this.entries = [];
      this.nextId = 1;
      this.writeBlocked = true;
      this.notice = `加载历史失败：${errorMessage(err)}；为保护原数据已暂停写入。`;
    }
  }

  private async readIndex(): Promise<IndexRead> {
    let text: string;
    try {
      text = await fs.readFile(this.indexPath, 'utf8');
    } catch (err) {
      if (hasCode(err, 'ENOENT')) return { status: 'missing' };
      return { status: 'corrupt', error: errorMessage(err) };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 'corrupt', error: 'JSON 解析失败' };
    }
    if (!parsed || typeof parsed !== 'object') return { status: 'corrupt', error: '索引不是对象' };
    const raw = parsed as Record<string, unknown>;
    if (!Array.isArray(raw.entries)) return { status: 'corrupt', error: '索引缺少 entries 数组' };
    const entries: StoredMeta[] = [];
    for (const item of raw.entries) {
      const meta = normalizeMeta(item);
      if (meta) entries.push(meta);
    }
    return { status: 'ok', next: raw.next, entries };
  }

  private async scanImages(): Promise<{ files: ScannedFile[]; maxId: number }> {
    let names: string[];
    try {
      names = await fs.readdir(this.imagesDir);
    } catch {
      return { files: [], maxId: 0 };
    }
    const files: ScannedFile[] = [];
    let maxId = 0;
    for (const name of names) {
      const match = /^(\d+)\.png$/i.exec(name);
      if (!match) continue;
      const id = Number(match[1]);
      if (!Number.isInteger(id) || id <= 0) continue;
      maxId = Math.max(maxId, id);
      const file = path.join(this.imagesDir, name);
      try {
        const st = await fs.stat(file);
        if (!st.isFile() || st.size <= 0) continue;
        files.push({ id, file, size: st.size, time: Math.round(st.mtimeMs) });
      } catch {
        // 读不到 stat 的文件跳过（保留在磁盘上不删）
      }
    }
    return { files, maxId };
  }

  /** 保留损坏的原索引：优先改名备份，失败再复制备份；两者都失败则禁止写入 */
  private async preserveCorruptIndex(): Promise<{ name?: string; error?: string }> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = path.join(this.rootDir, `index.json.corrupt-${stamp}.json`);
    try {
      await fs.rename(this.indexPath, backup);
      return { name: path.basename(backup) };
    } catch (err) {
      if (hasCode(err, 'ENOENT')) return { name: '(已不存在)' };
      try {
        await fs.copyFile(this.indexPath, backup);
        return { name: path.basename(backup) };
      } catch (copyErr) {
        return { error: errorMessage(copyErr) };
      }
    }
  }

  // --------------------------------------------------------------- 写队列

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(task, task);
    this.queueTail = run.then(
      (): void => undefined,
      (): void => undefined,
    );
    return run;
  }

  /** 等待当前写事务完成（列表 / 缩略图读取前调用） */
  async waitForIdle(): Promise<void> {
    let tail = this.queueTail;
    for (;;) {
      await tail;
      if (tail === this.queueTail) return;
      tail = this.queueTail;
    }
  }

  private emitChange(payload: HistoryChangePayload): void {
    try {
      this.onChange?.(payload);
    } catch {
      // 通知失败不影响已提交的数据
    }
  }

  // --------------------------------------------------------------- 新增

  /** 新增条目：session 形态直接进内存环，persistent 形态写文件 + 原子提交索引 */
  async add(input: PushInput, policy: 'session' | 'persistent'): Promise<HistoryWriteResult> {
    return this.enqueue(async () => {
      if (policy === 'session') return this.addSession(input);
      return this.addPersistent(input);
    });
  }

  private addSession(input: PushInput): HistoryWriteResult {
    const id = this.nextId++;
    const entry: Entry = {
      id,
      width: input.width,
      height: input.height,
      time: input.time,
      app: input.app,
      size: input.png.byteLength,
      png: input.png,
    };
    const { kept, evicted } = enforceCaps([entry, ...this.entries], this.limits.sessionMax, Number.POSITIVE_INFINITY);
    this.entries = kept;
    this.mode = 'session';
    this.version++;
    this.emitChange({ version: this.version, affectedIds: [id, ...evicted.map((e) => e.id)] });
    return { ok: true, id };
  }

  private async addPersistent(input: PushInput): Promise<HistoryWriteResult> {
    if (this.writeBlocked) {
      return { ok: false, error: this.notice ?? '历史索引处于保护状态，暂不可写入' };
    }
    let created: { id: number; file: string } | null = null;
    try {
      const allocated = await this.writeNewImage(input.png);
      created = allocated;
      const entry: Entry = {
        id: allocated.id,
        width: input.width,
        height: input.height,
        time: input.time,
        app: input.app,
        size: input.png.byteLength,
        file: allocated.file,
      };
      const { kept, evicted } = enforceCaps(
        [entry, ...this.entries],
        this.limits.persistMaxEntries,
        this.limits.persistMaxBytes,
      );
      const nextNext = Math.max(allocated.id + 1, allocateNextId(this.nextId, kept));
      // 先以临时索引原子替换旧索引；失败则旧列表与旧索引保持不变
      await this.writeIndexAtomic(kept, nextNext);
      // 提交成功：落地内存、广播，再清理淘汰项
      this.entries = kept;
      this.nextId = nextNext;
      this.mode = 'persistent';
      this.version++;
      this.emitChange({ version: this.version, affectedIds: [entry.id, ...evicted.map((e) => e.id)] });
      for (const old of evicted) {
        if (old.file) await fs.rm(old.file, { force: true }).catch((): void => undefined);
      }
      return { ok: true, id: entry.id };
    } catch (err) {
      // 回收本次新增文件，避免留下未进索引的孤儿
      if (created) await fs.rm(created.file, { force: true }).catch(() => {});
      return { ok: false, error: errorMessage(err) };
    }
  }

  /** 独占创建 images/<id>.png；同名文件存在（xx）时递增编号重试 */
  private async writeNewImage(png: Buffer): Promise<{ id: number; file: string }> {
    await fs.mkdir(this.imagesDir, { recursive: true });
    let id = this.nextId;
    for (let attempt = 0; attempt < 100000; attempt++) {
      const file = this.imagePath(id);
      try {
        await fs.writeFile(file, png, { flag: 'wx' });
        return { id, file };
      } catch (err) {
        if (hasCode(err, 'EEXIST')) {
          id++;
          continue;
        }
        throw err;
      }
    }
    throw new Error('无法分配可用的历史编号');
  }

  // --------------------------------------------------------------- 删除

  async remove(id: number): Promise<HistoryActionResult> {
    return this.enqueue(async () => {
      const index = this.entries.findIndex((e) => e.id === id);
      if (index < 0) return { ok: true };
      const target = this.entries[index];
      const nextEntries = this.entries.filter((_, i) => i !== index);
      if (this.mode === 'persistent' || target.file) {
        if (this.writeBlocked) {
          return { ok: false, error: this.notice ?? '历史索引处于保护状态，暂不可修改' };
        }
        try {
          await this.writeIndexAtomic(nextEntries, this.nextId);
        } catch (err) {
          return { ok: false, error: errorMessage(err) };
        }
      }
      this.entries = nextEntries;
      this.version++;
      this.emitChange({ version: this.version, affectedIds: [id] });
      if (target.file) await fs.rm(target.file, { force: true }).catch((): void => undefined);
      return { ok: true };
    });
  }

  // --------------------------------------------------------------- 策略切换

  /** 切到 off/session：删除整个应用历史目录并清空内存 */
  async clearForPolicy(): Promise<HistoryActionResult> {
    return this.enqueue(async () => {
      try {
        await fs.rm(this.rootDir, { recursive: true, force: true });
      } catch (err) {
        // 清理失败：保留原列表与原文件，允许用户重试
        return { ok: false, error: errorMessage(err) };
      }
      const oldIds = this.entries.map((e) => e.id);
      this.entries = [];
      this.nextId = 1;
      this.mode = 'session';
      this.writeBlocked = false;
      this.notice = undefined;
      this.version++;
      this.emitChange({ version: this.version, affectedIds: oldIds });
      return { ok: true };
    });
  }

  /**
   * 切到 persistent：把当前会话条目一次性按时间倒序提交为持久化历史。
   * 一次性排序 + 一次索引原子提交，避免逐项头插导致倒序；失败回滚本次写入的文件。
   */
  async migrateToPersistent(): Promise<HistoryActionResult> {
    return this.enqueue(async () => {
      const source = sortByTimeDesc(this.entries);
      const oldIds = this.entries.map((e) => e.id);
      const written: string[] = [];
      try {
        // 之前非持久化策略可能有残留目录：迁移以当前内存会话为准，先清掉旧目录
        await fs.rm(this.rootDir, { recursive: true, force: true });
        await fs.mkdir(this.imagesDir, { recursive: true });
        if (source.length === 0) {
          this.entries = [];
          this.nextId = 1;
          this.mode = 'persistent';
          this.writeBlocked = false;
          this.version++;
          this.emitChange({ version: this.version, affectedIds: oldIds });
          return { ok: true };
        }

        const candidates: Entry[] = [];
        const used = new Set<number>();
        let next = 1;
        for (const item of source) {
          let id = item.id;
          if (!Number.isInteger(id) || id <= 0 || used.has(id)) id = next;
          used.add(id);
          next = Math.max(next, id + 1);
          candidates.push({ ...item, id });
        }
        const { kept } = enforceCaps(candidates, this.limits.persistMaxEntries, this.limits.persistMaxBytes);
        const writtenEntries: Entry[] = [];
        for (const item of kept) {
          let png: Buffer | null = item.png ?? null;
          if (!png && item.file) {
            png = await fs.readFile(item.file).catch((): null => null);
          }
          if (!png || png.byteLength === 0) continue; // 像素丢失的条目不迁移
          let id = item.id;
          let file = '';
          for (let attempt = 0; attempt < 100000; attempt++) {
            file = this.imagePath(id);
            try {
              await fs.writeFile(file, png, { flag: 'wx' });
              break;
            } catch (err) {
              if (hasCode(err, 'EEXIST')) {
                id++;
                file = '';
                continue;
              }
              throw err;
            }
          }
          if (!file) throw new Error('无法分配可用的历史编号');
          written.push(file);
          next = Math.max(next, id + 1);
          writtenEntries.push({
            id,
            width: item.width,
            height: item.height,
            time: item.time,
            app: item.app,
            size: png.byteLength,
            file,
          });
        }
        const nextNext = Math.max(next, allocateNextId(0, writtenEntries));
        await this.writeIndexAtomic(writtenEntries, nextNext);
        this.entries = writtenEntries;
        this.nextId = nextNext;
        this.mode = 'persistent';
        this.writeBlocked = false;
        this.notice = undefined;
        this.version++;
        this.emitChange({ version: this.version, affectedIds: writtenEntries.map((e) => e.id) });
        return { ok: true };
      } catch (err) {
        for (const file of written) await fs.rm(file, { force: true }).catch(() => {});
        // 保留内存会话条目不变，策略切换失败可重试
        return { ok: false, error: errorMessage(err) };
      }
    });
  }

  // --------------------------------------------------------------- 读取

  async snapshot(): Promise<HistorySnapshotData> {
    await this.waitForIdle();
    const data: HistorySnapshotData = {
      version: this.version,
      entries: this.entries.map((e) => {
        const info: HistoryListInfo = { id: e.id, width: e.width, height: e.height, time: e.time };
        if (e.app !== undefined) info.app = e.app;
        return info;
      }),
      totalBytes: this.entries.reduce((sum, e) => sum + (Number.isFinite(e.size) ? e.size : 0), 0),
    };
    if (this.notice !== undefined) data.notice = this.notice;
    return data;
  }

  async count(): Promise<number> {
    await this.waitForIdle();
    return this.entries.length;
  }

  /** 取条目与像素：等待当前事务完成后再读，避免读到提交一半的状态 */
  async getEntry(id: number): Promise<{ entry: Entry; png: Buffer } | null> {
    await this.waitForIdle();
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return null;
    let png: Buffer | null = entry.png ?? null;
    if (!png && entry.file) {
      png = await fs.readFile(entry.file).catch((): null => null);
    }
    return { entry, png: png ?? Buffer.alloc(0) };
  }

  // --------------------------------------------------------------- 落盘

  private imagePath(id: number): string {
    return path.join(this.imagesDir, `${id}.png`);
  }

  /** 写临时索引再 rename 原子替换旧索引；失败时清理临时文件并抛出 */
  private async writeIndexAtomic(entries: readonly Entry[], next: number): Promise<void> {
    await fs.mkdir(this.rootDir, { recursive: true });
    const tmp = `${this.indexPath}.tmp-${process.pid}-${++this.tmpSeq}`;
    const data = JSON.stringify({ next, entries: entries.map(toStoredMeta) });
    try {
      await fs.writeFile(tmp, data, 'utf8');
      await fs.rename(tmp, this.indexPath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }
}
