// 在线更新：检查 → 下载 → 安装 的三段状态机。
//
// 这里既不碰 DOM，也不直接调 Tauri 插件：插件返回的 `Update` 资源由
// `updaterUi.ts` 适配成 `UpdateBackend`，状态机只管「现在在哪一步、进度多少、
// 错误是什么」。这样状态转移能在 L0 测试里跑（见 `updater.test.ts`），
// 界面只负责把状态画出来、把按钮接回 `check/download/install`。
//
// 为什么分成三段而不是一把 `downloadAndInstall`：
// - 下载可能几十兆，进度要看得见；安装会**直接退出进程**（Windows 安装程序接管），
//   两件事混在一起就没法先把「下载完了，要不要现在装」告诉用户；
// - 下载失败可以原地重试，安装失败只能重新开始，把两者拆开错误归因才清楚。

export type UpdatePhase =
  /// 还没查过，或查完用户手动关掉了结果
  | "idle"
  /// 没有更新源（开发构建 / 打包时没烧进公钥）
  | "disabled"
  | "checking"
  /// 已是最新版
  | "uptodate"
  /// 发现新版本，等用户点「下载」
  | "available"
  | "downloading"
  /// 下载并验签完成，等用户点「安装」
  | "ready"
  /// 安装程序已启动：Windows 上进程随即退出，等安装器把我们重新拉起来
  | "installing"
  | "failed";

export interface UpdateInfo {
  version: string;
  /// 发布说明（latest.json 的 notes），可能为空
  notes: string;
  /// RFC 3339 发布时间，可能为空
  date: string;
}

export interface UpdateState {
  phase: UpdatePhase;
  /// 更新源是否配置好：开发构建里插件根本没注册，只有这种情况是 false
  configured: boolean;
  info: UpdateInfo | null;
  /// 已接收字节
  received: number;
  /// 总字节；服务器没给 Content-Length 时是 null，界面上不装作知道
  total: number | null;
  error: string;
  /// 后台自动检查：失败时不在界面上留痕，免得每次启动弹一条红字
  silent: boolean;
}

export interface PendingUpdate {
  info: UpdateInfo;
  /// 下载并回报**累计**进度（不是增量），界面不需要自己累加
  download(onProgress: (received: number, total: number | null) => void): Promise<void>;
  /// 起安装程序。Windows 上这个调用之后当前进程就退了，正常不会返回
  install(): Promise<void>;
  /// 放弃这次更新：释放插件侧持有的资源
  close(): Promise<void>;
}

export interface UpdateBackend {
  configured(): Promise<boolean>;
  check(): Promise<PendingUpdate | null>;
}

const INITIAL: UpdateState = {
  phase: "idle",
  configured: true,
  info: null,
  received: 0,
  total: null,
  error: "",
  silent: false
};

export class Updater {
  private state: UpdateState = { ...INITIAL };
  private pending: PendingUpdate | null = null;
  private busy = false;
  private readonly listeners = new Set<(state: UpdateState) => void>();

  constructor(private readonly backend: UpdateBackend) {}

  /// 只读快照。别在调用方改它：状态只能通过 `set` 换新对象，订阅者才拿得到变化。
  current(): UpdateState {
    return this.state;
  }

  subscribe(listener: (state: UpdateState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /// 检查更新。`silent` 只影响界面怎么对待失败（见 `UpdateState.silent`），
  /// 不改这里的错误处理：异常一律落到 `failed`，由界面决定要不要显示。
  async check(options: { silent?: boolean } = {}): Promise<UpdateState> {
    // 下载/安装中不能插一次检查：插件侧的 update 资源会被换掉，进度就断了
    if (this.busy || this.state.phase === "downloading" || this.state.phase === "installing") {
      return this.state;
    }
    const silent = options.silent === true;
    this.busy = true;
    this.set({ phase: "checking", silent, error: "", received: 0, total: null });
    try {
      // 先问后端更新源在不在：开发构建里插件没注册，`check()` 只会抛个难懂的错。
      // 这里不额外发一次状态通知——`configured` 初值就是 true，没必要为它重画界面。
      const configured = await this.backend.configured();
      if (!configured) {
        this.set({ phase: "disabled", configured: false });
        return this.state;
      }
      const pending = await this.backend.check();
      if (!pending) {
        await this.dropPending();
        this.set({ phase: "uptodate", info: null });
        return this.state;
      }
      await this.dropPending();
      this.pending = pending;
      this.set({ phase: "available", info: pending.info });
    } catch (err) {
      this.set({ phase: "failed", error: errorText(err) });
    } finally {
      this.busy = false;
    }
    return this.state;
  }

  /// 下载更新包。进度事件来自插件，可能是几十毫秒一条，界面自己做节流。
  async download(): Promise<UpdateState> {
    if (this.busy || this.state.phase !== "available" || !this.pending) return this.state;
    this.busy = true;
    this.set({ phase: "downloading", received: 0, total: null, error: "", silent: false });
    try {
      await this.pending.download((received, total) => {
        this.set({ received, total });
      });
      this.set({ phase: "ready" });
    } catch (err) {
      // 下载失败退回 `available`（而不是 `failed`）：手里的 update 资源还在，
      // 用户点一次就能重下，不必重新查版本；错误留在 `error` 里由界面展示。
      this.set({ phase: "available", error: errorText(err), received: 0, total: null });
    } finally {
      this.busy = false;
    }
    return this.state;
  }

  /// 起安装程序。Windows 上安装器一起来本进程就退了，所以这里成功分支不重置 busy，
  /// 也不改状态——界面停在「正在安装」直到窗口消失。
  async install(): Promise<UpdateState> {
    if (this.busy || this.state.phase !== "ready" || !this.pending) return this.state;
    this.busy = true;
    this.set({ phase: "installing", error: "", silent: false });
    try {
      await this.pending.install();
    } catch (err) {
      // 安装失败退回 `ready`：包已经下载并验过签，重试一次安装就行
      this.busy = false;
      this.set({ phase: "ready", error: errorText(err) });
    }
    return this.state;
  }

  private set(patch: Partial<UpdateState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  private async dropPending() {
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    try {
      await pending.close();
    } catch {
      // 关不掉旧资源不影响新的检查结果，插件侧最多留一份内存
    }
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/// 下载进度百分比。总数未知时返回 null——宁可画成不确定进度条，也不编一个 100%。
export function downloadPercent(received: number, total: number | null): number | null {
  if (total === null || !Number.isFinite(total) || total <= 0) return null;
  const percent = Math.floor((received / total) * 100);
  return Math.max(0, Math.min(100, percent));
}

/// 字节数 → 人读的大小（1024 进制）。终端工具里 MB 比 MiB 常见，就不带 i。
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  // 整字节和三位数以上按整数写（512 B / 128 MB），中间量保留一位小数（3.4 MB）
  const text = unit === 0 || value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${text} ${units[unit]}`;
}

/// 状态是否需要用户在标题栏看到（发现新版本、正在下、下好了）：只这三类值得打扰。
export function needsAttention(state: UpdateState): boolean {
  return state.phase === "available" || state.phase === "downloading" || state.phase === "ready";
}
