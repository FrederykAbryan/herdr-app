import { View, div, svg, image } from "gpui-kit";
import { Button, h_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, checking, run, exec, notify, openOverlay, theme, window, shared, setShared, layout, settings } from "herdr";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";
import { discover, current, runningTab, start, stop as stopScript, show } from "./run.js";

// Fork additions to the sheet tab row (the clone is installed as sheet-tabs-plus):
// a Run button for the project's scripts, a grid button (mods/pane-grid), full screen,
// and browser-style tab dragging that can join one tab into another (mods/tab-drag).

// Full screen: the panes take the whole window. Hides the sidebar and side panel and
// maximizes the window, remembering which were shown (shared, so it survives a restart)
// to put back exactly that. The sheet's left margin follows the sidebar by itself.
const FULL = "workspace.fullscreen";
const CHROME = ["sidebar", "panel"];
function toggleFullscreen() {
  const root = layout(), was = shared(FULL);
  if (!was) {
    const saved = Object.fromEntries(CHROME.map((id) => [id, Boolean(findNode(root, id)) && !findNode(root, id).hidden]));
    saved.maximized = Boolean(window()?.maximized);
    setShared(FULL, saved);
    for (const id of CHROME) if (saved[id]) run("layout.hide", { id });
    if (!saved.maximized) run("window.maximize");
  } else {
    setShared(FULL, null);
    for (const id of CHROME) if (was[id]) run("layout.show", { id });
    if (!was.maximized && window()?.maximized) run("window.maximize");
  }
}

// Code: the Files mod's code editor mode (a Cursor-like editor over the panes). A shown Files
// panel enters it itself, so the editor opens the file it had open; otherwise this does what
// its setCodeMode does on entering (mods/files: keep the two in step). Leaving is the editor's.
const CODE = "files.code", ENTER = "files.code.enter";
const CODE_HIDE = ["sidebar", "tabs", "panel"];
const CODE_PARTS = ["code-chat", "code", "code-explorer", "code-status"];
function enterCode(root) {
  const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
  if (panel && !panel.hidden && body?.active === "files") { setShared(ENTER, { at: Date.now() }); return; }
  if (shared(CODE) || !findNode(root, "code")) return;
  const saved = Object.fromEntries(CODE_HIDE.map((id) => [id, Boolean(findNode(root, id)) && !findNode(root, id).hidden]));
  saved.maximized = Boolean(window()?.maximized); saved.at = Date.now(); saved.handoff = null;
  setShared(CODE, saved);
  for (const id of CODE_HIDE) if (saved[id]) run("layout.hide", { id });
  for (const id of CODE_PARTS) if (findNode(root, id)) run("layout.show", { id });
  if (findNode(root, "main")?.hidden) run("layout.show", { id: "main" });
  if (!saved.maximized) run("window.maximize");
}

// Waits (up to `ms`) until `done()` holds; panes() is live data, so it changes while we wait.
async function until(done, ms = 3000) {
  for (let waited = 0; waited < ms && !done(); waited += 100) await exec("sleep", ["0.1"]);
  return done();
}

