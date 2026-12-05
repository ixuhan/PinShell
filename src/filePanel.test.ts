// M4 文件面板的纯逻辑：显示格式、路径拼接与「跟随 / 固定」的目标路径。
// 无 DOM、无 IPC，属于常跑集（L0）。

import { describe, expect, it } from "vitest";
import {
  AUTO_REFRESH_MS,
  AUTO_REFRESH_SLOW_MS,
  AUTO_REFRESH_SLOW_TOTAL,
  autoRefreshDelay,
  autoRefreshWanted,
  blankMenu,
  canAutoRefresh,
  clampMenuPosition,
  clampPanelWidth,
  formatSize,
  formatTime,
  formatFullTime,
  joinPath,
  normalizePanelPrefs,
  normalizePanelStore,
  panelTarget,
  parentPath,
  parseSortDir,
  parseSortField,
  pathSegments,
  rowMenu,
  sameListing,
  sortEntries,
  type FsEntry,
  type FsListing
} from "./filePanel";

function entry(overrides: Partial<FsEntry>): FsEntry {
  return {
    name: "x",
    kind: "file",
    link: false,
    size: 0,
    modified_ms: null,
    created_ms: null,
    hidden: false,
    ...overrides
  };
}

function listing(overrides: Partial<FsListing> = {}): FsListing {
  return {
    path: "C:\\work",
    parent: "C:\\",
    total: 1,
    hidden_count: 0,
    truncated: false,
    entries: [entry({ name: "a.txt", size: 3, modified_ms: 1000 })],
    ...overrides
  };
}

describe("formatSize", () => {
  it("目录与其它类型不显示大小", () => {
    expect(formatSize(entry({ kind: "dir", size: 4096 }))).toBe("");
    expect(formatSize(entry({ kind: "other", size: 4096 }))).toBe("");
  });

  it("按 B / KB / MB / GB 分档，10 以下留一位小数", () => {
    expect(formatSize(entry({ size: 0 }))).toBe("0 B");
    expect(formatSize(entry({ size: 1023 }))).toBe("1023 B");
    expect(formatSize(entry({ size: 1024 }))).toBe("1.0 KB");
    expect(formatSize(entry({ size: 1536 }))).toBe("1.5 KB");
    expect(formatSize(entry({ size: 20 * 1024 }))).toBe("20 KB");
    expect(formatSize(entry({ size: 1024 * 1024 }))).toBe("1.0 MB");
    expect(formatSize(entry({ size: 3.5 * 1024 * 1024 }))).toBe("3.5 MB");
    expect(formatSize(entry({ size: 2 * 1024 * 1024 * 1024 }))).toBe("2.0 GB");
  });
});

describe("formatTime", () => {
  const now = new Date(2026, 10, 17, 20, 0).getTime();

  it("当天只显示时分", () => {
    expect(formatTime(new Date(2026, 10, 17, 18, 5).getTime(), now)).toBe("18:05");
  });

  it("同年跨天显示月日与时分", () => {
    expect(formatTime(new Date(2026, 10, 16, 9, 3).getTime(), now)).toBe("11-16 09:03");
  });

  it("跨年只显示日期", () => {
    expect(formatTime(new Date(2025, 11, 31, 23, 59).getTime(), now)).toBe("2025-12-31");
  });

  it("没有时间就显示空串", () => {
    expect(formatTime(null, now)).toBe("");
    expect(formatTime(Number.NaN, now)).toBe("");
  });
});

describe("formatFullTime", () => {
  it("把年月日时分秒补全（时间列太窄时会省略，悬停提示用完整值）", () => {
    expect(formatFullTime(new Date(2026, 10, 17, 18, 5, 9).getTime())).toBe("2026-11-17 18:05:09");
  });

  it("没有时间就显示空串", () => {
    expect(formatFullTime(null)).toBe("");
    expect(formatFullTime(Number.NaN)).toBe("");
  });
});

describe("joinPath", () => {
  it("根后面不会多出第二个分隔符", () => {
    expect(joinPath("C:\\", "work")).toBe("C:\\work");
    expect(joinPath("C:\\work\\", "src")).toBe("C:\\work\\src");
  });

  it("正斜杠与重复分隔符都按 Windows 显示", () => {
    expect(joinPath("C:/work//", "a.txt")).toBe("C:\\work\\a.txt");
  });

  it("空父路径直接用名字", () => {
    expect(joinPath("", "C:\\work")).toBe("C:\\work");
  });
});

