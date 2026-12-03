// Context menus (Herdr's items). Opened as a popup with
// props { tab: "pane" | "tab" | "space" | "global", target }.
// ↑/↓ move, Enter runs, Esc closes. An item is [label, command, args];
// a command "worktree" opens the worktree dialog instead.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, keys, window, terminals, spaces, panes, exec, shared, setShared } from "herdr";

// This mod's own name: its group-name prompt opens another copy of it.
const SELF = "menu";

// Space groups (shared with the spaces sidebar): [{ id, name, folded, spaces: [space ids] }].
const GROUPS = "spaces.groups";
const groups = () => shared(GROUPS) ?? [];
// Asks the spaces sidebar to pick a folder for a new space (a fresh number each time).
const PICK = "spaces.pick";
// A space is in at most one group; `group` null takes it out of all.
function setGroup(space, group, list = groups()) {
  setShared(GROUPS, list.map((g) => ({ ...g, spaces: [...(g.spaces ?? []).filter((id) => id !== space), ...(g.id === group ? [space] : [])] })));
}
function editGroups(prompt, name) {
  name = name.trim();
  if (!name) return;
  const list = groups();
  if (prompt.mode === "rename") { setShared(GROUPS, list.map((g) => (g.id === prompt.group ? { ...g, name } : g))); return; }
  const id = `g${Date.now().toString(36)}`;
  const next = [...list, { id, name, folded: false, spaces: [] }];
  if (prompt.space) setGroup(prompt.space, id, next);
  else setShared(GROUPS, next);
}
function groupPrompt(prompt) {
  openOverlay({ mod: SELF, kind: "dialog", width: 380, height: 190, props: { groupPrompt: prompt } });
}

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

// A space's checkout: "main" (a repo's own), "linked" (a worktree), or null.
async function checkout(folder, on) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on });
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on });
  if (top.code !== 0 || common.code !== 0) return null;
  return common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
}

function items(p, git) {
  p = p ?? {};
  const tg = p.target ?? {};
  switch (p.tab) {
    case "pane": {
      // A kept sub-agent can go back under its parent, still running.
      const all = terminals();
      const term = all.find((t) => t.address === tg.terminal);
      const parent = term?.parent && all.find((t) => t.address === term.parent);
      // Once they go to the program, Shift+right-click still opens this menu.
      const toProgram = term?.labels?.["herdr.right-click"] === "program";
      // A terminal shown outside a tab (a layout terminal block, a window) has
      // no pane to split, zoom or close: its pane is the block's id.
      const inTab = panes().some((pane) => pane.pane === tg.pane);
      return [
        ...(inTab
          ? [
              ["Rename", "pane.rename", { pane: tg.pane }],
              ["Split right", "pane.split", { direction: "right", pane: tg.pane }],
              ["Split down", "pane.split", { direction: "down", pane: tg.pane }],
              ["Zoom", "pane.zoom", { pane: tg.pane }],
            ]
          : []),
        ...(term
          ? [
              toProgram
                ? ["Use Herdr right-click menu", "terminal.right_click", { terminal: term.address, to: "menu" }]
                : ["Send right-clicks to pane", "terminal.right_click", { terminal: term.address, to: "program" }],
            ]
          : []),
        ...(parent ? [[`Send back to ${parent.name || parent.address}`, "terminal.park", { terminal: term.address }]] : []),
        ...(inTab ? [["Close pane", "pane.close", { pane: tg.pane }]] : []),
      ];
    }
    case "tab":
      return [
        ["Rename", "tab.rename", { id: tg.id }],
        ["New tab", "tab.new", { space: tg.space }],
        ["Close", "tab.close", { id: tg.id }],
      ];
    case "space": {
      const gs = groups();
      const mine = gs.find((g) => (g.spaces ?? []).includes(tg.id));
      const space = spaces().find((s) => s.id === tg.id);
      const path = space && place(space);
      return [
        ["Rename", "space.rename", { id: tg.id }],
        ...(path ? [["Copy path", "space.copy_path", { path }]] : []),
        ...(git ? [["New worktree", "worktree", { space: tg.id, action: "new" }], ["Open worktree", "worktree", { space: tg.id, action: "open" }]] : []),
        ...(git === "linked" ? [["Remove worktree", "worktree", { space: tg.id, action: "remove" }]] : []),
        ...gs.filter((g) => g !== mine).map((g) => [`Move to ${g.name}`, "group.move", { space: tg.id, group: g.id }]),
        ...(mine ? [[`Remove from ${mine.name}`, "group.leave", { space: tg.id }]] : []),
        ["New group…", "group.new", { space: tg.id }],
        ["Close", "space.close", { id: tg.id }],
      ];
    }
    case "group":
      return [
        ["Rename group", "group.rename", { group: tg.id }],
        ["Delete group", "group.delete", { group: tg.id }],
      ];
    // The sidebar's +: a space from a picked folder, or a copy of the active one.
    case "newSpace": {
      const active = spaces().find((s) => s.active);
      const name = active && (active.name || place(active).replace(/\/+$/, "").split("/").pop());
      return [
        ["Open folder…", "space.pick", {}],
        ...(active ? [[`Duplicate ${name}`, "space.new", { machine: active.machine ?? "" }]] : []),
      ];
    }
    default:
      return [
        ["New space", "space.new", {}],
        ["Keybinds", "app.help", {}],
        ["Theme: graphite", "app.theme", { name: "graphite" }],
        ["Theme: ink", "app.theme", { name: "ink" }],
        ["Theme: moss", "app.theme", { name: "moss" }],
        ["Theme: atom one dark", "app.theme", { name: "atom-one-dark" }],
      ];
  }
}

