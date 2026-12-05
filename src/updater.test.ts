import { describe, expect, it } from "vitest";
import {
  Updater,
  downloadPercent,
  formatBytes,
  needsAttention,
  type PendingUpdate,
  type UpdateBackend,
  type UpdateInfo
} from "./updater";

function info(version = "0.2.0"): UpdateInfo {
  return { version, notes: "修复串口断开重连", date: "2026-12-01T00:00:00Z" };
}

interface FakePending extends PendingUpdate {
  downloadCalls: number;
  installCalls: number;
  closeCalls: number;
  /// 让测试手动决定下载什么时候完成、报什么错
  emit(progress: [number, number | null]): void;
  finish(): void;
  failDownload(message: string): void;
  failInstall(message: string): void;
}

function fakePending(): FakePending {
  let progress: ((received: number, total: number | null) => void) | null = null;
  let resolveDownload: (() => void) | null = null;
  let rejectDownload: ((err: Error) => void) | null = null;
  let rejectInstall: ((err: Error) => void) | null = null;

  const pending: FakePending = {
    info: info(),
    downloadCalls: 0,
    installCalls: 0,
    closeCalls: 0,
    download(onProgress) {
      pending.downloadCalls += 1;
      progress = onProgress;
      return new Promise<void>((resolve, reject) => {
        resolveDownload = resolve;
        rejectDownload = reject;
      });
    },
    install() {
      pending.installCalls += 1;
      return new Promise<void>((_resolve, reject) => {
        rejectInstall = reject;
      });
    },
    close() {
      pending.closeCalls += 1;
      return Promise.resolve();
    },
    emit([received, total]) {
      progress?.(received, total);
    },
    finish() {
      resolveDownload?.();
    },
    failDownload(message) {
      rejectDownload?.(new Error(message));
    },
    failInstall(message) {
      rejectInstall?.(new Error(message));
    }
  };
  return pending;
}

function backend(overrides: Partial<UpdateBackend> = {}) {
  const calls = { check: 0, configured: 0 };
  const configuredImpl = overrides.configured ?? (async () => true);
  const checkImpl = overrides.check ?? (async () => fakePending());
  const port: UpdateBackend = {
    configured: async () => {
      calls.configured += 1;
      return configuredImpl();
    },
    check: async () => {
      calls.check += 1;
      return checkImpl();
    }
  };
  return { port, calls };
}

