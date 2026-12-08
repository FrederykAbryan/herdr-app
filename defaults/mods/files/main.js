// A lazy file browser for the focused pane's folder, with bounded previews. A local file's
// preview turns into an editor with Edit: ctrl+s saves, refusing if the file changed on disk.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { spaces, panes, agents, focused, exec, readTextFile, writeTextFile, watchFolder, theme, settings, window, layout, run, shared, setShared, openOverlay, props } from "herdr";
import { typeIcon, folderIcon } from "./filetypes.js";
import { Chat } from "./chat.js";

const FT = "mods/files";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html",
  env: "bash", zsh: "bash", fish: "bash", bashrc: "bash", zshrc: "bash", profile: "bash", ini: "properties", conf: "properties", cfg: "properties",
  yml: "yaml", py: "python", rs: "rust", h: "c", makefile: "make", mk: "make" };
const MAX_EDIT = 400000;
// The status bar's language names.
const LANG_NAME = { js: "JavaScript", json: "JSON", html: "HTML", css: "CSS", md: "Markdown", markdown: "Markdown", bash: "Shell", yaml: "YAML",
  python: "Python", rust: "Rust", go: "Go", c: "C", cpp: "C++", java: "Java", sql: "SQL", lua: "Lua", toml: "TOML", properties: "Properties", make: "Makefile" };

// Edit-button icon colors: vivid in dark mode (the theme's ANSI colors are pale there), the theme's in light.
const tint = (t) => settings().dark === false
  ? { edit: t.accent, save: t.ansi2, done: t.ansi4, discard: t.ansi1, reload: t.ansi3, overwrite: t.ansi9 }
  : { edit: "#58a6ff", save: "#3fb950", done: "#58a6ff", discard: "#f85149", reload: "#d29922", overwrite: "#ff7b72" };
// The editor's language for a file: .env, .env.local, .env.production... read as shell
// (keys, strings, ${VARS} and comments all get colors); others by extension.
const langOf = (path) => {
  const name = path.split("/").pop().toLowerCase();
  if (name.startsWith(".env") || name.endsWith(".env")) return "bash";
  const ext = name.includes(".") ? name.split(".").pop() : name;
  return LANG[ext] ?? ext;
};
// Code colors: GitHub's dark palette in dark mode, the theme's in light.
const syntaxFor = (t) => settings().dark === false
  ? { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6, variable: t.ansi3, property: t.ansi4, operator: t.ansi5 }
  : { keyword: "#ff7b72", string: "#a5d6ff", comment: "#8b949e", function: "#d2a8ff", type: "#ffa657", number: "#79c0ff", constant: "#79c0ff",
      variable: "#ffa657", property: "#7ee787", operator: "#ff7b72" };
const PER_FOLDER = 500, TOTAL = 5000;

// ctrl+/ comments: `#` for shell-like languages, `--` for SQL/Lua, wrapped for markup and CSS, else `//`.
const HASH = new Set(["bash", "sh", "python", "yaml", "properties", "make", "ruby", "r", "perl", "dockerfile", "nix", "elixir", "graphql", "gitignore", "editorconfig"]);
const DASH = new Set(["sql", "lua", "haskell"]);
const WRAP = { html: ["<!--", "-->"], xml: ["<!--", "-->"], svg: ["<!--", "-->"], md: ["<!--", "-->"], markdown: ["<!--", "-->"], css: ["/*", "*/"] };
const commentFor = (path) => {
  const l = langOf(path);
  return HASH.has(l) ? ["#", ""] : DASH.has(l) ? ["--", ""] : WRAP[l] ?? ["//", ""];
};
// The whole lines a selection touches: [a, b) without the final newline. A selection that
// ends at the start of a line (dragged down to it) leaves that line out, as in VS Code.
const lineSpan = (text, r) => {
  const s = Math.min(r.start, r.end), e = Math.max(r.start, r.end);
  const last = e > s && text[e - 1] === "\n" ? e - 1 : e;
  const a = s === 0 ? 0 : text.lastIndexOf("\n", s - 1) + 1;
  const nl = text.indexOf("\n", last);
  return { s, e, a, b: nl < 0 ? text.length : nl };
};

// Full screen for the Files panel: hides the sidebar, the panes and the status bar, lets the
// panel take the whole width and maximizes the window, remembering what was shown (shared, so
// it survives a restart) to put back exactly that.
const FULL = "files.fullscreen";
const HIDE = ["sidebar", "main", "status"];
const findNode = (n, id) => !n ? null : n.id === id ? n : (n.children ?? []).reduce((f, c) => f ?? findNode(c, id), null);
function setFullscreen(on) {
  const root = layout(), was = shared(FULL);
  if (on && !was) {
    const saved = Object.fromEntries(HIDE.map((id) => [id, Boolean(findNode(root, id)) && !findNode(root, id).hidden]));
    saved.panel = findNode(root, "panel")?.size ?? null;
    saved.maximized = Boolean(window()?.maximized);
    setShared(FULL, saved);
    for (const id of HIDE) if (saved[id]) run("layout.hide", { id });
    run("layout.resize", { id: "panel", weight: 1 });
    if (!saved.maximized) run("window.maximize");
  } else if (!on && was) {
    setShared(FULL, null);
    for (const id of HIDE) if (was[id]) run("layout.show", { id });
    if (was.panel?.px) run("layout.resize", { id: "panel", px: was.panel.px });
    else if (was.panel?.weight) run("layout.resize", { id: "panel", weight: was.panel.weight });
    if (!was.maximized && window()?.maximized) run("window.maximize");
  }
  return was;
}