describe("parentPath", () => {
  it("盘符根没有上一级", () => {
    expect(parentPath("C:\\")).toBeNull();
    expect(parentPath("C:\\work")).toBe("C:\\");
    expect(parentPath("C:\\work\\src\\")).toBe("C:\\work");
  });

  it("UNC 共享根没有上一级，共享内的目录照常上翻", () => {
    expect(parentPath("\\\\server\\share")).toBeNull();
    expect(parentPath("\\\\server\\share\\dir")).toBe("\\\\server\\share");
    expect(parentPath("\\\\server\\share\\dir\\deep")).toBe("\\\\server\\share\\dir");
  });

  it("相对路径与空路径不给上一级", () => {
    expect(parentPath("work\\src")).toBe("work");
    expect(parentPath("work")).toBeNull();
    expect(parentPath("")).toBeNull();
  });

  it("读不出来的中文路径也能算出上一级（权限拒绝对话框的退出路径）", () => {
    expect(parentPath("C:\\Users\\96485\\『开始』菜单\\程序")).toBe("C:\\Users\\96485\\『开始』菜单");
  });

  it("正斜杠与重复分隔符先归一化再上翻", () => {
    expect(parentPath("C:/work//src/")).toBe("C:\\work");
  });
});

describe("pathSegments", () => {
  it("盘符根是第一段，后面逐级拼出可点击的完整路径", () => {
    expect(pathSegments("C:\\work\\src")).toEqual([
      { name: "C:", path: "C:\\" },
      { name: "work", path: "C:\\work" },
      { name: "src", path: "C:\\work\\src" }
    ]);
  });

  it("UNC 把 server 与 share 合成一段，点它回到共享根", () => {
    expect(pathSegments("\\\\server\\share\\dir")).toEqual([
      { name: "\\\\server\\share", path: "\\\\server\\share" },
      { name: "dir", path: "\\\\server\\share\\dir" }
    ]);
  });

  it("空路径没有面包屑；正斜杠与重复分隔符先归一化", () => {
    expect(pathSegments("")).toEqual([]);
    expect(pathSegments("C:/work//src/")).toEqual([
      { name: "C:", path: "C:\\" },
      { name: "work", path: "C:\\work" },
      { name: "src", path: "C:\\work\\src" }
    ]);
  });

  it("每一段都指向真实存在的目录前缀", () => {
    const segments = pathSegments("C:\\Users\\96485\\Documents");
    expect(segments.at(-1)?.path).toBe("C:\\Users\\96485\\Documents");
    expect(segments.map((segment) => segment.name)).toEqual(["C:", "Users", "96485", "Documents"]);
  });
});

describe("panelTarget", () => {
  it("跟随模式交给后端按会话 CWD 解析", () => {
    expect(panelTarget("follow", "C:\\work", "C:\\elsewhere")).toBeNull();
  });

  it("固定模式优先用当前停留的路径", () => {
    expect(panelTarget("fixed", "C:\\work", "C:\\pinned")).toBe("C:\\pinned");
  });

  it("固定模式还没导航过就用一次 CWD 起步", () => {
    expect(panelTarget("fixed", "C:\\work", null)).toBe("C:\\work");
  });

  it("什么都没有时返回空，交给后端回退主目录", () => {
    expect(panelTarget("fixed", null, null)).toBeNull();
  });
});

describe("clampPanelWidth", () => {
  it("上限内原样保留", () => {
    expect(clampPanelWidth(300, 1600)).toBe(300);
  });

  it("太窄时取最小宽度", () => {
    expect(clampPanelWidth(40, 1600)).toBe(140);
  });

  it("太宽时先撞 560 的硬上限", () => {
    expect(clampPanelWidth(900, 1600)).toBe(560);
  });

  it("窗口变窄时上限跟着收缩，给终端留 180px", () => {
    expect(clampPanelWidth(500, 800)).toBe(424);
  });

  it("极窄窗口仍保住最小宽度，由用户折叠面板", () => {
    expect(clampPanelWidth(500, 480)).toBe(140);
  });
});