// Join: the dragged tab's terminals become panes of the target tab, still running (same
// process, scrollback and agent session). Each is parked (its pane goes; the source tab
// closes with its last one) and then kept to the right of the target's focused pane.
// Mod panes (a file viewer, a board) can't move; they stay behind in the source tab.
async function joinTabs(source, target) {
  const moving = panes().filter((p) => p.tab === source && p.terminal).map((p) => p.terminal);
  if (!moving.length) return;
  run("tab.select", { id: target });
  for (const terminal of moving) run("terminal.park", { terminal });
  await until(() => !panes().some((p) => moving.includes(p.terminal)));
  for (const terminal of moving) {
    run("tab.select", { id: target });
    run("terminal.keep", { terminal, place: "right" });
    await until(() => panes().some((p) => p.terminal === terminal && p.tab === target));
  }
  // Anything that didn't land (a remote machine that didn't answer in time) still gets a
  // pane somewhere instead of running hidden.
  const lost = moving.filter((t) => !panes().some((p) => p.terminal === t));
  for (const terminal of lost) run("terminal.keep", { terminal, place: "tab" });
  if (lost.length) notify({ title: "Join tabs", body: `${lost.length} terminal(s) opened as their own tab instead.`, level: "warning" });
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const TAB_HEIGHT = 35;

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// Black or white text, whichever reads better on a program's background.
function inkOn(hex) {
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map(i => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map(i => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? body?.active ?? null : null;
}

function savedPanels() {
  try {
    const panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {}
  return {};
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null; // a pressed tab, until it's clicked or dragged: see press()
    this.widths = {};
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    this.project = null;
    if (checking()) return;
    cx.timer.every(150, (cx) => this.takeJoin(cx));
    this.detect(cx);
    cx.timer.every(2500, (cx) => this.detect(cx));
  }

  // The focused pane's project for the Run button: looked up again when the pane's folder
  // changes, and every 15 s (scripts added to package.json).
  detect(cx) {
    const space = spaces().find((s) => s.active), f = focused();
    const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    const cwd = pane?.cwd || f?.cwd || space?.folder, on = space?.machine ?? null;
    const key = JSON.stringify([cwd, on]);
    if (!cwd || this.looking || (key === this.projectKey && Date.now() - this.looked < 15000)) return;
    this.looking = true;
    cx.spawn(async (cx) => {
      try {
        const info = await discover(cwd, on);
        if (JSON.stringify(info) !== JSON.stringify(this.project)) { this.project = info; cx.notify(); }
        this.projectKey = key; this.looked = Date.now();
      } catch {} finally { this.looking = false; }
    });
  }

  // Tab dragging, like a browser's. Pressing a tab remembers where every tab slot is (pointer
  // px; widths from on_size_change, the row from the pointer over it); moving 5 px opens the
  // tab-drag mod as a transparent window over the app, which follows the pointer anywhere and
  // reorders or asks to join on drop. A join comes back here as shared "tabs.join".
  press(i, e, shown, pad) {
    const z = settings().zoom ?? 1;
    const W = shown.map(c => this.widths[c.id] ?? 100 * z);
    const left = e.position.x - (e.local_position?.x ?? 0) - pad * z, top = e.position.y - (e.local_position?.y ?? 0);
    const lefts = []; lefts[i] = left;
    for (let j = i + 1; j < shown.length; j++) lefts[j] = lefts[j - 1] + W[j - 1];
    for (let j = i - 1; j >= 0; j--) lefts[j] = lefts[j + 1] - W[j];
    const row = this.row && this.rowSize ? { x: this.row.x, y: this.row.y, w: this.rowSize.width, h: this.rowSize.height }
      : { x: lefts[0], y: top, w: lefts[shown.length - 1] + W[shown.length - 1] - lefts[0], h: TAB_HEIGHT * z };
    this.pressed = { i, start: { x: e.position.x, y: e.position.y }, grab: { x: e.position.x - left, y: e.position.y - top },
      lefts, W, gap: 0, z, top, h: TAB_HEIGHT * z, row, tabs: this.faces, sheet: true };
  }

  dragOut(e) {
    const d = this.pressed;
    if (!d || typeof d !== "object") return;
    if (e && Math.abs(e.position.x - d.start.x) + Math.abs(e.position.y - d.start.y) < 5) return;
    this.pressed = null;
    if (e) d.start = { x: e.position.x, y: e.position.y };
    openOverlay({ mod: "tab-drag", kind: "window", frame: "none", width: 1, height: 1, at: { x: 0, y: 0 }, props: d });
  }

  takeJoin(cx) {
    const j = shared("tabs.join");
    if (!j || j.seq === this.joinSeq || this.joining) return;
    this.joinSeq = j.seq;
    setShared("tabs.join", null);
    this.joining = true;
    cx.spawn(async (cx) => { try { await joinTabs(j.source, j.target); } finally { this.joining = false; cx.notify(); } });
  }

  savePanel(space, value) {
    const panels = savedPanels();
    if (checking() || panels[space] === value) return;
    localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));
  }

  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    // The commands and a reset can both land before the next paint.
    cx.timer.after(1000, cx => {
      if (this.pending !== pending) return;
      this.pending = null;
      cx.notify();
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
  }

  choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    // Only on a switch from rail, or while hidden: a visible sidebar being dragged narrow is the user's.
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The first space follows the saved layout clicks. Only a space switch
  // restores a panel from the tab row's own store.
  syncPanel(space, panel, body, enabled, cx) {
    // In full screen a space switch doesn't bring the panel back; a click on Files or Changes still does.
    if (!space || !panel || shared(FULL)) return;
    const now = shownPanel(panel, body);
    const stored = savedPanels()[space.id];
    if (space.id !== this.space) {
      const switching = this.space !== undefined;
      this.space = space.id;
      this.pending = null;
      const want = enabled.includes(stored) ? stored : null;
      if (switching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    // Keep choices for panels available in a different composition.
    if (now !== null || typeof stored !== "string" || enabled.includes(stored)) {
      this.savePanel(space.id, now);
    }
  }

  render(cx) {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const allPanes = panes();
    const root = layout(), sidebar = findNode(root, SIDEBAR.id), w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    // With the sidebar gone the sheet would touch the window's edge: give it the same margin as on the right.
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    // Fork: Run (when the focused folder is a project), grid and full screen sit before the panels.
    const info = this.project, cmd = info ? current(info) : null, live = cmd ? runningTab(info, cmd) : null;
    const extras = compact ? 0 : 2 * 28 + 8 + (cmd ? 150 : 0);
    const tabRoom = rowWidth - left - right - restore - captionWidth - 28 - extras;
    // Keep room for the active tab before giving any of it to the panels.
    const canCode = Boolean(findNode(root, "code"));
    const panelWidths = (canCode ? 64 : 0) + (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);
    const iconWidths = (canCode ? 1 : 0) * 32 + enabled.filter(panel => panel === "files" || panel === "changes").length * 32;
    const panelLabels = tabRoom >= 110 + panelWidths;
    const panelIcons = panelLabels || tabRoom >= 110 + iconWidths;
    const tabWidth = tabRoom - (panelLabels ? panelWidths : panelIcons ? iconWidths : 0);
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, icon, label, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, el => el.bg(t.raised)).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(action).child(icon);
    // A full-screen program that paints its own background (black, say) fills the sheet under the
    // active tab: the tab takes that color too, so it still reads as part of the sheet.
    const onSheet = allPanes.filter(p => p.tab === selected);
    const sheetColor = (onSheet.find(p => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const foot = side => svg(`mods/sheet-tabs/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);
    this.faces = [];
    const item = (c, i) => {
      // The tab speaks for its focused pane, else its agent, else its first pane.
      const mine = allPanes.filter(p => p.tab === c.id);
      const lead = mine.find(p => p.focused) ?? mine.find(p => p.program?.agent) ?? mine[0];
      const program = lead?.program;
      const name = label(c, lead);
      const programSheet = c.active && sheetColor;
      const ink = c.active ? sheetInk ?? t.foreground : t.muted;
      const squeeze = c.active && narrowTab;
      const pad = c.active && !compact ? 9 : 0;
      this.faces[i] = { id: c.id, name, icon: program?.icon ?? null, tint: Boolean(program?.tint), status: c.status ?? null, active: Boolean(c.active), zoomed: Boolean(c.zoomed), color: c.active ? sheetColor : null, ink: c.active ? sheetInk : null };
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(c.active, el => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), tab => tab.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(name)))
        .when(!programSheet, el => el.hover(s => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.press(i, e, shown, pad); if (e.click_count === 2) { this.pressed = null; run("tab.rename", { id: c.id }); } })
        .on_mouse_up("left", () => { if (this.pressed?.i === i) { this.pressed = null; run("tab.select", { id: c.id }); } })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(c.active ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active && !squeeze, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active && !compact, el => el.px(9))
        .on_size_change((size, cx) => {
          this.widths[c.id] = size.width;
          // A rename or status dot on this or an earlier tab can push the active one out.
          if (i <= active) { this.scroll.scroll_to_item(active); cx.notify(); }
        })
        .child(tab)
        .when(c.active && !compact, el => el.child(foot("left").left(0)))
        .when(c.active && !compact, el => el.child(foot("right").right(0)));
    };
    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    this.syncPanel(space, panel, body, enabled, cx);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(28).px(9).gap(6).flex_none().items_center().rounded(7)
        .accessibility_label(label).when(!panelLabels, el => el.tooltip(label))
        .text_size(12.5).when(on, el => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click((_e, cx) => this.choosePanel(space, on ? null : id, cx)).child(svg(icon).size(14)).when(panelLabels, el => el.child(label));
    };
    // Run: ▷ starts the project's script in its own tab (■ stops it while it runs), the name shows
    // that tab, the chevron lists every script.
    const runColor = settings().dark === false ? { run: t.ansi2, stop: t.ansi1 } : { run: "#3fb950", stop: "#f85149" };
    const runButton = () => h_flex().id("run").h(28).flex_none().items_center().rounded(7).text_size(12.5)
      .child(div().id("run-go").h_full().pl(8).pr(5).flex().items_center().rounded(7).text_color(live ? runColor.stop : runColor.run)
        .hover((s) => s.bg(t.hover)).on_mouse_down("left", stop)
        .tooltip(live ? `Stop ${cmd.text}` : `Run ${cmd.text}`)
        .on_click((_e, cx) => { if (live) stopScript(info, cmd); else cx.spawn(async () => { await start(info, cmd, space?.id); }); })
        .child(svg(`mods/sheet-tabs/run-${live ? "stop" : "play"}.svg`).size(13)))
      .child(div().id("run-name").h_full().pr(8).flex().items_center().gap(5).rounded(7).text_color(live ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)
        .tooltip(live ? `Show the ${cmd.label} tab` : `${info.kind}: ${cmd.text}`)
        .on_click((_e, cx) => { if (live) show(info, cmd); else cx.spawn(async () => { await start(info, cmd, space?.id); }); })
        .child(div().max_w(110).truncate().child(cmd.label.charAt(0).toUpperCase() + cmd.label.slice(1)))
        .when(Boolean(live), (el) => el.child(div().size(6).rounded(3).bg(runColor.run))))
      .child(div().id("run-more").h_full().w(22).flex().items_center().justify_center().rounded(7).text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop).tooltip(`${info?.kind ?? ""} commands`)
        .on_click(() => openOverlay({ mod: "run-menu", kind: "popup", width: 360, props: { info, space: space?.id } }))
        .child(svg("mods/files/chevron-down.svg").size(12)));
    const full = Boolean(shared(FULL));
    const windowIcon = name => svg(`mods/tabs/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : windows ? 28 : 22;
    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      .on_window_mouse_move(e => { if (e.pressed_button !== "left") this.pressed = null; })
      .on_mouse_move(e => this.dragOut(e))
      .on_mouse_up("left", () => { this.pressed = null; })
      // Pulled out of the bar before 5 px registered: that's a drag too.
      .on_hover(hovered => { if (!hovered) this.dragOut(null); })
      .on_scroll_wheel(e => this.wheel(e))
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .child(div().relative().flex_initial().min_w(0).h_full()
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((size, cx) => { this.rowSize = size; if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
          .on_mouse_move(e => { if (e.local_position) this.row = { x: e.position.x - e.local_position.x, y: e.position.y - e.local_position.y }; })
          .children(shown.map(item)))
        .when(shown.length > 0, el => el.child(Scrollbar.horizontal("tab-scroll").viewport_from_layout().absolute().top(6).left(0).right(0).h(9))))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .when(Boolean(cmd) && !compact, el => el.child(runButton()).child(div().w(8).flex_none()))
        .when(!compact, el => el
          .child(button("pane-grid", svg("mods/sheet-tabs/scm-layout.svg").size(15), "Split into a grid", () => openOverlay({ mod: "pane-grid", kind: "popup", width: 392, height: 360 })))
          .child(button("fullscreen", svg(`mods/sheet-tabs/scm-screen-${full ? "normal" : "full"}.svg`).size(15), full ? "Leave full screen" : "Full screen", toggleFullscreen)
            .when(full, e => e.bg(t.selected).text_color(t.foreground))))
        // Code: the editor takes over the window (its explorer has the way back).
        .when(panelIcons && canCode, el => el.child(h_flex().id("code-mode").h(28).px(9).gap(6).flex_none().items_center().rounded(7)
          .accessibility_label("Code editor").tooltip("Code editor").text_size(12.5).text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)
          .on_click(() => enterCode(root)).child(svg("mods/sheet-tabs/code.svg").size(14)).when(panelLabels, el => el.child("Code"))))
        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .when(w?.buttons, el => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