/// 把微任务队列跑干净：状态机每个 await 之间都要让出，测试才好逐段断言。
async function settle() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe("Updater 状态机", () => {
  it("检查到新版本后停在 available，并带上版本与说明", async () => {
    const updater = new Updater(backend().port);
    expect(updater.current().phase).toBe("idle");
    await updater.check();
    expect(updater.current().phase).toBe("available");
    expect(updater.current().info?.version).toBe("0.2.0");
    expect(updater.current().info?.notes).toContain("串口");
  });

  it("没有新版本时是 uptodate，且不留 info", async () => {
    const updater = new Updater(backend({ check: async () => null }).port);
    await updater.check();
    expect(updater.current().phase).toBe("uptodate");
    expect(updater.current().info).toBeNull();
  });

  it("没配更新源时进 disabled，不报错也不去查", async () => {
    const local = backend({ configured: async () => false });
    const updater = new Updater(local.port);
    await updater.check();
    expect(updater.current().phase).toBe("disabled");
    expect(updater.current().configured).toBe(false);
    expect(local.calls.check).toBe(0);
  });

  it("检查抛错落到 failed；静默检查标记 silent 交给界面决定要不要显示", async () => {
    const updater = new Updater(
      backend({
        check: async () => {
          throw new Error("network down");
        }
      }).port
    );
    await updater.check({ silent: true });
    expect(updater.current().phase).toBe("failed");
    expect(updater.current().error).toBe("network down");
    expect(updater.current().silent).toBe(true);
  });

  it("下载中把进度累计值透到状态，完成进 ready", async () => {
    const pending = fakePending();
    const updater = new Updater(backend({ check: async () => pending }).port);
    await updater.check();
    const downloading = updater.download();
    await settle();
    expect(updater.current().phase).toBe("downloading");

    pending.emit([512 * 1024, 4 * 1024 * 1024]);
    expect(updater.current().received).toBe(512 * 1024);
    expect(updater.current().total).toBe(4 * 1024 * 1024);

    pending.finish();
    await downloading;
    expect(updater.current().phase).toBe("ready");
    expect(pending.downloadCalls).toBe(1);
  });

  it("下载失败退回 available，留着 update 资源可以原地重下", async () => {
    const pending = fakePending();
    let checks = 0;
    const updater = new Updater(
      backend({
        check: async () => {
          checks += 1;
          return pending;
        }
      }).port
    );
    await updater.check();

    const first = updater.download();
    await settle();
    pending.failDownload("connection reset");
    await first;
    expect(updater.current().phase).toBe("available");
    expect(updater.current().error).toBe("connection reset");
    expect(updater.current().received).toBe(0);

    // 再点一次下载直接重下，不再查版本
    const second = updater.download();
    await settle();
    expect(pending.downloadCalls).toBe(2);
    expect(updater.current().phase).toBe("downloading");
    expect(checks).toBe(1);
    pending.finish();
    await second;
  });

  it("安装失败退回 ready，包已下载过可以直接重试安装", async () => {
    const pending = fakePending();
    const updater = new Updater(backend({ check: async () => pending }).port);
    await updater.check();
    const downloading = updater.download();
    await settle();
    pending.finish();
    await downloading;

    const installing = updater.install();
    await settle();
    expect(updater.current().phase).toBe("installing");
    expect(pending.installCalls).toBe(1);

    pending.failInstall("installer missing");
    await installing;
    expect(updater.current().phase).toBe("ready");
    expect(updater.current().error).toBe("installer missing");

    void updater.install();
    await settle();
    expect(pending.installCalls).toBe(2);
    expect(updater.current().phase).toBe("installing");
  });

  it("下载中不接受新的检查，避免换掉手里的 update 资源", async () => {
    const pending = fakePending();
    const local = backend({ check: async () => pending });
    const updater = new Updater(local.port);
    await updater.check();
    const downloading = updater.download();
    await settle();
    await updater.check();
    expect(local.calls.check).toBe(1);
    expect(updater.current().phase).toBe("downloading");
    pending.finish();
    await downloading;
  });

  it("重新检查时会关掉上一次的 update 资源", async () => {
    const first = fakePending();
    const second = fakePending();
    const queue = [first, second];
    const updater = new Updater(backend({ check: async () => queue.shift() ?? null }).port);
    await updater.check();
    await updater.check();
    expect(first.closeCalls).toBe(1);
    expect(second.closeCalls).toBe(0);
    expect(updater.current().info?.version).toBe("0.2.0");
  });

  it("订阅者拿到每一步的新状态", async () => {
    const seen: string[] = [];
    const updater = new Updater(backend().port);
    updater.subscribe((state) => seen.push(state.phase));
    await updater.check();
    expect(seen).toEqual(["checking", "available"]);
  });
});

describe("进度与大小换算", () => {
  it("总数未知时不编造百分比", () => {
    expect(downloadPercent(1024, null)).toBeNull();
    expect(downloadPercent(1024, 0)).toBeNull();
  });

  it("百分比向下取整并夹在 0 到 100 之间", () => {
    expect(downloadPercent(0, 1000)).toBe(0);
    expect(downloadPercent(999, 1000)).toBe(99);
    expect(downloadPercent(1000, 1000)).toBe(100);
    expect(downloadPercent(2000, 1000)).toBe(100);
    expect(downloadPercent(-5, 1000)).toBe(0);
  });

  it("字节按 1024 进制换成人读的单位", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(3.4 * 1024 * 1024)).toBe("3.4 MB");
    expect(formatBytes(128 * 1024 * 1024)).toBe("128 MB");
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe("2 GB");
  });

  it("只有发现新版本、下载中、下载完成才值得在标题栏提醒", () => {
    const state = new Updater(backend().port).current();
    expect(needsAttention({ ...state, phase: "available" })).toBe(true);
    expect(needsAttention({ ...state, phase: "downloading" })).toBe(true);
    expect(needsAttention({ ...state, phase: "ready" })).toBe(true);
    expect(needsAttention({ ...state, phase: "checking" })).toBe(false);
    expect(needsAttention({ ...state, phase: "idle" })).toBe(false);
  });
});