describe("sameListing", () => {
  it("两次结果完全一样就是 true", () => {
    expect(sameListing(listing(), listing())).toBe(true);
  });

  it("没有上一次结果时一律算变化", () => {
    expect(sameListing(null, listing())).toBe(false);
  });

  it("条目名、大小、时间、类型、链接、隐藏任一不同都算变化", () => {
    const base = listing();
    const variants: Partial<FsEntry>[] = [
      { name: "b.txt" },
      { size: 4 },
      { modified_ms: 2000 },
      { kind: "dir" },
      { link: true },
      { hidden: true }
    ];
    for (const variant of variants) {
      const next = listing({ entries: [entry({ name: "a.txt", size: 3, modified_ms: 1000, ...variant })] });
      expect(sameListing(base, next)).toBe(false);
    }
  });

  it("条目顺序变了也算变化", () => {
    const a = listing({
      total: 2,
      entries: [entry({ name: "a" }), entry({ name: "b" })]
    });
    const b = listing({
      total: 2,
      entries: [entry({ name: "b" }), entry({ name: "a" })]
    });
    expect(sameListing(a, b)).toBe(false);
  });

  it("路径、总数、隐藏数、截断标记变化都算变化", () => {
    const base = listing();
    expect(sameListing(base, listing({ path: "C:\\other" }))).toBe(false);
    expect(sameListing(base, listing({ parent: null }))).toBe(false);
    expect(sameListing(base, listing({ total: 2 }))).toBe(false);
    expect(sameListing(base, listing({ hidden_count: 1 }))).toBe(false);
    expect(sameListing(base, listing({ truncated: true }))).toBe(false);
    expect(sameListing(base, listing({ entries: [] }))).toBe(false);
  });
});

describe("排序字段与方向", () => {
  it("方向缺省时名称正序、修改时间倒序（最新优先）", () => {
    expect(parseSortField("modified")).toBe("modified");
    expect(parseSortField("name")).toBe("name");
    expect(parseSortField(null)).toBe("name");
    expect(parseSortField("size")).toBe("name");
    // 旧版本把时间字段存成 created：升级后按修改时间继续排，不能悄悄退回名称排序
    expect(parseSortField("created")).toBe("modified");

    expect(parseSortDir("asc")).toBe("asc");
    expect(parseSortDir("desc")).toBe("desc");
    expect(parseSortDir(null, "name")).toBe("asc");
    expect(parseSortDir(null, "modified")).toBe("desc");
    expect(parseSortDir("sideways", "modified")).toBe("desc");
  });

  it("名称正序按数字大小比较，倒序完全反过来", () => {
    const entries = [
      entry({ name: "file10.txt" }),
      entry({ name: "file2.txt" }),
      entry({ name: "Alpha.txt" })
    ];
    expect(sortEntries(entries, "name", "asc").map((item) => item.name)).toEqual([
      "Alpha.txt",
      "file2.txt",
      "file10.txt"
    ]);
    expect(sortEntries(entries, "name", "desc").map((item) => item.name)).toEqual([
      "file10.txt",
      "file2.txt",
      "Alpha.txt"
    ]);
    // 不改动传入的数组
    expect(entries[0].name).toBe("file10.txt");
  });

  it("修改时间排序时目录始终在前，组内按方向排，缺失时间排在最后", () => {
    const entries = [
      entry({ name: "old.txt", modified_ms: 100 }),
      entry({ name: "new.txt", modified_ms: 300 }),
      entry({ name: "no-time.txt", modified_ms: null }),
      entry({ name: "dir-new", kind: "dir", modified_ms: 200 }),
      entry({ name: "dir-old", kind: "dir", modified_ms: 50 })
    ];
    expect(sortEntries(entries, "modified", "asc").map((item) => item.name)).toEqual([
      "dir-old",
      "dir-new",
      "old.txt",
      "new.txt",
      "no-time.txt"
    ]);
    expect(sortEntries(entries, "modified", "desc").map((item) => item.name)).toEqual([
      "dir-new",
      "dir-old",
      "new.txt",
      "old.txt",
      "no-time.txt"
    ]);
  });

  it("修改时间相同时按名称兜底，方向与当前方向一致", () => {
    const entries = [
      entry({ name: "b.txt", modified_ms: 100 }),
      entry({ name: "a.txt", modified_ms: 100 })
    ];
    expect(sortEntries(entries, "modified", "asc").map((item) => item.name)).toEqual(["a.txt", "b.txt"]);
    expect(sortEntries(entries, "modified", "desc").map((item) => item.name)).toEqual(["b.txt", "a.txt"]);
  });

  it("创建时间不再参与排序：改了创建的旧文件仍按修改时间排在后面", () => {
    const entries = [
      entry({ name: "old-created-new-modified", created_ms: 1, modified_ms: 900 }),
      entry({ name: "new-created-old-modified", created_ms: 900, modified_ms: 100 })
    ];
    expect(sortEntries(entries, "modified", "asc").map((item) => item.name)).toEqual([
      "new-created-old-modified",
      "old-created-new-modified"
    ]);
  });
});

