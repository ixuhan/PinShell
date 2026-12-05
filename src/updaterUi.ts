// 在线更新的界面层：全局设置「关于」区块 + 标题栏更新角标 + 启动后的静默检查。
//
// 分工：`updater.ts` 管状态转移，这里只做三件事——
// 1. 把 `@tauri-apps/plugin-updater` 的 `Update` 资源适配成 `UpdateBackend`；
// 2. 把状态画成 DOM（按钮显隐、进度条、发布说明），文案走 `t()`；
// 3. 启动 3 秒后做一次静默检查，失败不打扰用户，成功有更新就亮角标。
//
// Windows 上 `install()` 会启动安装程序并**让当前进程退出**（NSIS passive 模式），
// 所以安装成功分支没有「安装完成」这种状态可画：窗口直接消失，装完自动重开。

import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { check, type DownloadEvent, type Update } from "@tauri-apps/plugin-updater";
import { onLocaleChange, t } from "./i18n";
import {
  Updater,
  downloadPercent,
  formatBytes,
  needsAttention,
  type PendingUpdate,
  type UpdateBackend,
  type UpdateState
} from "./updater";

export interface UpdaterUiDeps {
  /// 点标题栏角标时打开全局设置
  openSettings(): void;
}

export interface UpdaterUiHandle {
  /// 设置弹窗打开时刷一次（版本号可能比装配晚到）
  refresh(): void;
  /// 启动后的后台检查，默认延迟 3 秒，错过首帧高峰
  autoCheck(delayMs?: number): void;
}

/// 真后端：检查超时 30 秒，免得断网时按钮一直转；下载不设总超时——
/// 安装包几十兆，慢网下按总时长砍会把「还在下载」误判成失败，进度条本身就是活性证明。
const CHECK_TIMEOUT_MS = 30_000;

function tauriBackend(): UpdateBackend {
  return {
    configured: () => invoke<boolean>("updater_configured"),
    check: async () => {
      const update: Update | null = await check({ timeout: CHECK_TIMEOUT_MS });
      if (!update) return null;
      const pending: PendingUpdate = {
        info: {
          version: update.version,
          notes: (update.body ?? "").trim(),
          date: update.date ?? ""
        },
        download: async (onProgress) => {
          // 插件给的是「增量」，状态机要「累计」：在这里换算，别让界面记两份账
          let received = 0;
          let total: number | null = null;
          await update.download((event: DownloadEvent) => {
            if (event.event === "Started") {
              total = event.data.contentLength ?? null;
              onProgress(received, total);
            } else if (event.event === "Progress") {
              received += event.data.chunkLength;
              onProgress(received, total);
            }
          });
        },
        install: () => update.install(),
        close: () => update.close()
      };
      return pending;
    }
  };
}

