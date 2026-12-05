// @vitest-environment happy-dom
// 更新界面：按钮显隐、文案、进度条与角标的映射关系。
//
// 状态机本身在 `updater.test.ts` 里测；这里用桩插件（`vi.mock` 掉 Tauri 的
// updater / core / app 三个模块）钉住「状态 → DOM」这一层：什么时候露出
// 「下载」「安装并重启」、进度条走多少、发布说明什么时候显示、角标何时出现。

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  invoke: vi.fn(async () => true)
}));

vi.mock("@tauri-apps/plugin-updater", () => ({ check: mocks.check }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.1" }));

import type { DownloadEvent } from "@tauri-apps/plugin-updater";
import { setupUpdaterUi, type UpdaterUiHandle } from "./updaterUi";

function mountDom() {
  document.body.innerHTML = `
    <button id="update-badge" hidden><span id="update-badge-text"></span></button>
    <span id="settings-version"></span>
    <button id="settings-check-update"></button>
    <button id="update-download" hidden></button>
    <button id="update-install" hidden></button>
    <span id="update-status" role="status"></span>
    <div id="update-progress" hidden><div id="update-progress-fill"></div></div>
    <pre id="update-notes" hidden></pre>
    <p id="update-hint" hidden></p>
  `;
}

function el<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

interface FakeUpdate {
  version: string;
  body: string;
  date: string;
  download: ReturnType<typeof vi.fn>;
  install: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  emit(event: DownloadEvent): void;
  finish(): void;
}

/// 桩 `Update` 资源：只保留界面用得到的字段与两个动作。
function fakeUpdate(): FakeUpdate {
  let listener: ((event: DownloadEvent) => void) | null = null;
  let resolveDownload: (() => void) | null = null;
  const update: FakeUpdate = {
    version: "0.2.0",
    body: "修复串口断开重连",
    date: "2026-12-01T00:00:00Z",
    download: vi.fn((onEvent: (event: DownloadEvent) => void) => {
      listener = onEvent;
      return new Promise<void>((resolve) => {
        resolveDownload = resolve;
      });
    }),
    install: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    emit(event) {
      listener?.(event);
    },
    finish() {
      resolveDownload?.();
    }
  };
  return update;
}

let handle: UpdaterUiHandle;

beforeEach(() => {
  mountDom();
  mocks.check.mockReset();
  mocks.invoke.mockReset();
  mocks.invoke.mockResolvedValue(true);
  handle = setupUpdaterUi({ openSettings: vi.fn() });
  handle.refresh();
});

describe("更新界面", () => {
  it("没配更新源时只说明原因，不露检查按钮", async () => {
    mocks.invoke.mockResolvedValue(false);
    mocks.check.mockResolvedValue(null);
    el<HTMLButtonElement>("settings-check-update").click();
    await vi.waitFor(() => expect(el("update-status").textContent).toContain("未配置更新源"));
    expect(el<HTMLButtonElement>("settings-check-update").hidden).toBe(true);
    expect(el<HTMLButtonElement>("update-download").hidden).toBe(true);
  });

  it("已是最新版本时给一句话，标题栏不出现角标", async () => {
    mocks.check.mockResolvedValue(null);
    el<HTMLButtonElement>("settings-check-update").click();
    await vi.waitFor(() => expect(el("update-status").textContent).toContain("最新版本"));
    expect(el<HTMLButtonElement>("update-badge").hidden).toBe(true);
    expect(el("settings-version").textContent).toContain("0.1.1");
  });

  it("发现新版本后露出下载按钮、发布说明与标题栏角标", async () => {
    mocks.check.mockResolvedValue(fakeUpdate());
    el<HTMLButtonElement>("settings-check-update").click();
    await vi.waitFor(() => expect(el<HTMLButtonElement>("update-download").hidden).toBe(false));

    expect(el("update-status").textContent).toContain("0.2.0");
    expect(el("update-notes").hidden).toBe(false);
    expect(el("update-notes").textContent).toContain("串口");
    expect(el<HTMLButtonElement>("update-badge").hidden).toBe(false);
    expect(el("update-badge-text").textContent).toContain("0.2.0");
    // 还没下载，安装按钮不能提前出现
    expect(el<HTMLButtonElement>("update-install").hidden).toBe(true);
  });

  it("下载中进度条按累计字节走，下载完才露出安装按钮", async () => {
    const update = fakeUpdate();
    mocks.check.mockResolvedValue(update);
    el<HTMLButtonElement>("settings-check-update").click();
    await vi.waitFor(() => expect(el<HTMLButtonElement>("update-download").hidden).toBe(false));

    el<HTMLButtonElement>("update-download").click();
    update.emit({ event: "Started", data: { contentLength: 1000 } });
    update.emit({ event: "Progress", data: { chunkLength: 400 } });
    await vi.waitFor(() => expect(el<HTMLDivElement>("update-progress-fill").style.width).toBe("40%"));
    expect(el("update-status").textContent).toContain("40%");
    expect(el("update-progress").hidden).toBe(false);
    // 下载中不许再点检查，避免换掉手里的 update 资源
    expect(el<HTMLButtonElement>("settings-check-update").hidden).toBe(true);

    update.finish();
    await vi.waitFor(() => expect(el<HTMLButtonElement>("update-install").hidden).toBe(false));
    expect(el<HTMLDivElement>("update-progress-fill").style.width).toBe("100%");
    expect(el("update-status").textContent).toContain("下载完成");
    // 安装会退出应用，提醒只在 ready 出现
    expect(el("update-hint").hidden).toBe(false);
  });

  it("点安装直接调用 install；失败退回可重试的安装态", async () => {
    const update = fakeUpdate();
    update.install.mockRejectedValueOnce(new Error("installer missing"));
    mocks.check.mockResolvedValue(update);
    el<HTMLButtonElement>("settings-check-update").click();
    await vi.waitFor(() => expect(el<HTMLButtonElement>("update-download").hidden).toBe(false));
    el<HTMLButtonElement>("update-download").click();
    update.emit({ event: "Started", data: { contentLength: 1000 } });
    update.finish();
    await vi.waitFor(() => expect(el<HTMLButtonElement>("update-install").hidden).toBe(false));

    el<HTMLButtonElement>("update-install").click();
    await vi.waitFor(() => expect(el("update-status").textContent).toContain("installer missing"));
    expect(update.install).toHaveBeenCalledTimes(1);
    // 包已经下好了，重试按钮还在
    expect(el<HTMLButtonElement>("update-install").hidden).toBe(false);
    expect(el<HTMLButtonElement>("update-install").textContent).toContain("重试");
  });

  it("手动检查失败时显示错误，并给「重试」按钮", async () => {
    mocks.check.mockRejectedValue(new Error("network down"));
    el<HTMLButtonElement>("settings-check-update").click();
    await vi.waitFor(() => expect(el("update-status").textContent).toContain("network down"));
    expect(el("update-status").classList.contains("err")).toBe(true);
    expect(el<HTMLButtonElement>("settings-check-update").hidden).toBe(false);
    expect(el<HTMLButtonElement>("settings-check-update").textContent).toContain("重试");
  });

  it("角标点击交给外部打开设置", async () => {
    // 重新挂一份干净的 DOM：上一个实例的监听器还挂在旧节点上，别让两边都收到点击
    mountDom();
    const openSettings = vi.fn();
    handle = setupUpdaterUi({ openSettings });
    mocks.check.mockResolvedValue(fakeUpdate());
    el<HTMLButtonElement>("settings-check-update").click();
    await vi.waitFor(() => expect(el<HTMLButtonElement>("update-badge").hidden).toBe(false));
    el<HTMLButtonElement>("update-badge").click();
    expect(openSettings).toHaveBeenCalledTimes(1);
  });
});