describe("autoRefreshDelay", () => {
  it("普通目录 1 秒，大目录放慢到 10 秒", () => {
    expect(autoRefreshDelay(20, 0)).toBe(AUTO_REFRESH_MS);
    expect(autoRefreshDelay(AUTO_REFRESH_SLOW_TOTAL, 0)).toBe(AUTO_REFRESH_MS);
    expect(autoRefreshDelay(AUTO_REFRESH_SLOW_TOTAL + 1, 0)).toBe(AUTO_REFRESH_SLOW_MS);
  });

  it("连续失败按 2 的幂退避，最多 24 秒", () => {
    expect(autoRefreshDelay(20, 1)).toBe(2000);
    expect(autoRefreshDelay(20, 2)).toBe(4000);
    expect(autoRefreshDelay(20, 3)).toBe(8000);
    expect(autoRefreshDelay(20, 9)).toBe(8000);
    expect(autoRefreshDelay(5000, 2)).toBe(24000);
  });
});

describe("右键菜单", () => {
  it("文件有六项：打开、定位、复制、填入输入条、重命名、删除", () => {
    const items = rowMenu("file");
    expect(items.map((item) => item.command)).toEqual([
      "open",
      "reveal",
      "copy",
      "fill",
      "rename",
      "delete"
    ]);
    expect(items[0].label).toBe("用默认程序打开");
    expect(items.find((item) => item.command === "delete")?.danger).toBe(true);
  });

  it("目录有五项：能打开、定位、复制、重命名与删除", () => {
    const items = rowMenu("dir");
    expect(items.map((item) => item.command)).toEqual([
      "open",
      "reveal",
      "copy",
      "rename",
      "delete"
    ]);
    expect(items[0].label).toBe("打开");
  });

  it("「..」行不提供重命名/删除，标签点明是上级目录", () => {
    const items = rowMenu("parent");
    expect(items.map((item) => item.command)).toEqual(["open", "reveal", "copy"]);
    expect(items[1].label).toBe("在资源管理器中显示上级目录");
  });

  it("未知类型按文件处理，仍可定位、复制与删除", () => {
    expect(rowMenu("other").map((item) => item.command)).toEqual([
      "open",
      "reveal",
      "copy",
      "fill",
      "rename",
      "delete"
    ]);
  });

  it("空白处的菜单：新建文件夹、在资源管理器中打开、复制路径、刷新", () => {
    expect(blankMenu().map((item) => item.command)).toEqual([
      "newFolder",
      "open",
      "copy",
      "refresh"
    ]);
    expect(blankMenu()[0].label).toBe("新建文件夹");
    expect(blankMenu()[1].label).toBe("在资源管理器中打开");
    expect(blankMenu()[3].label).toBe("刷新");
  });
});

describe("菜单定位", () => {
  it("空间够就落在右键处，整数像素", () => {
    expect(clampMenuPosition(120.4, 80.6, 180, 140, 1280, 820)).toEqual({ x: 120, y: 81 });
  });

  it("贴右边界时往左翻，不越出视口", () => {
    const spot = clampMenuPosition(1270, 100, 180, 140, 1280, 820);
    expect(spot.x).toBe(1280 - 180 - 6);
  });

  it("贴下边界时往上翻", () => {
    const spot = clampMenuPosition(100, 815, 180, 140, 1280, 820);
    expect(spot.y).toBe(820 - 140 - 6);
  });

  it("窗口比菜单还小时仍留出边距，不出现负坐标", () => {
    expect(clampMenuPosition(-20, -30, 180, 140, 120, 100)).toEqual({ x: 6, y: 6 });
  });
});