// Code editor mode (the Files panel's code button), laid out like Cursor: the layout's hidden
// `code` block, a second copy of this mod with props.code, shows above the panes (`main`), which
// become its terminal panel; an AI chat with a picked agent (`code-chat`, chat.js) sits on the left, the explorer
// (`code-explorer`, props.part) on the right and a status bar (`code-status`) under all of
// them, each a copy of this mod talking through shared state. The sidebar, tab bar and side
// panel hide; what was shown is remembered
// (shared, so it survives a restart) to put back exactly that. `handoff` carries the panel's
// open file and folders into the editor, `files.back` the editor's file back to the panel.
// `fromFull`: full screen was just left, so its record (not the layout, which may not have
// caught up with the commands yet) says what was shown before it.
const CODE = "files.code", BACK = "files.back";
const CODE_HIDE = ["sidebar", "tabs", "panel"];
const CODE_PARTS = ["code-chat", "code", "code-explorer", "code-status"];
// The editor publishes its tabs and cursor (STATE) for the explorer and status bar; the
// explorer asks it to open a file (OPEN).
const STATE = "files.code.state", OPEN = "files.code.open", RELOAD = "files.code.reload";
function setCodeMode(on, handoff = null, fromFull = null) {
  const root = layout(), was = shared(CODE);
  if (on && !was) {
    if (!findNode(root, "code")) return;
    const shownNow = (id) => fromFull && id in fromFull ? fromFull[id] : Boolean(findNode(root, id)) && !findNode(root, id).hidden;
    const saved = Object.fromEntries(CODE_HIDE.map((id) => [id, shownNow(id)]));
    if (fromFull) saved.panel = true; // the panel was open: its button was pressed
    saved.maximized = fromFull ? Boolean(fromFull.maximized) : Boolean(window()?.maximized);
    saved.at = Date.now(); saved.handoff = handoff;
    setShared(CODE, saved);
    for (const id of CODE_HIDE) if (saved[id]) run("layout.hide", { id });
    for (const id of CODE_PARTS) if (findNode(root, id)) run("layout.show", { id });
    if (fromFull ? !fromFull.main : findNode(root, "main")?.hidden) run("layout.show", { id: "main" });
    if (!saved.maximized) run("window.maximize");
  } else if (!on && was) {
    setShared(CODE, null);
    if (handoff) setShared(BACK, { ...handoff, at: Date.now() });
    for (const id of CODE_PARTS) if (findNode(root, id) && !findNode(root, id).hidden) run("layout.hide", { id });
    if (findNode(root, "main")?.hidden) run("layout.show", { id: "main" });
    for (const id of CODE_HIDE) if (was[id]) run("layout.show", { id });
    if (!was.maximized && window()?.maximized) run("window.maximize");
  }
}
// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    // The code editor copy: its open tabs (paths) and the parked state of every tab but the shown one.
    this.isCode = props()?.code === true;
    // Which piece of the code editor this copy draws: the editor, or explorer / status / chat.
    this.part = this.isCode ? props()?.part ?? "editor" : null;
    this.tabs = []; this.docs = new Map();
    // The split editor's other group, parked: { tabs, file, docs } (its shown file's doc in docs).
    this.other = null; this.group = 0;
    if (this.part === "chat") { this.chat = new Chat(); this.chat.init(cx); return; }
    this.reloaded = shared(RELOAD);
    // The tree's width beside an open file (full screen, or the editor's explorer); drag the line.
    this.treeDefault = this.isCode ? 260 : 320;
    try { const w = Number(localStorage.getItem("treeWidth")); this.treeW = w > 0 ? w : this.treeDefault; } catch { this.treeW = this.treeDefault; }
    this.width = 1200; this.drag = null;
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
    // The editor's tabs and cursor, for the explorer and the status bar.
    if (this.part === "editor") cx.timer.every(250, () => { if (window()?.visible !== false) this.publish(); });
    cx.timer.every(10000, () => {
      // The panel was closed while full screen (its tab-bar button): don't leave the panes hidden.
      if (!this.isCode && shared(FULL) && findNode(layout(), "panel")?.hidden) setFullscreen(false);
      // The code block was hidden some other way (a layout reset): put the chrome back.
      if (this.part === "editor" && shared(CODE) && findNode(layout(), "code")?.hidden) setCodeMode(false);
    });
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    // The editor is put away: no scans for nobody. Only the explorer lists files and git marks.
    if (this.isCode && (!shared(CODE) || this.part !== "explorer")) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        // The editor keeps each folder's tabs, unsaved edits included, for when it comes back.
        if (this.isCode) { this.stash(); this.code = null; }
        this.saved.set(this.context.key, { folders: this.folders, file: this.file, tabs: this.tabs, docs: this.docs, other: this.other, group: this.group });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.limited = false;
      this.loading = false;
      if (this.isCode) {
        this.tabs = saved?.tabs ?? []; this.docs = saved?.docs ?? new Map();
        this.other = saved?.other ?? null; this.group = saved?.group ?? 0;
        if (saved?.file) this.openTab(saved.file, cx);
      } else if (saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null;
    this.text = null; this.editing = false; this.editNote = null; this.conflict = false;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(under(root, path), { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        this.text = text;
        // In the code editor a file opens ready to type in, as in VS Code.
        this.editing = this.isCode && this.canEdit();
        this.code = this.editor(path, text.length > MAX_EDIT ? text.slice(0, MAX_EDIT) + "\n… (file truncated)" : text, !this.editing);
        if (this.editing) this.code.focus();
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  editor(path, value, readonly) {
    const code = EditorState.new({ language: langOf(path), readonly, value, syntax: syntaxFor(theme()) });
    if (!readonly) code.on("change", (_e, cx) => { this.leaving = false; if (!this.conflict) this.editNote = null; cx.notify(); });
    return code;
  }

  // Edit: here only (writeTextFile can't reach another machine), and not a truncated file.
  canEdit() { return Boolean(this.file && this.text !== null && !this.on && this.text.length <= MAX_EDIT); }
  dirty() { return Boolean(this.editing && this.code && this.code.value() !== this.text); }

  setEditing(on, cx) {
    if (!this.canEdit() || on === this.editing) return;
    if (!on && this.dirty() && !this.leaving) { this.leaving = true; this.editNote = "Unsaved changes · click Done again to discard"; cx.notify(); return; }
    // Keep the cursor/selection across the swap (a double-click's word stays selected).
    let range = null;
    try { range = this.code?.selected_range() ?? null; } catch {}
    this.code?.release();
    this.editing = on; this.leaving = false; this.conflict = false; this.editNote = null;
    this.code = this.editor(this.file, this.text, !on);
    if (range) try { this.code.set_selected_range(range); } catch {}
    if (on) this.code.focus();
    cx.notify();
  }

  // Replaces [a, b) as one undo step, then selects `sel`.
  splice(a, b, text, sel) {
    this.code.set_selected_range({ start: a, end: b });
    this.code.replace(text);
    this.code.set_selected_range(sel);
  }

  // ctrl+/: comment the touched lines, or uncomment them when every non-blank one is commented.
  toggleComment() {
    const text = this.code.value(), { s, e, a, b } = lineSpan(text, this.code.selected_range());
    const [open, close] = commentFor(this.file);
    const lines = text.slice(a, b).split("\n"), body = lines.filter((l) => l.trim());
    if (!body.length) return;
    const commented = (l) => { const t = l.trim(); return t.startsWith(open) && (!close || t.endsWith(close)); };
    const uncomment = body.every(commented);
    const indent = Math.min(...body.map((l) => l.match(/^\s*/)[0].length));
    const out = lines.map((l) => {
      if (!l.trim()) return l;
      if (!uncomment) return l.slice(0, indent) + open + " " + l.slice(indent) + (close ? " " + close : "");
      const i = l.indexOf(open);
      let rest = l.slice(i + open.length).replace(/^ /, "");
      if (close) { const j = rest.lastIndexOf(close); rest = rest.slice(0, j).replace(/ $/, "") + rest.slice(j + close.length); }
      return l.slice(0, i) + rest;
    }).join("\n");
    const first = out.split("\n", 1)[0].length - lines[0].length, total = out.length - (b - a);
    const start = Math.max(a, s + first);
    this.splice(a, b, out, s === e ? { start, end: start } : { start, end: Math.max(start, e + total) });
  }

  // ctrl+shift+down / up: copy the touched lines below / above, the cursor going with the copy
  // (down) or staying on the upper one (up), as VS Code's Copy Line Down / Up.
  copyLines(down) {
    const text = this.code.value(), { s, e, a, b } = lineSpan(text, this.code.selected_range());
    const block = text.slice(a, b), d = down ? block.length + 1 : 0;
    this.splice(b, b, "\n" + block, { start: s + d, end: e + d });
  }

  save(cx, force = false) {
    if (!this.editing || !this.code || this.saving) return;
    const text = this.code.value(), path = this.file, full = `${this.root}/${path}`;
    if (!force && text === this.text) return;
    this.saving = true;
    cx.spawn(async cx => {
      try {
        const expected = force ? await readTextFile(full) : this.text;
        await writeTextFile(full, text, expected);
        // Another editor tab was picked meanwhile: the saved text goes to the parked tab.
        const doc = this.file === path ? this : this.docs.get(path) ?? this.other?.docs.get(path);
        if (doc) { doc.text = text; doc.conflict = false; doc.leaving = false; doc.editNote = "Saved"; }
      } catch {
        const doc = this.file === path ? this : this.docs.get(path) ?? this.other?.docs.get(path);
        if (doc) { doc.conflict = true; doc.editNote = "Changed on disk since you opened it"; }
      }
      finally { this.saving = false; cx.notify(); }
    });
    cx.notify();
  }

  // Back to the file as it is on disk now, dropping the edits.
  reload(cx) {
    const path = this.file;
    cx.spawn(async cx => {
      const text = await readTextFile(`${this.root}/${path}`).catch(() => null);
      if (text !== null && this.file === path && this.code) { this.text = text; this.code.set_value(text); this.conflict = false; this.leaving = false; this.editNote = "Reloaded"; }
      cx.notify();
    });
  }

  // An icon button (icons from the compare view's set) with its name on hover.
  button(id, name, tip, click, t, enabled = true, color = null) {
    return div().id(id).size(24).flex().flex_none().items_center().justify_center().rounded(6).tooltip(tip)
      .text_color(enabled ? color ?? t.muted : color ? color + "66" : t.dim)
      .when(enabled, el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(color ?? t.foreground)))
      .on_click((_e, cx) => { if (enabled) click(cx); }).child(svg(name.includes("/") ? name : `mods/diff-view/${name}.svg`).size(15));
  }

  // A row's icon: a folder (open or shut), the file type's badge or glyph, else a plain page.
  icon(entry, open, t) {
    return entry.dir ? folderIcon(FT, open, entry.name) : typeIcon(FT, entry.name, t);
  }

  markColor(mark, t) { return mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked; }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[under(this.root, path)];
      const code = this.isCode; // the editor's explorer: flat full-width rows, no file icons, git-colored names
      out.push(h_flex().id(`file-${path}`).h(code ? 26 : 28).flex_none().pl(code ? 8 + depth * 14 : 8 + depth * 18).pr(code ? 10 : 8).gap(code ? 6 : 7).items_center().cursor_pointer().hover(s => s.bg(t.hover))
        .rounded(code ? 6 : 7).when(code, el => el.mx(6))
        .when(code && Boolean(mark), el => el.text_color(this.markColor(mark, t)))
        .when(!entry.dir && path === this.file, el => el.bg(t.selected).when(code, el => el.text_color(t.foreground)))
        // Right-click: reveal it, open it, copy its path (mods/file-menu).
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "file-menu", kind: "popup", at: "pointer", width: 240, height: 220,
            props: { path: `${this.root}/${path}`, root: this.root, on: this.on ?? null, dir: Boolean(entry.dir) } });
        })
        .on_click((_e, cx) => {
          if (entry.dir) return this.toggle(path, cx);
          // The code editor's explorer opens it in the editor, in a tab.
          if (this.isCode) { this.openInEditor(path); return; }
          if (path === this.file) return;
          // Beside an open editor: don't drop unsaved edits by opening another file.
          if (this.dirty()) { this.editNote = "Save or discard your edits first"; this.leaving = false; cx.notify(); return; }
          this.show(path, cx);
        })
        .child(entry.dir ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(this.icon(entry, open, t))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(this.markColor(mark, t)).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  // The root both views share: its size (the explorer's drag limits), the explorer drag, the keys.
  frame(t, bare) {
    return v_flex().id("files").size_full().min_h(0).overflow_hidden().when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border)).text_color(t.foreground).text_size(13)
      .on_size_change((size, cx) => { if (Math.abs(size.width - this.width) > 1) { this.width = size.width; cx.notify(); } })
      // Dragging the line between the explorer and the editor: pressed on the line, moved anywhere.
      .on_mouse_move((e, cx) => {
        if (!this.drag) return;
        this.treeW = Math.round(Math.min(Math.max(160, this.width - 280), Math.max(160, this.drag.w + e.position.x - this.drag.x)));
        cx.notify();
      })
      .on_mouse_up("left", (_e, cx) => this.endDrag(cx))
      .on_hover((hovered, cx) => { if (!hovered) this.endDrag(cx); })
      .on_key_down((e, cx) => {
        const m = e.modifiers ?? {}, ctrl = m.control || m.platform;
        if (this.editing && this.code && ctrl && !m.alt) {
          if (e.key === "s" && !m.shift) { this.save(cx); cx.stop_propagation(); return; }
          if (e.key === "/" && !m.shift) { this.toggleComment(); cx.stop_propagation(); cx.notify(); return; }
          if (m.shift && (e.key === "down" || e.key === "up")) { this.copyLines(e.key === "down"); cx.stop_propagation(); cx.notify(); return; }
        }
        if (e.key === "escape" && !this.isCode && !this.editing && shared(FULL)) { setFullscreen(false); cx.stop_propagation(); }
      });
  }

  // The drag line between the tree and the file (double-click: back to the default width).
  resizer(t, treeW, bg = null) {
    return div().id("files-resize").w(this.isCode ? 5 : 7).flex_none().h_full().flex().justify_center().cursor_col_resize().when(Boolean(bg), el => el.bg(bg))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e.click_count === 2) { this.treeW = this.treeDefault; this.drag = null; try { localStorage.setItem("treeWidth", String(this.treeDefault)); } catch {} }
        else this.drag = { x: e.position.x, w: treeW };
        cx.notify();
      })
      .child(div().w(this.drag ? 3 : 1).h_full().bg(this.drag ? t.accent : t.border).hover(s => s.bg(t.accent)));
  }

  tree(t) {
    return v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().when(this.isCode, el => el.py(4)).when(!this.isCode, el => el.p(6)).children(this.rows("", 0, [], t))
      .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
      .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")));
  }

  render(cx) {
    if (this.part === "status") return this.renderStatus(theme());
    if (this.part === "chat") {
      // A hot reload keeps this copy and its chat object; give the chat the new code.
      if (Object.getPrototypeOf(this.chat) !== Chat.prototype) Object.setPrototypeOf(this.chat, Chat.prototype);
      return this.chat.render(theme());
    }
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    if (this.isCode) return this.part === "explorer" ? this.renderExplorer(cx, t) : this.renderCode(cx, t);
    // The editor was left: show the file it had open (unless this panel has edits of its own).
    const back = shared(BACK);
    if (back && back.at !== this.back) { this.back = back.at; cx.spawn(async cx => this.adoptBack(back, cx)); }
    const dirty = this.dirty();
    const root = layout(), canCode = Boolean(findNode(root, "code"));
    const full = Boolean(shared(FULL)), canFull = full || Boolean(findNode(root, "panel"));
    const split = full && Boolean(this.file);
    const treeW = Math.round(Math.min(Math.max(160, this.treeW), Math.max(160, this.width - 280)));
    // bare: the sheet layout draws the panel's edge and background, so no card of our own.
    const bare = props()?.bare === true;
    return this.frame(t, bare)
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => {
          if (dirty) { this.editNote = "Save or discard your edits first"; cx.notify(); return; }
          this.show(null); cx.notify();
        }).child("←")))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(canCode, el => el.child(this.button("files-code", `${FT}/code.svg`, "Code editor", cx => this.enterCode(cx), t)))
        .when(canFull, el => el.child(this.button("files-fullscreen", `${FT}/scm-screen-${full ? "normal" : "full"}.svg`,
          full ? "Leave full screen (Esc)" : "Full screen", () => setFullscreen(!full), t, true, full ? tint(t).done : null))))
      .when(!this.file, el => el.child(this.tree(t)))
      .when(Boolean(this.file) && !split, el => el.child(this.fileView(t, dirty)))
      // Full screen: the tree stays, the file opens beside it.
      .when(split, el => el.child(h_flex().id("files-split").flex_1().min_h(0).min_w(0)
        .child(v_flex().id("files-side").w(treeW).flex_none().min_h(0).h_full().child(this.tree(t)))
        .child(this.resizer(t, treeW))
        .child(v_flex().id("files-main").flex_1().min_w(0).min_h(0).h_full().child(this.fileView(t, dirty)))));
  }

  // The panel's code button: the code editor takes over, opening this file and folders
  // (leaving full screen first, if it was on).
  enterCode(cx) {
    if (this.dirty()) { this.editNote = "Save or discard your edits first"; this.leaving = false; cx.notify(); return; }
    const fromFull = setFullscreen(false) ?? null;
    setCodeMode(true, { key: this.context?.key ?? null, file: this.file ?? null, folders: [...this.folders] }, fromFull);
  }

  adoptBack(back, cx) {
    if (back.key !== this.context?.key || this.dirty() || !back.file || back.file === this.file) return;
    this.show(back.file, cx);
    cx.notify();
  }

  // ---- The code editor (props.code) ----
  // Copies by props.part: "editor" (tabs, split groups, the editor, the terminal header),
  // "explorer" (right side: open editors, the tree, source control), "status" (bottom bar),
  // "chat" (the AI chat on the left, chat.js).

  // Takes over what the panel had open when its code button was pressed: the explorer its
  // folders, the editor its file.
  adopt(mode, cx) {
    const h = mode.handoff;
    if (!h || h.key !== this.context?.key) return;
    if (this.part === "explorer") {
      let missing = false;
      for (const f of h.folders ?? []) if (!this.folders.has(f)) { this.folders.add(f); missing = true; }
      if (missing) { this.context.catchUp = true; this.refreshIfDue(cx); }
    } else if (h.file) this.openTab(h.file, cx);
    cx.notify();
  }

  // Parks the shown tab's state (its editor, text and notes) so another tab can show.
  stash() {
    if (!this.file) return;
    const { code, text, editing, editNote, conflict, fileError } = this;
    this.docs.set(this.file, { code, text, editing, editNote, conflict, fileError });
  }

  // Forgets the shown doc without releasing it (it's parked in docs).
  clearDoc() {
    this.code = null; this.text = null; this.editing = false; this.editNote = null;
    this.conflict = false; this.fileError = null; this.file = null; this.leaving = false;
  }

  // Shows `path` from the docs if it's parked there, else loads it.
  restore(path, cx) {
    if (!path) return;
    const doc = this.docs.get(path);
    if (doc) {
      this.docs.delete(path);
      Object.assign(this, doc);
      this.file = path; this.leaving = false;
      if (this.editing) this.code?.focus();
    } else this.show(path, cx);
  }

  // Shows a tab, adding it after the current one if it's new. Callers notify.
  openTab(path, cx) {
    this.closing = null; this.leavingCode = false;
    if (!this.tabs.includes(path)) {
      const i = this.tabs.indexOf(this.file);
      this.tabs.splice(i < 0 ? this.tabs.length : i + 1, 0, path);
    }
    if (path === this.file) return;
    this.stash();
    this.clearDoc(); // parked by stash(): show() must not release it
    this.restore(path, cx);
  }

  // ---- Split editor: the shown group lives on `this`, the other is parked in this.other ----

  // The other group takes the keyboard: swap it with the shown one.
  focusGroup(cx) {
    if (!this.other) return;
    this.stash();
    const mine = { tabs: this.tabs, file: this.file, docs: this.docs }, o = this.other;
    this.other = mine; this.group = 1 - this.group;
    this.tabs = o.tabs; this.docs = o.docs; this.clearDoc(); this.closing = null;
    this.restore(o.file, cx);
  }

  // Opens the shown file again in a new group on the right.
  splitEditor(cx) {
    if (!this.file || this.other) return;
    const path = this.file;
    this.stash();
    this.other = { tabs: this.tabs, file: this.file, docs: this.docs };
    this.group = 1; this.tabs = []; this.docs = new Map(); this.clearDoc();
    this.openTab(path, cx);
    cx.notify();
  }

  parkedDirty(g, path) {
    const d = g?.docs.get(path);
    return Boolean(d?.editing && d.code && d.code.value() !== d.text);
  }

  tabDirty(path) {
    if (path === this.file) return this.dirty();
    return this.parkedDirty(this, path);
  }

  // Closing a tab with unsaved edits asks for a second click. A group's last tab closes the group.
  closeTab(path, cx) {
    if (this.tabDirty(path) && this.closing !== path) {
      this.closing = path;
      if (path === this.file) this.editNote = "Unsaved changes · click × again to discard them";
      cx.notify();
      return;
    }
    this.closing = null;
    const i = this.tabs.indexOf(path);
    this.tabs = this.tabs.filter(p => p !== path);
    if (path !== this.file) {
      this.docs.get(path)?.code?.release();
      this.docs.delete(path);
    } else {
      this.code?.release(); this.clearDoc();
      const next = this.tabs[Math.min(i, this.tabs.length - 1)];
      if (next) this.restore(next, cx);
    }
    if (!this.tabs.length && this.other) {
      const o = this.other;
      this.other = null; this.group = 0;
      this.tabs = o.tabs; this.docs = o.docs; this.clearDoc();
      this.restore(o.file, cx);
    }
    cx.notify();
  }

  // Leaving with unsaved tabs asks for a second click; the tabs stay open here for next time.
  leaveCode(cx) {
    const unsaved = [this.file, ...this.docs.keys()].filter(p => p && this.tabDirty(p)).length
      + (this.other ? this.other.tabs.filter(p => this.parkedDirty(this.other, p)).length : 0);
    if (unsaved && !this.leavingCode) {
      this.leavingCode = true;
      this.editNote = `${unsaved} unsaved file${unsaved > 1 ? "s" : ""} · click again to leave (they stay open here)`;
      cx.notify();
      return;
    }
    this.leavingCode = false;
    setCodeMode(false, { key: this.context?.key ?? null, file: this.file ?? null });
  }

  // Re-reads every open file without unsaved edits here, so the agent's edits show.
  async reloadClean(cx) {
    if (this.on) return;
    const docs = [...(this.file ? [[this.file, this]] : []), ...this.docs.entries(), ...(this.other ? this.other.docs.entries() : [])];
    for (const [path, d] of docs) {
      if (!d.code || d.text === null || d.code.value() !== d.text) continue;
      const text = await readTextFile(under(this.root, path)).catch(() => null);
      if (text === null || text === d.text || text.length > MAX_EDIT || d.code.value() !== d.text) continue;
      let range = null; try { range = d.code.selected_range(); } catch {}
      d.text = text; d.code.set_value(text);
      if (range) try { const n = Math.min(range.end, text.length); d.code.set_selected_range({ start: n, end: n }); } catch {}
    }
    cx.notify();
  }

  // The explorer asked for a file (or to close one) in a group.
  handleOpen(req, cx) {
    if (req.key !== this.context?.key) return;
    if (req.leave) return this.leaveCode(cx); // the explorer's leave button: unsaved tabs ask first
    if (req.group != null && this.other && req.group !== this.group) this.focusGroup(cx);
    if (req.close) { if (this.tabs.includes(req.path)) this.closeTab(req.path, cx); }
    else this.openTab(req.path, cx);
    cx.notify();
  }

  // What the explorer and status bar show: the groups' tabs, the cursor, the file's kind.
  publish() {
    if (this.part !== "editor" || !shared(CODE)) return;
    const mine = { tabs: [...this.tabs], file: this.file, dirty: this.tabs.filter(p => this.tabDirty(p)) };
    const o = this.other && { tabs: [...this.other.tabs], file: this.other.file, dirty: this.other.tabs.filter(p => this.parkedDirty(this.other, p)) };
    let line = null, col = null, eol = null;
    if (this.code) try {
      const v = this.code.value(), at = this.code.selected_range().end;
      line = 1; let last = -1;
      for (let i = v.indexOf("\n"); i >= 0 && i < at; i = v.indexOf("\n", i + 1)) { line++; last = i; }
      col = at - last; eol = v.includes("\r\n") ? "CRLF" : "LF";
    } catch {}
    const st = { key: this.context?.key ?? null, groups: o ? (this.group === 0 ? [mine, o] : [o, mine]) : [mine], active: o ? this.group : 0,
      file: this.file, line, col, eol, lang: this.file ? langOf(this.file) : null,
      ro: Boolean(this.file && this.text !== null && !this.canEdit()), dirty: this.dirty(), saving: Boolean(this.saving) };
    const json = JSON.stringify(st);
    if (json !== this.published) { this.published = json; setShared(STATE, st); }
  }

  // A key as a little keycap (the empty editor's hints).
  kbd(text, t) {
    return div().h(20).px(6).flex().flex_none().items_center().rounded(5).border_1().border_color(t.border).bg(t.raised)
      .text_size(11).text_color(t.muted).child(text);
  }

  codeTab(path, t, parked) {
    const g = parked ? this.other : this;
    const on = path === g.file, name = path.split("/").pop();
    const dirty = parked ? this.parkedDirty(g, path) : this.tabDirty(path), closing = !parked && this.closing === path;
    const act = (fn) => (cx) => { if (parked) this.focusGroup(cx); fn(cx); cx.notify(); };
    // Pills: the shown tab raised with its ×; the others only a dirty dot.
    return h_flex().id(`code-tab-${parked ? "p" : "a"}-${path}`).h(28).pl(10).pr(5).gap(7).items_center().flex_none().max_w(220).rounded(7).text_size(12.5).cursor_pointer()
      .tooltip(path)
      .when(on, el => el.bg(parked ? t.hover : t.raised).text_color(parked ? t.muted : t.foreground).border_1().border_color(parked ? t.background : t.border))
      .when(!on, el => el.text_color(t.dim).border_1().border_color(t.background).hover(s => s.bg(t.hover).text_color(t.muted)))
      .on_click((_e, cx) => act(cx => this.openTab(path, cx))(cx))
      .on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); act(cx => this.closeTab(path, cx))(cx); })
      .child(typeIcon(FT, name, t))
      .child(div().min_w(0).truncate().child(name))
      .child(!on && !dirty ? div().size(18).flex_none() : div().id(`code-close-${parked ? "p" : "a"}-${path}`).size(18).flex().flex_none().items_center().justify_center().rounded(5)
        .tooltip(closing ? "Unsaved changes · click again to discard" : dirty ? "Unsaved changes" : "Close (middle-click)")
        .text_color(closing ? t.ansi1 : dirty ? t.foreground : t.dim)
        .hover(s => s.bg(t.hover).text_color(closing ? t.ansi1 : t.foreground))
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); act(cx => this.closeTab(path, cx))(cx); })
        .child(dirty && !closing ? div().size(7).rounded(4).bg(t.accent) : svg("mods/workspace-chrome/x.svg").size(11)));
  }

  // The path as breadcrumbs: the file's icon, folders dim, the file bright.
  crumbs(path, t) {
    const parts = path.split("/"), name = parts[parts.length - 1];
    const sep = () => svg(`${FT}/chevron-right.svg`).size(10).flex_none().text_color(t.dim);
    return h_flex().flex_1().min_w(0).gap(5).items_center().overflow_hidden()
      .children(parts.flatMap((p, i) => {
        const last = i === parts.length - 1;
        return [...(i ? [sep()] : []), h_flex().flex_none().gap(5).items_center().text_color(last ? t.foreground : t.dim)
          .when(last, el => el.child(typeIcon(FT, name, t))).when(!last, el => el.child(svg(`${FT}/folder.svg`).size(12).text_color(t.dim)))
          .child(p)];
      }));
  }

  // Under the tabs: where the file is, notes, and the save / discard / conflict buttons.
  codeBar(t, dirty) {
    return h_flex().h(30).flex_none().pl(14).pr(8).gap(4).items_center().text_size(12).text_color(t.muted).bg(t.background)
      .child(this.crumbs(this.file, t)
        .when(Boolean(this.saving), el => el.child(div().flex_none().pl(8).text_color(t.dim).child("saving…")))
        .when(Boolean(this.editNote), el => el.child(div().min_w(0).pl(8).truncate().text_color(this.conflict || this.leaving || this.closing || this.leavingCode ? t.ansi1 : t.dim).child(this.editNote))))
      .when(this.text !== null && !this.canEdit(), el => el.child(div().px(7).h(20).flex().flex_none().items_center().rounded(10).bg(t.raised).text_size(11).text_color(t.muted)
        .child(this.on ? "Read-only · another machine" : "Read-only · too large")))
      .when(this.editing && this.conflict, el => el
        .child(this.button("files-reload", "refresh", "Reload from disk (drop your edits)", cx => this.reload(cx), t, true, tint(t).reload))
        .child(this.button("files-overwrite", "overwrite", "Overwrite the file on disk", cx => this.save(cx, true), t, true, tint(t).overwrite)))
      .when(this.editing && dirty && !this.conflict, el => el.child(this.button("files-discard", "discard", "Discard changes", cx => this.reload(cx), t, true, tint(t).discard)))
      .when(this.editing && dirty, el => el.child(this.button("files-save", "save", "Save (ctrl+s)", cx => this.save(cx), t, !this.saving, tint(t).save)));
  }

  // The panel header over the panes below: Terminal, the space's tabs, new tab, hide.
  terminalBar(t, mainHidden) {
    const space = spaces().find(s => s.active), shown = space?.tabs ?? [], all = panes();
    const chip = (c) => {
      const lead = all.find(p => p.tab === c.id && p.program?.agent) ?? all.find(p => p.tab === c.id);
      const prog = lead?.program;
      const name = c.named ? c.name : prog?.agent ? clean(lead.title) || prog.name : prog?.name ?? "Terminal";
      const dot = { working: t.working, blocked: t.blocked, done: t.done }[c.status];
      const on = c.active && !mainHidden;
      return h_flex().id(`code-tt-${c.id}`).h(26).px(8).gap(6).items_center().flex_none().max_w(200).rounded(7).cursor_pointer().tooltip(name)
        .when(on, el => el.bg(t.raised).text_color(t.foreground)).when(!on, el => el.text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.muted)))
        .on_click(() => { run("tab.select", { id: c.id }); if (mainHidden) run("layout.show", { id: "main" }); })
        .when(Boolean(prog?.icon), el => el.child(div().flex_none().opacity(on ? 1 : 0.6).child(prog.tint ? svg(prog.icon).size(13) : image(prog.icon).size(13))))
        .when(!prog?.icon, el => el.child(svg("mods/workspace-chrome/terminal.svg").size(13).flex_none()))
        .child(div().min_w(0).truncate().child(name))
        .when(Boolean(dot), el => el.child(div().size(6).rounded(3).flex_none().bg(dot)));
    };
    return h_flex().id("code-terminal-bar").h(38).flex_none().px(8).gap(4).items_center().bg(t.background).border_t(1).border_color(t.border).text_size(12)
      .child(h_flex().id("code-tt-title").h(26).px(8).gap(6).flex_none().items_center().rounded(7).cursor_pointer().font_medium()
        .text_color(mainHidden ? t.muted : t.foreground).hover(s => s.bg(t.hover))
        .on_click(() => run("layout.toggle", { id: "main" }))
        .child(svg(`${FT}/chevron-${mainHidden ? "right" : "down"}.svg`).size(11).text_color(t.dim))
        .child("Terminal"))
      .child(div().w(1).h(16).mx(4).flex_none().bg(t.border))
      .child(h_flex().id("code-tt-row").flex_1().min_w(0).gap(3).items_center().overflow_x_scroll().children(shown.map(chip)))
      .child(this.button("code-new-tab", "mods/workspace-chrome/plus.svg", "New terminal tab", () => run("tab.new", {}), t))
      .child(this.button("code-toggle-terminal", "mods/workspace-chrome/panel-bottom.svg", mainHidden ? "Show the terminal panel" : "Hide the terminal panel",
        () => run("layout.toggle", { id: "main" }), t, true, mainHidden ? null : tint(t).done));
  }

  // The empty editor: what to do, and the keys.
  emptyEditor(t, hasTabs) {
    const row = (label, ...keys) => h_flex().gap(10).items_center().w(260)
      .child(div().flex_1().text_color(t.dim).child(label))
      .child(h_flex().gap(4).children(keys.map(k => this.kbd(k, t))));
    return v_flex().flex_1().min_h(0).items_center().justify_center().gap(18).text_size(12.5)
      .child(div().size(64).flex().items_center().justify_center().rounded(16).bg(t.raised).border_1().border_color(t.border).text_color(t.accent)
        .child(svg(`${FT}/code.svg`).size(28)))
      .child(v_flex().items_center().gap(4)
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child(hasTabs ? "No file shown" : "No file open"))
        .child(div().text_color(t.dim).child("Pick a file in the explorer, or ask the agent in the chat")))
      .child(v_flex().gap(8).pt(4)
        .child(row("Save", "Ctrl", "S"))
        .child(row("Toggle comment", "Ctrl", "/"))
        .child(row("Copy line down", "Ctrl", "Shift", "↓"))
        .child(row("Close a tab", "Middle-click")));
  }

  // One editor group: its tabs and its editor. The parked group draws from its docs; a press
  // in it hands it the keyboard.
  groupPane(t, parked, dirty, showSplit) {
    const g = parked ? this.other : this;
    const doc = parked ? g.docs.get(g.file) : this;
    // The first group's tab bar starts with the chat panel's show / hide button.
    const chatHidden = Boolean(findNode(layout(), "code-chat")?.hidden), first = parked ? this.group !== 0 : this.group === 0;
    const tabs = h_flex().id(`code-tabs-${parked ? "p" : "a"}`).h(40).flex_none().px(6).gap(4).items_center().bg(t.background).border_b(1).border_color(t.border)
      .when(first, el => el.child(this.button("code-toggle-chat", "mods/workspace-chrome/panel-left.svg", chatHidden ? "Show the chat panel" : "Hide the chat panel",
        () => run("layout.toggle", { id: "code-chat" }), t, true, chatHidden ? null : tint(t).done)))
      .child(h_flex().id(`code-tab-row-${parked ? "p" : "a"}`).flex_1().min_w(0).h_full().gap(3).items_center().overflow_x_scroll().children(g.tabs.map(p => this.codeTab(p, t, parked))))
      .when(showSplit, el => el.child(this.button("code-split-editor", "split", "Split editor", cx => this.splitEditor(cx), t, Boolean(this.file))));
    const editor = (code) => div().id(`files-code-${parked ? "p" : "a"}`).flex_1().min_h(0).flex().flex_col().pt(4)
      .child(Editor.new(code).font_family(settings().font_family).text_size(settings().font_size).flex_1().min_h(0));
    const body = !g.file
      ? this.emptyEditor(t, g.tabs.length > 0)
      : v_flex().flex_1().min_h(0).min_w(0)
        .child(parked
          ? h_flex().h(30).flex_none().pl(14).pr(8).items_center().text_size(12).text_color(t.muted).child(this.crumbs(g.file, t))
          : this.codeBar(t, dirty))
        .child(doc?.code ? editor(doc.code) : div().p(14).text_color(t.dim).child(doc?.fileError || "Loading file…"));
    return v_flex().id(`code-group-${parked ? "p" : "a"}`).flex_1().min_w(0).min_h(0).h_full()
      .when(parked, el => el.opacity(0.92).on_mouse_down("left", (_e, cx) => { this.focusGroup(cx); cx.notify(); }))
      .child(tabs).child(body);
  }

  renderCode(cx, t) {
    const mode = shared(CODE);
    if (mode && mode.at !== this.adopted) { this.adopted = mode.at; cx.spawn(async cx => this.adopt(mode, cx)); }
    // The chat's agent finished a turn: files it edited show their new text, unless edited here.
    const rl = shared(RELOAD);
    if (rl && rl !== this.reloaded) { this.reloaded = rl; cx.spawn(async cx => this.reloadClean(cx)); }
    const req = shared(OPEN);
    if (req && req.at !== this.opened) { this.opened = req.at; if (Date.now() - req.at < 10000) cx.spawn(async cx => this.handleOpen(req, cx)); }
    const dirty = this.dirty();
    const mainHidden = Boolean(findNode(layout(), "main")?.hidden);
    const active = this.groupPane(t, false, dirty, !this.other);
    const groups = !this.other ? [active]
      : (() => { const parked = this.groupPane(t, true, false, false), line = div().w(1).flex_none().h_full().bg(t.border);
        return this.group === 0 ? [active, line, parked] : [parked, line, active]; })();
    return this.frame(t, true).bg(t.background)
      .child(h_flex().id("code-groups").flex_1().min_h(0).min_w(0).children(groups))
      .child(this.terminalBar(t, mainHidden));
  }

  // ---- The explorer (right side) ----

  openInEditor(path, close = false, group = null) {
    setShared(OPEN, { key: this.context?.key ?? null, path, close, group, at: Date.now() });
  }

  // The files this folder changed (git), relative to it: source control.
  changed() {
    const base = this.root ? (this.root.endsWith("/") ? this.root : this.root + "/") : null;
    if (!base) return [];
    return Object.entries(this.marks).filter(([p]) => p.startsWith(base)).map(([p, mark]) => ({ path: p.slice(base.length), mark }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  changedList(t) {
    const list = this.changed();
    return v_flex().id("code-changes").flex_1().min_h(0).overflow_y_scrollbar().py(4)
      .when(!list.length, el => el.child(v_flex().items_center().gap(8).pt(32).text_size(12).text_color(t.dim)
        .child(svg("mods/workspace-chrome/circle-check.svg").size(22).text_color(t.ansi2)).child("No changes")))
      .children(list.map(({ path, mark }) => {
        const name = path.split("/").pop(), dir = path.slice(0, -name.length - 1);
        return h_flex().id(`code-ch-${path}`).h(26).flex_none().mx(6).pl(10).pr(8).gap(7).items_center().rounded(6).cursor_pointer().hover(s => s.bg(t.hover))
          .when(path === this.file, el => el.bg(t.selected))
          .on_click(() => { if (mark !== "D") this.openInEditor(path); })
          .child(typeIcon(FT, name, t))
          .child(div().flex_none().max_w(170).truncate().text_color(this.markColor(mark, t)).child(name))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(dir))
          .child(div().w(18).h(18).flex().flex_none().items_center().justify_center().rounded(4).bg(this.markColor(mark, t) + "22")
            .text_size(10.5).font_semibold().text_color(this.markColor(mark, t)).child(mark));
      }));
  }

  // A foldable section heading (Open editors, the folder's name), with an optional count.
  section(id, title, shut, toggle, t, count = null) {
    return h_flex().id(id).h(28).flex_none().mx(6).mt(4).pl(6).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
      .text_size(11).font_semibold().text_color(t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { toggle(); cx.notify(); })
      .child(svg(`${FT}/chevron-${shut ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().child(title))
      .when(count != null && count > 0, el => el.child(div().h(16).px(6).flex().items_center().rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(count))));
  }

  openEditors(st, t) {
    const groups = st?.key === this.context?.key ? st.groups : [];
    const out = [];
    groups.forEach((g, gi) => {
      if (groups.length > 1) out.push(div().h(22).flex_none().pl(20).flex().items_center().text_size(10.5).font_semibold().text_color(t.dim).child(`Group ${gi + 1}`));
      for (const path of g.tabs) {
        const name = path.split("/").pop(), dir = path.slice(0, -name.length - 1), on = path === g.file && gi === st.active, dirty = g.dirty.includes(path);
        out.push(h_flex().id(`code-oe-${gi}-${path}`).h(26).flex_none().mx(6).pl(groups.length > 1 ? 14 : 6).pr(8).gap(7).items_center().rounded(6).cursor_pointer()
          .when(on, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).tooltip(path)
          .on_click(() => this.openInEditor(path, false, gi))
          .child(div().id(`code-oe-x-${gi}-${path}`).size(16).flex().flex_none().items_center().justify_center().rounded(4).text_color(t.dim)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.openInEditor(path, true, gi); })
            .child(dirty ? div().size(7).rounded(4).bg(t.accent) : svg("mods/workspace-chrome/x.svg").size(10)))
          .child(typeIcon(FT, name, t))
          .child(div().flex_none().max_w(150).truncate().text_color(on ? t.foreground : t.muted).child(name))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(dir)));
      }
    });
    if (!out.length) out.push(div().pl(32).h(24).flex().items_center().text_size(12).text_color(t.dim).child("No open files"));
    return out;
  }

  renderExplorer(cx, t) {
    const mode = shared(CODE);
    if (mode && mode.at !== this.adopted) { this.adopted = mode.at; cx.spawn(async cx => this.adopt(mode, cx)); }
    const st = shared(STATE);
    this.file = st?.key === this.context?.key ? st.groups[st.active]?.file ?? null : null; // the tree marks the editor's file
    const side = this.side ?? "files", count = this.changed().length;
    const opened = st?.key === this.context?.key ? st.groups.reduce((n, g) => n + g.tabs.length, 0) : 0;
    const rootName = this.root?.split(/[\\/]/).pop() || this.root || "";
    // A segmented switch: Files | Changes.
    const seg = (id, path, label, on, badge, click) => h_flex().id(id).h(26).px(9).gap(6).flex_1().items_center().justify_center().rounded(6).cursor_pointer().text_size(12)
      .when(on, el => el.bg(t.background).text_color(t.foreground).border_1().border_color(t.border))
      .when(!on, el => el.text_color(t.dim).hover(s => s.text_color(t.foreground)))
      .on_click((_e, cx) => { click(); cx.notify(); })
      .child(svg(path).size(13)).child(label)
      .when(badge > 0, el => el.child(div().h(15).px(5).flex().items_center().rounded(8).bg(t.accent).text_color(t.accent_foreground).text_size(9.5).font_semibold()
        .child(String(badge > 99 ? "99+" : badge))));
    return this.frame(t, true).bg(t.background)
      .child(h_flex().h(40).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(h_flex().flex_1().min_w(0).p(2).gap(2).items_center().rounded(8).bg(t.raised)
          .child(seg("code-x-files", "mods/workspace-chrome/files.svg", "Files", side === "files", 0, () => { this.side = "files"; }))
          .child(seg("code-x-git", "mods/workspace-chrome/git-branch.svg", "Changes", side === "changes", count, () => { this.side = "changes"; })))
        .child(this.button("code-x-exit", `${FT}/exit.svg`, "Leave the code editor", () => setShared(OPEN, { key: this.context?.key ?? null, leave: true, at: Date.now() }), t)))
      .when(side === "files", el => el
        .child(this.section("code-x-open", "Open editors", this.openShut, () => { this.openShut = !this.openShut; }, t, opened))
        .when(!this.openShut, el => el.child(v_flex().flex_none().pb(4).children(this.openEditors(st, t))))
        .child(this.section("code-x-root", rootName, this.rootShut, () => { this.rootShut = !this.rootShut; }, t))
        .when(!this.rootShut, el => el.child(this.tree(t))))
      .when(side === "changes", el => el
        .child(this.section("code-x-changes", "Changes", false, () => {}, t, count))
        .child(this.changedList(t)));
  }

  // ---- The status bar (bottom) ----

  renderStatus(t) {
    const st = shared(STATE), space = spaces().find(s => s.active), file = shared(CODE) ? st?.file : null;
    const item = (child, tip) => h_flex().flex_none().h(20).px(7).gap(5).items_center().rounded(5).tooltip(tip).hover(s => s.bg(t.hover).text_color(t.foreground)).child(child);
    const waiting = agents().filter(a => a.space === space?.id && (a.status === "blocked" || a.status === "done")).length;
    return h_flex().id("code-status").size_full().px(6).gap(2).items_center().bg(t.chrome).text_size(11.5).text_color(t.muted)
      .when(Boolean(space?.branch), el => el.child(item(h_flex().gap(5).items_center()
        .child(svg("mods/workspace-chrome/git-branch.svg").size(12)).child(space.branch), "Branch")))
      .child(item(h_flex().gap(5).items_center().child(svg("mods/workspace-chrome/folder.svg").size(12)).child(space?.name ?? ""), "Space"))
      .when(waiting > 0, el => el.child(item(h_flex().gap(5).items_center().text_color(t.blocked)
        .child(div().size(6).rounded(3).bg(t.blocked)).child(`${waiting} agent${waiting > 1 ? "s" : ""} need${waiting > 1 ? "" : "s"} you`), "Agents")))
      .child(div().flex_1())
      .when(Boolean(file && st.saving), el => el.child(item("Saving…", "Saving")))
      .when(Boolean(file && st.ro), el => el.child(item("Read-only", "This file can't be edited here")))
      .when(Boolean(file) && st.line != null, el => el.child(item(`Ln ${st.line}, Col ${st.col}`, "Cursor")))
      .when(Boolean(file && st.eol), el => el.child(item(st.eol, "Line endings")))
      .when(Boolean(file && st.lang), el => el.child(item(h_flex().gap(5).items_center().child(typeIcon(FT, file.split("/").pop(), t))
        .child(LANG_NAME[st.lang] ?? st.lang), "Language")));
  }

  endDrag(cx) {
    if (!this.drag) return;
    this.drag = null;
    try { localStorage.setItem("treeWidth", String(this.treeW)); } catch {}
    cx.notify();
  }

  // The open file: read-only preview with Edit, or the editor with Save / Done.
  fileView(t, dirty) {
    return v_flex().id("files-file").flex_1().min_h(0).min_w(0)
      .when(this.canEdit(), el => el.child(h_flex().h(34).flex_none().px(8).gap(4).items_center().border_b(1).border_color(t.border).text_size(12)
        .child(h_flex().flex_1().min_w(0).gap(6).items_center()
          .when(this.editing, el => el.child(div().px(6).h(20).flex().flex_none().items_center().rounded(4).bg(t.accent + "26").text_color(t.accent).child("Editing")))
          .when(dirty, el => el.child(div().flex_none().text_color(t.foreground).child("●")))
          .when(Boolean(this.saving), el => el.child(div().flex_none().text_color(t.dim).child("saving…")))
          .when(Boolean(this.editNote), el => el.child(div().min_w(0).truncate().text_color(this.conflict || this.leaving ? t.ansi1 : t.dim).child(this.editNote))))
        .when(!this.editing, el => el.child(this.button("files-edit", "edit", "Edit", cx => this.setEditing(true, cx), t, true, tint(t).edit)))
        .when(this.editing && this.conflict, el => el
          .child(this.button("files-reload", "refresh", "Reload from disk (drop your edits)", cx => this.reload(cx), t, true, tint(t).reload))
          .child(this.button("files-overwrite", "overwrite", "Overwrite the file on disk", cx => this.save(cx, true), t, true, tint(t).overwrite)))
        .when(this.editing && dirty && !this.conflict, el => el.child(this.button("files-discard", "discard", "Discard changes", cx => this.reload(cx), t, true, tint(t).discard)))
        .when(this.editing, el => el
          .child(this.button("files-save", "save", "Save (ctrl+s)", cx => this.save(cx), t, dirty && !this.saving, tint(t).save))
          .child(this.button("files-done", "check", "Done", cx => this.setEditing(false, cx), t, true, tint(t).done)))))
      // Double-click the preview to start editing, keeping the word it selected.
      .child(this.code
        ? div().id("files-code").flex_1().min_h(0).flex().flex_col()
          .on_mouse_down("left", (e, cx) => { if (!this.editing && e.click_count === 2 && this.canEdit()) this.setEditing(true, cx); })
          .child(Editor.new(this.code).font_family(settings().font_family).text_size(settings().font_size).flex_1().min_h(0))
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…"));
  }
}
