// 全局设置：语言、主题与功能栏面板。
//
// 只放**应用级**偏好——终端字号这类跟着会话走的东西在会话设置里。
// 各块内容各自独立：
// - 语言：写 `i18n` 的 locale 并广播，各模块重画自己的文案；
// - 主题：写 `<html data-theme>` 与 localStorage，同时换 xterm 配色；
// - 功能栏：勾选可见面板、调整上下顺序，即时生效（存 localStorage，见 `rightBar.ts`）；
// - 版本与在线更新不在这里：「关于」区块的检查 / 下载 / 安装由 `updaterUi.ts` 接管，
//   这个文件只在弹窗打开时通知它刷一次（`onOpen`）。

import { applyStaticI18n, getLocale, onLocaleChange, setLocale, type Locale } from "./i18n";
import { applyTheme, parseTheme, readTheme, saveTheme, type Theme } from "./theme";
import { enableDialogDrag, resetDialogPosition } from "./modalDrag";
import type { RightBarHandle } from "./rightBarUi";
import type { RightPanel } from "./rightBar";

export interface GlobalSettingsDeps {
  /// 主题变了：让终端换一套 canvas 配色
  themeChanged(theme: Theme): void;
  /// 功能栏：勾选/排序都直接落到它身上（即时生效，没有「取消」）
  rightBar: RightBarHandle;
  /// 弹窗打开了：交给更新模块刷新一次版本号与上次检查结果
  onOpen?(): void;
}

export interface GlobalSettingsHandle {
  open(): void;
  close(): void;
}

export function setupGlobalSettings(deps: GlobalSettingsDeps): GlobalSettingsHandle {
  const overlay = document.getElementById("settings-overlay") as HTMLDivElement;
  const dialog = document.getElementById("settings-dialog") as HTMLElement;
  const closeBtn = document.getElementById("settings-close") as HTMLButtonElement;
  const doneBtn = document.getElementById("settings-done") as HTMLButtonElement;
  const languageSelect = document.getElementById("setting-language") as HTMLSelectElement;
  const themeSelect = document.getElementById("setting-theme") as HTMLSelectElement;
  const panelList = document.getElementById("settings-rightbar") as HTMLUListElement;

  interface PanelRow {
    id: RightPanel;
    element: HTMLLIElement;
    check: HTMLInputElement;
    up: HTMLButtonElement;
    down: HTMLButtonElement;
  }
  const panelRows: PanelRow[] = [...panelList.querySelectorAll<HTMLLIElement>("li[data-panel]")]
    .map((element) => {
      const check = element.querySelector<HTMLInputElement>('input[type="checkbox"]');
      const [up, down] = [...element.querySelectorAll<HTMLButtonElement>("button[data-move]")];
      if (!check || !up || !down) return null;
      return {
        id: element.dataset.panel as RightPanel,
        element,
        check,
        up,
        down
      };
    })
    .filter((row): row is PanelRow => row !== null);

  /// 勾选态、顺序与按钮可用性都跟着功能栏的真实状态走。
  /// 列表里始终是三行（没勾选的也在），↑↓ 移动的是整份顺序。
  function paintPanels() {
    const state = deps.rightBar.state();
    const byId = new Map(panelRows.map((row) => [row.id, row]));
    state.order.forEach((id, index) => {
      const row = byId.get(id);
      if (!row) return;
      panelList.append(row.element);
      row.check.checked = !state.hidden.includes(id);
      row.up.disabled = index === 0;
      row.down.disabled = index === state.order.length - 1;
    });
  }

  for (const row of panelRows) {
    row.check.addEventListener("change", () => {
      deps.rightBar.setVisible(row.id, row.check.checked);
      paintPanels();
    });
    row.up.addEventListener("click", () => {
      deps.rightBar.move(row.id, -1);
      paintPanels();
    });
    row.down.addEventListener("click", () => {
      deps.rightBar.move(row.id, 1);
      paintPanels();
    });
  }

  function paintControls() {
    languageSelect.value = getLocale();
    themeSelect.value = readTheme();
    applyStaticI18n(overlay);
    paintPanels();
    deps.onOpen?.();
  }

  function close() {
    overlay.hidden = true;
  }

  closeBtn.addEventListener("click", close);
  // 标题栏就是拖动把手：与新建串口会话、会话设置、快捷指令几个弹窗同一套手势
  enableDialogDrag(dialog.querySelector("header")!, dialog);
  doneBtn.addEventListener("click", close);
  overlay.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Escape") close();
  });

  languageSelect.addEventListener("change", () => {
    setLocale(languageSelect.value === "en" ? "en" : "zh");
  });
  themeSelect.addEventListener("change", () => {
    const theme = parseTheme(themeSelect.value);
    saveTheme(theme);
    applyTheme(theme);
    deps.themeChanged(theme);
  });

  // 语言一变，这个对话框自己的文案也要跟着换
  onLocaleChange((locale: Locale) => {
    void locale;
    paintControls();
  });

  paintControls();

  return {
    open() {
      paintControls();
      // 每次都回到居中：上次拖到的位置在窗口变小后可能已经在屏幕外
      resetDialogPosition(dialog);
      overlay.hidden = false;
      languageSelect.focus();
    },
    close
  };
}