function menuIcon(command, args) {
  if (command.startsWith("group.")) return `mods/workspace-chrome/${{ move: "folder", leave: "minus", new: "folder-plus", rename: "square-pen", delete: "x" }[command.slice(6)]}.svg`;
  if (command === "space.pick") return "mods/workspace-chrome/folder.svg";
  if (command === "space.copy_path") return "mods/workspace-chrome/files.svg";
  const name = command.endsWith(".close") ? "x" : command.endsWith(".rename") ? "square-pen" : command.endsWith(".new") ? "plus" : command === "worktree" ? "git-branch" : command === "app.help" ? "terminal" : command === "app.theme" ? "settings" : command === "pane.split" ? (args?.direction === "down" ? "panel-bottom" : "panel-right") : command === "pane.zoom" ? "square" : "terminal";
  return `mods/workspace-chrome/${name}.svg`;
}

function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

// The key bound to a command, for the hint on the right.
function shortcut(name, args) {
  // `pane.split:right` binds pane.split with { direction: "right" }.
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return formatShortcut(k?.keys, window()?.platform === "macos");
}

export default class Menu extends View {
  init(_props, cx) {
    this.at = 0;
    this.git = null;
    this.handle = cx.focus_handle();
    const p = props();
    if (p?.groupPrompt) {
      const old = p.groupPrompt.mode === "rename" ? groups().find((g) => g.id === p.groupPrompt.group)?.name ?? "" : "";
      this.input = InputState.new({ value: old });
      if (old) this.input.set_selected_range({ start: 0, end: old.length });
      this.input.on("submit", () => this.submitName());
      this.input.focus();
      cx.timer.after(600, () => this.input.focus());
      return;
    }
    this.handle.focus();
    const space = p?.tab === "space" && spaces().find((s) => s.id === p.target?.id);
    const folder = space && place(space);
    if (folder)
      cx.spawn(async (cx) => {
        this.git = await checkout(folder, space.machine).catch(() => null);
        cx.notify();
      });
  }

  choose(i, cx) {
    const it = items(props(), this.git)[i];
    if (!it) return;
    closeOverlay(props()?.overlay);
    const a = it[2];
    if (it[1] === "group.move") setGroup(a.space, a.group);
    else if (it[1] === "group.leave") setGroup(a.space, null);
    else if (it[1] === "group.new") groupPrompt({ mode: "new", space: a.space });
    else if (it[1] === "group.rename") groupPrompt({ mode: "rename", group: a.group });
    else if (it[1] === "group.delete") setShared(GROUPS, groups().filter((g) => g.id !== a.group));
    // Closing this popup would cancel a picker it awaits: the sidebar opens it (PICK).
    else if (it[1] === "space.pick") setShared(PICK, Date.now());
    else if (it[1] === "space.copy_path") cx.write_to_clipboard(a.path);
    else if (it[1] === "worktree") openOverlay({ mod: "worktree", kind: "dialog", ...(it[2].action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }), props: it[2] });
    else run(it[1], it[2]);
  }

  submitName() {
    const p = props();
    closeOverlay(p.overlay);
    editGroups(p.groupPrompt, this.input.value());
  }

  // The group-name dialog: Enter saves, Esc cancels.
  renderPrompt(t, p) {
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("group-prompt").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(p.overlay); cx.stop_propagation(); } })
      .w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().child(p.groupPrompt.mode === "rename" ? "Rename group" : "New group"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().pt(16).pb(7).text_size(11.5).text_color(t.dim).child("Name"))
      .child(Input.new(this.input).h(36).px(10).rounded(9).border_1().border_color(t.accent).bg(t.background).text_size(12.8).text_color(t.foreground))
      .child(h_flex().pt(20).gap(8).justify_end()
        .child(button("gp-cancel", "Cancel", false, () => closeOverlay(p.overlay)))
        .child(button("gp-save", "Save", true, () => this.submitName())));
  }

  render(cx) {
    const t = theme();
    if (props()?.groupPrompt) return this.renderPrompt(t, props());
    const list = items(props(), this.git);
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(
        list.map((it, i) =>
          v_flex()
            .when(i > 0 && (it[1].endsWith(".close") || (it[1].startsWith("group.") && !list[i - 1][1].startsWith("group.")) || it[1] === "app.help" || (it[1] === "app.theme" && list[i - 1][1] !== "app.theme")), el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
            .child(h_flex()
            .id(`mi-${i}`)
            .h(31)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .justify_between()
            .text_color(t.foreground)
            .when(i === this.at, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.choose(i, cx))
            .child(svg(menuIcon(it[1], it[2])).size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().child(it[0]))
            .child(div().text_size(11).text_color(t.dim).child(shortcut(it[1], it[2])))),
        ),
      );
  }
}