export function setupUpdaterUi(deps: UpdaterUiDeps): UpdaterUiHandle {
  const versionEl = document.getElementById("settings-version") as HTMLSpanElement;
  const checkBtn = document.getElementById("settings-check-update") as HTMLButtonElement;
  const downloadBtn = document.getElementById("update-download") as HTMLButtonElement;
  const installBtn = document.getElementById("update-install") as HTMLButtonElement;
  const statusEl = document.getElementById("update-status") as HTMLSpanElement;
  const progressEl = document.getElementById("update-progress") as HTMLDivElement;
  const fillEl = document.getElementById("update-progress-fill") as HTMLDivElement;
  const notesEl = document.getElementById("update-notes") as HTMLPreElement;
  const hintEl = document.getElementById("update-hint") as HTMLParagraphElement;
  const badge = document.getElementById("update-badge") as HTMLButtonElement;
  const badgeText = document.getElementById("update-badge-text") as HTMLSpanElement;

  const updater = new Updater(tauriBackend());
  let version = "";
  let frame = 0;
  let autoCheckQueued = false;

  /// 进度事件可能几十毫秒一条：合并到一帧里画，避免每条都触发一次布局。
  function scheduleRender() {
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  }

  function statusText(state: UpdateState): string {
    switch (state.phase) {
      case "disabled":
        return t("globalSettings.notConfigured");
      case "checking":
        return t("globalSettings.checking");
      case "uptodate":
        return t("globalSettings.upToDate");
      case "available":
        if (state.error) return t("globalSettings.downloadFailed", { error: state.error });
        return state.info ? t("globalSettings.updateAvailable", { version: state.info.version }) : "";
      case "downloading": {
        const percent = downloadPercent(state.received, state.total);
        if (percent === null) {
          return t("globalSettings.downloadingUnknown", { size: formatBytes(state.received) });
        }
        return t("globalSettings.downloading", {
          percent,
          size: formatBytes(state.received),
          total: formatBytes(state.total ?? 0)
        });
      }
      case "ready":
        if (state.error) return t("globalSettings.installFailed", { error: state.error });
        return t("globalSettings.downloaded");
      case "installing":
        return t("globalSettings.installing");
      case "failed":
        // 静默检查失败不在这里留痕：用户没主动点，就别在设置里摆一条红字
        return state.silent ? "" : t("globalSettings.updateFailed", { error: state.error });
      default:
        return "";
    }
  }

  function render() {
    const state = updater.current();
    versionEl.textContent = version ? t("globalSettings.version", { version }) : "";

    statusEl.textContent = statusText(state);
    // 静默检查的失败不标红：用户没点过，红字只会吓人
    const showError = state.error !== "" && !(state.phase === "failed" && state.silent);
    statusEl.classList.toggle("err", showError);

    // 进度条：下载中按百分比；总数未知时切成不确定动画，别装作知道进度
    const percent = downloadPercent(state.received, state.total);
    const showProgress = state.phase === "downloading" || state.phase === "ready";
    progressEl.hidden = !showProgress;
    progressEl.classList.toggle("indeterminate", state.phase === "downloading" && percent === null);
    fillEl.style.width = state.phase === "ready" ? "100%" : percent === null ? "" : `${percent}%`;

    // 发布说明只在「有新版本 / 正在下 / 下好了」这几步有意义
    const notes = state.info?.notes ?? "";
    const showNotes = notes !== "" && (state.phase === "available" || state.phase === "downloading" || state.phase === "ready");
    notesEl.textContent = showNotes ? notes : "";
    notesEl.hidden = !showNotes;

    const busy = state.phase === "downloading" || state.phase === "installing";
    const canCheck = state.phase !== "disabled" && state.phase !== "available" && state.phase !== "ready" && !busy;
    checkBtn.hidden = !canCheck;
    checkBtn.disabled = state.phase === "checking";
    checkBtn.textContent = state.phase === "failed" ? t("globalSettings.retry") : t("globalSettings.checkUpdate");

    downloadBtn.hidden = state.phase !== "available";
    // 下载失败后按钮就是「重试下载」：错误说明在上面的状态行里
    downloadBtn.textContent = state.error ? t("globalSettings.retryDownload") : t("globalSettings.download");
    installBtn.hidden = state.phase !== "ready";
    installBtn.textContent = state.error ? t("globalSettings.retryInstall") : t("globalSettings.installAndRestart");

    // 只有「下好了」和「正在装」两个阶段需要这句提醒，其他阶段是噪音
    hintEl.hidden = state.phase !== "ready" && state.phase !== "installing";
    hintEl.textContent = state.phase === "installing"
      ? t("globalSettings.installingHint")
      : state.phase === "ready" ? t("globalSettings.installHint") : "";

    badge.hidden = !needsAttention(state);
    if (!badge.hidden) {
      const v = state.info?.version ?? "";
      badgeText.textContent = state.phase === "downloading"
        ? t("titlebar.updateDownloading", { percent: downloadPercent(state.received, state.total) ?? 0 })
        : t("titlebar.updateBadge", { version: v });
      badge.title = state.phase === "downloading" || state.phase === "ready"
        ? t("titlebar.updateOpen", { version: v })
        : t("globalSettings.updateAvailable", { version: v });
    }
  }

  checkBtn.addEventListener("click", () => void updater.check());
  downloadBtn.addEventListener("click", () => void updater.download());
  installBtn.addEventListener("click", () => void updater.install());
  badge.addEventListener("click", () => {
    deps.openSettings();
    // 「关于」是设置的最后一节：窗口矮的时候先滚过去，别让用户自己找
    window.requestAnimationFrame(() => {
      notesEl.closest(".settings-section")?.scrollIntoView({ block: "nearest" });
    });
  });

  updater.subscribe(scheduleRender);
  onLocaleChange(() => scheduleRender());

  void getVersion()
    .then((value) => {
      version = value;
    })
    .catch(() => {
      version = "";
    })
    .finally(scheduleRender);

  return {
    refresh() {
      scheduleRender();
    },
    autoCheck(delayMs = 3000) {
      if (autoCheckQueued) return;
      autoCheckQueued = true;
      window.setTimeout(() => void updater.check({ silent: true }), delayMs);
    }
  };
}
