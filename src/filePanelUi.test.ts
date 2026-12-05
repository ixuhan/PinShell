// @vitest-environment happy-dom
// 文件面板的自动刷新节拍：这条链路最容易坏的地方是「一次被挡就永久停摆」。
// 呼吸标识是 CSS 动画，跟定时器无关，所以链路断掉时它照动不误——用户看到的是
// 「灯还在闪，时间却一直停在某一秒」。这里用假定时器钉住：弹菜单期间暂停、
// 菜单关掉之后必须自己恢复，不依赖任何外部事件来重排。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { closePopupMenu, showPopupMenu } from "./popupMenu";
import { setupFilePanel } from "./filePanelUi";
import type { FsListing } from "./filePanel";

function listing(name: string): FsListing {
  return {
    path: "C:\\work",
    parent: "C:\\",
    total: 1,
    hidden_count: 0,
    truncated: false,
    entries: [
      {
        name,
        kind: "file",
        link: false,
        size: 12,
        modified_ms: Date.now(),
        created_ms: null,
        hidden: false
      }
    ]
  };
}

function mountDom() {
  // 只放 filePanelUi 真会去查的那些元素：多一个都没有
  document.body.innerHTML = `
    <aside id="sidebar"></aside>
    <aside id="files">
      <section id="files-panel">
        <div class="panel-head">
          <button id="files-toggle" type="button"><span id="files-chevron"></span></button>
        </div>
        <div id="files-main" class="panel-body">
          <button id="files-expand" type="button" hidden></button>
          <button id="files-mode" type="button"></button>
          <button id="files-sort" type="button"></button>
          <button id="files-refresh" type="button"></button>
          <button id="files-hidden" type="button"></button>
          <button id="files-auto" type="button"></button>
          <div id="files-path"></div>
          <div id="files-refreshed" hidden></div>
          <div id="files-list" tabindex="-1"></div>
          <div id="files-foot"></div>
        </div>
        <div id="files-height"></div>
      </section>
      <div id="files-resizer"></div>
    </aside>
  `;
}

function el<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

type Panel = ReturnType<typeof setupFilePanel>;
let panel: Panel;

/// 让挂起的 promise（invoke → reload → render）跑完，再推进假定时器。
async function flush(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
}

function listCalls() {
  return mocks.invoke.mock.calls.filter(([command]) => command === "fs_list").length;
}

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  mountDom();
  let name = "a.txt";
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "fs_list") {
      name = name === "a.txt" ? "b.txt" : "a.txt";
      return listing(name);
    }
    return undefined;
  });
  panel = setupFilePanel({
    sessionId: () => "s1",
    cwdOf: () => "C:\\work",
    fillInput: () => {},
    layoutChanged: () => {}
  });
  panel.selectSession("s1");
  await flush(1);
  // 打开自动刷新：和用户点按钮完全同一条路径
  el<HTMLButtonElement>("files-auto").click();
  await flush(1);
});

afterEach(() => {
  closePopupMenu();
  vi.useRealTimers();
});

describe("文件面板自动刷新", () => {
  it("开着自动刷新就按周期反复拉目录，刷新时间跟着变", async () => {
    const before = listCalls();
    await flush(1000);
    const after = listCalls();
    expect(after).toBeGreaterThan(before);

    const refreshed = el("files-refreshed");
    expect(refreshed.hidden).toBe(false);
    expect(refreshed.textContent ?? "").not.toBe("");
    expect(el<HTMLButtonElement>("files-auto").classList.contains("on")).toBe(true);

    await flush(3000);
    expect(listCalls()).toBeGreaterThan(after + 1);
  });

  it("弹着菜单时暂停读盘，菜单关掉后自己恢复（不会永久停摆）", async () => {
    const before = listCalls();
    const menu = showPopupMenu({ x: 10, y: 10 }, [{ label: "占位" }]);

    // 菜单开着：跳数照走，但不能真的去读盘
    await flush(5000);
    expect(listCalls()).toBe(before);
    expect(menu.element.isConnected).toBe(true);

    closePopupMenu();
    // 关掉后最多一个重试周期就该继续刷新——这里没有任何外部事件来叫醒它
    await flush(1000);
    expect(listCalls()).toBeGreaterThan(before);
    el<HTMLButtonElement>("files-refresh").click();
    await flush(1);
    expect(listCalls()).toBeGreaterThan(before + 1);
  });

  it("面板整栏收起时停掉定时器，展开后按周期继续", async () => {
    panel.setCollapsed(true);
    await flush(1);
    const parked = listCalls();
    await flush(5000);
    expect(listCalls()).toBe(parked);

    panel.setCollapsed(false);
    await flush(1);
    // 展开时手里还有上次的列表，不额外立刻拉一次，只把定时器接回来
    const resumed = listCalls();
    expect(resumed).toBe(parked);
    await flush(1000);
    expect(listCalls()).toBeGreaterThan(parked);

    const resumedAt = listCalls();
    await flush(2000);
    expect(listCalls()).toBeGreaterThan(resumedAt);
  });
});