describe("文件面板设置按会话存储", () => {
  it("旧版顶层的全局设置迁移成默认值，已有会话仍按它显示", () => {
    const store = normalizePanelStore({ expanded: false, width: 240, mode: "fixed", auto: true, showHidden: true });
    expect(store.expanded).toBe(false);
    expect(store.collapsed).toBe(false);
    expect(store.width).toBe(240);
    expect(store.defaults).toEqual({ mode: "fixed", auto: true, showHidden: true, path: null });
    expect(store.sessions).toEqual({});
  });

  it("整栏折叠与子栏折叠是两个独立状态，缺省都按展开处理", () => {
    expect(normalizePanelStore(null)).toMatchObject({ collapsed: false, expanded: true });
    // 只收起整栏时，子栏自己的折叠状态不被改写
    expect(normalizePanelStore({ collapsed: true })).toMatchObject({ collapsed: true, expanded: true });
    // 只收起文件子栏时，整栏仍展开
    expect(normalizePanelStore({ expanded: false })).toMatchObject({ collapsed: false, expanded: false });
    expect(normalizePanelStore({ collapsed: true, expanded: false })).toMatchObject({
      collapsed: true,
      expanded: false
    });
  });

  it("整栏折叠只认布尔 true，别的值都当展开", () => {
    expect(normalizePanelStore({ collapsed: "true" }).collapsed).toBe(false);
    expect(normalizePanelStore({ collapsed: 1 }).collapsed).toBe(false);
  });

  it("每个会话各存一套：跟随/自动/隐藏互不影响", () => {
    const store = normalizePanelStore({
      sessions: {
        a: { mode: "follow", auto: true, showHidden: false, path: "C:\\ignored" },
        b: { mode: "fixed", auto: false, showHidden: true, path: "C:\\work" }
      }
    });
    expect(store.sessions.a).toEqual({ mode: "follow", auto: true, showHidden: false, path: null });
    expect(store.sessions.b).toEqual({ mode: "fixed", auto: false, showHidden: true, path: "C:\\work" });
  });

  it("跟随模式不保留固定路径，切回固定时从 CWD 重新起步", () => {
    expect(normalizePanelPrefs({ mode: "follow", path: "C:\\work" }).path).toBeNull();
    expect(normalizePanelPrefs({ mode: "fixed", path: "C:\\work" }).path).toBe("C:\\work");
  });

  it("脏数据逐字段退回 fallback，坏掉一个不影响其它", () => {
    const prefs = normalizePanelPrefs(
      { mode: "wat", auto: "yes", showHidden: 1, path: 42 },
      { mode: "fixed", auto: true, showHidden: true, path: "C:\\base" }
    );
    expect(prefs).toEqual({ mode: "fixed", auto: true, showHidden: true, path: null });
  });

  it("宽度只接受正数，坏值退回按窗口比例", () => {
    expect(normalizePanelStore({ width: 320 }).width).toBe(320);
    expect(normalizePanelStore({ width: -5 }).width).toBe(0);
    expect(normalizePanelStore({ width: Number.NaN }).width).toBe(0);
    expect(normalizePanelStore({ width: "320" }).width).toBe(0);
  });

  it("完全空的存储是「跟随 + 不自动 + 不显示隐藏项」", () => {
    const store = normalizePanelStore(null);
    expect(store.expanded).toBe(true);
    expect(store.defaults).toEqual({ mode: "follow", auto: false, showHidden: false, path: null });
  });
});

describe("自动刷新的放行条件", () => {
  /// 一切正常的基线：开关开着、面板展开、有会话、窗口在前台
  const base = {
    enabled: true,
    expanded: true,
    collapsed: false,
    panelHidden: false,
    hasSession: true,
    pageVisible: true,
    renaming: false,
    menuOpen: false,
    dragging: false
  };

  it("基线状态放行，菜单 / 拖动 / 重命名三个瞬时状态各自拦住这一跳", () => {
    expect(canAutoRefresh(base)).toBe(true);
    expect(canAutoRefresh({ ...base, menuOpen: true })).toBe(false);
    expect(canAutoRefresh({ ...base, dragging: true })).toBe(false);
    expect(canAutoRefresh({ ...base, renaming: true })).toBe(false);
  });

  it("持续条件不成立时连排期都不该有，重试也救不了", () => {
    for (const broken of [
      { enabled: false },
      { expanded: false },
      { collapsed: true },
      { panelHidden: true },
      { hasSession: false },
      { pageVisible: false }
    ]) {
      const gate = { ...base, ...broken };
      expect(canAutoRefresh(gate)).toBe(false);
      expect(autoRefreshWanted(gate)).toBe(false);
    }
  });

  it("瞬时状态只影响这一跳，不影响定时器链该不该继续", () => {
    // 这正是「呼吸标识还在动、时间却停了」的根因：
    // 菜单/拖动/重命名结束后没有任何事件回来重排，链条一旦断掉就再也不会自己接上。
    for (const transient of [{ menuOpen: true }, { dragging: true }, { renaming: true }]) {
      const gate = { ...base, ...transient };
      expect(canAutoRefresh(gate)).toBe(false);
      expect(autoRefreshWanted(gate)).toBe(true);
    }
  });

  it("失败退避有上限，不会因为连续失败把下一次推到无限远", () => {
    expect(autoRefreshDelay(10, 0)).toBe(AUTO_REFRESH_MS);
    expect(autoRefreshDelay(5000, 0)).toBe(AUTO_REFRESH_SLOW_MS);
    expect(autoRefreshDelay(10, 3)).toBe(AUTO_REFRESH_MS * 8);
    expect(autoRefreshDelay(10, 99)).toBe(8000);
  });
});
