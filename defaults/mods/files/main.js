// A lazy file browser for the focused pane's folder, with bounded previews. A local file's
// preview turns into an editor with Edit: ctrl+s saves, refusing if the file changed on disk.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input } from "gpui-base";
import { spaces, panes, agents, focused, exec, readTextFile, writeTextFile, watchFolder, theme, settings, window, layout, run, shared, setShared, openOverlay, props, pickFolder, home } from "herdr";
import { typeIcon, folderIcon } from "./filetypes.js";
import { Chat } from "./chat.js";
import { GitGraph } from "./graph.js"; // mods/git-graph's graph, as an editor tab

const FT = "mods/files";

// Source control in the code editor (stage, commit, push, pull). These come from mods/changes:
// a mod imports only from its own folder. Network git never waits for a password nobody can type.
const QUIET = ["GIT_TERMINAL_PROMPT=0", "GIT_MERGE_AUTOEDIT=no", "GIT_EDITOR=true"];
// The ⋯ menu (mods/git-menu) hands its work to whoever opened it, by owner: here, the explorer.
const GITOP = "changes.gitop";
// The explorer's branch sync counts for the status bar, and the status bar's asks of the
// explorer (sync, git graph): { key, kind, at }.
const SYNC_STATE = "files.code.sync", SCM_ASK = "files.code.scm";
const tail = (text, n = 3) => (text ?? "").trim().split("\n").map((l) => l.trim()).filter(Boolean).slice(-n).join(" · ");
function gitError(r, command) {
  const detail = [r.stdout, r.stderr].map((s) => (s ?? "").trim()).filter(Boolean).join("\n");
  const key = detail.split("\n").map((l) => l.trim()).filter((l) => /^(error|fatal|CONFLICT|! \[)/.test(l));
  return new Error((key.length ? key.slice(0, 3).join(" · ") : tail(detail, 4)) || `${command} failed (exit ${r.code})`);
}
// Generate: one commit line from Claude (haiku), for the staged diff, else every listed change.
const GENERATE = `
ai=$(command -v claude-auto || command -v claude) || { echo "Claude Code (claude) is not installed here" >&2; exit 127; }
kind=$1; shift
g() { git --no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false "$@"; }
prompt="Write a git commit message for the changes on stdin. Answer with one line under 72 characters and nothing else: no quotes, no code fences, no explanation. Match the style of these recent commit subjects:
$(g log -15 --format=%s 2>/dev/null)"
{
  if [ "$kind" = cached ]; then g diff --cached --no-color --no-ext-diff --stat -- "$@"; g diff --cached --no-color --no-ext-diff -- "$@"
  else
    if g rev-parse -q --verify HEAD >/dev/null; then g diff --no-color --no-ext-diff --stat HEAD -- "$@"; g diff --no-color --no-ext-diff HEAD -- "$@"
    else g diff --no-color --no-ext-diff --cached -- "$@"; g diff --no-color --no-ext-diff -- "$@"; fi
    g ls-files --others --exclude-standard -- "$@" | sed 's/^/untracked file: /'
  fi
} | head -c 60000 | "$ai" -p --model haiku --no-session-persistence --tools "" --setting-sources "" --output-format text "$prompt"
`;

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
// The tab bar's Code button (mods/sheet-tabs) asks a shown Files panel to enter, so the editor
// opens what the panel had open; with no panel shown, the tab bar enters by itself.
const ENTER = "files.code.enter";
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
    this.entered = shared(ENTER)?.at; // only requests made from now on
    if (this.part === "explorer") {
      this.scmState(); // source control's message box
      // The ⋯ menu's work for this copy only, and none left over from before it started.
      this.uid = `${Date.now()}-${Math.random()}`; this.opSeq = shared(GITOP)?.seq ?? null;
      this.askSeen = shared(SCM_ASK)?.at ?? null;
    }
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
      this.pending = new Set(); this.marks = {}; this.xys = {}; this.sync = null; this.scmNote = null; this.show(null); this.error = null; this.limited = false;
      this.loading = false;
      if (this.isCode) {
        this.graph = null; this.graphTab = false; this.showGraph = false;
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
        const marks = {}, xys = {};
        let covered = dirtyAtListing, sync = null;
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
            const xy = entry.slice(0, 2), abs = under(root, entry.slice(3));
            marks[abs] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
            xys[abs] = xy; // index and work tree apart, for source control's Staged / Changes
          }
          // Source control's push / pull counts: commits behind and ahead of the upstream.
          if (this.part === "explorer") {
            const ab = await exec("git", ["rev-list", "--left-right", "--count", "@{u}...HEAD"], { cwd, on }).catch(() => null);
            const [behind, ahead] = ab?.code === 0 ? ab.stdout.trim().split(/\s+/).map(Number) : [];
            // No upstream: offer to publish the branch, if there's a remote to publish to.
            const remotes = ab?.code === 0 ? null : await exec("git", ["remote"], { cwd, on }).catch(() => null);
            sync = ab?.code === 0 ? { behind: behind || 0, ahead: ahead || 0 } : remotes?.stdout.trim() ? { none: true, remote: remotes.stdout.split("\n").map(l => l.trim()).includes("origin") ? "origin" : remotes.stdout.trim().split("\n")[0].trim() } : null;
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.xys = xys; this.sync = sync; this.error = null;
        if (this.part === "explorer") {
          const v = JSON.stringify({ key: context.key, sync });
          if (v !== this.syncSent) { this.syncSent = v; setShared(SYNC_STATE, { key: context.key, sync }); }
        }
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
      out.push(h_flex().id(`file-${path}`).h(code ? 22 : 28).flex_none().pl(code ? 8 + depth * 12 : 8 + depth * 18).pr(code ? 10 : 8).gap(code ? 5 : 7).items_center().cursor_pointer().hover(s => s.bg(t.hover))
        .when(!code, el => el.rounded(7))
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
    return v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().when(this.isCode, el => el.pb(6)).when(!this.isCode, el => el.p(6)).children(this.rows("", 0, [], t))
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
    // The tab bar's Code button: enter from here, handing over this panel's file and folders.
    const enter = shared(ENTER);
    if (enter && enter.at !== this.entered) { this.entered = enter.at; if (Date.now() - enter.at < 3000) cx.spawn(async cx => this.enterCode(cx)); }
    // The editor was left: show the file it had open (unless this panel has edits of its own).
    const back = shared(BACK);
    if (back && back.at !== this.back) { this.back = back.at; cx.spawn(async cx => this.adoptBack(back, cx)); }
    const dirty = this.dirty();
    const root = layout();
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
    this.closing = null; this.leavingCode = false; this.showGraph = false;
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
    if (req.graph) return this.showGraphTab(cx);
    if (req.leave) return this.leaveCode(cx); // the explorer's leave button: unsaved tabs ask first
    if (req.group != null && this.other && req.group !== this.group) this.focusGroup(cx);
    if (req.close) { if (this.tabs.includes(req.path)) this.closeTab(req.path, cx); }
    else { this.openTab(req.path, cx); if (req.line) this.pendingLine = { path: req.path, line: req.line }; }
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
      file: this.showGraph ? null : this.file, line, col, eol, lang: this.file && !this.showGraph ? langOf(this.file) : null,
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
    const on = path === g.file && (parked || !this.showGraph), name = path.split("/").pop();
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
    const current = shown.find(c => c.active);
    // The pane a split goes beside: the shown tab's focused one, else its first.
    const mine = all.filter(p => p.tab === current?.id), target = mine.find(p => p.focused) ?? mine[0];
    const tab = (id, on, child, click, tip) => h_flex().id(id).h_full().px(8).gap(6).items_center().flex_none().cursor_pointer().tooltip(tip)
      .border_b(2).border_color(on ? t.accent : "#00000000").text_color(on ? t.foreground : t.dim).hover(s => s.text_color(t.foreground))
      .on_click(click).child(child);
    const chip = (c) => {
      const lead = all.find(p => p.tab === c.id && p.focused) ?? all.find(p => p.tab === c.id && p.program?.agent) ?? all.find(p => p.tab === c.id);
      const prog = lead?.program;
      const name = c.named ? c.name : prog?.agent ? clean(lead.title) || prog.name : prog?.name ?? "Terminal";
      const dot = { working: t.working, blocked: t.blocked, done: t.done }[c.status];
      const on = c.active && !mainHidden;
      return tab(`code-tt-${c.id}`, on, h_flex().gap(6).items_center().max_w(190)
        .child(prog?.icon ? div().flex_none().opacity(on ? 1 : 0.6).child(prog.tint ? svg(prog.icon).size(13) : image(prog.icon).size(13)) : svg("mods/workspace-chrome/terminal.svg").size(13).flex_none())
        .child(div().min_w(0).truncate().child(name))
        .when(Boolean(dot), el => el.child(div().size(6).rounded(3).flex_none().bg(dot))),
        () => { run("tab.select", { id: c.id }); if (mainHidden) run("layout.show", { id: "main" }); }, name);
    };
    return h_flex().id("code-terminal-bar").h(34).flex_none().pl(10).pr(6).gap(2).items_center().bg(t.background).border_t(1).border_color(t.border).text_size(12)
      .child(tab("code-tt-title", !mainHidden, div().text_size(11).font_semibold().child("TERMINAL"), () => run("layout.toggle", { id: "main" }), mainHidden ? "Show the terminal panel" : "Hide the terminal panel"))
      .child(div().w(1).h(14).mx(6).flex_none().bg(t.border))
      .child(h_flex().id("code-tt-row").flex_1().min_w(0).h_full().gap(2).items_center().overflow_x_scroll().children(shown.map(chip)))
      .child(this.button("code-new-tab", "mods/workspace-chrome/plus.svg", "New terminal", () => run("tab.new", {}), t))
      .when(Boolean(target) && !mainHidden, el => el.child(this.button("code-split-term", "split", "Split terminal", () => run("pane.split", { direction: "right", pane: target.pane }), t)))
      .child(this.button("code-toggle-terminal", mainHidden ? "mods/workspace-chrome/panel-bottom.svg" : "mods/workspace-chrome/x.svg", mainHidden ? "Show the terminal panel" : "Hide the terminal panel",
        () => run("layout.toggle", { id: "main" }), t));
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
      .child(h_flex().id(`code-tab-row-${parked ? "p" : "a"}`).flex_1().min_w(0).h_full().gap(3).items_center().overflow_x_scroll().children(g.tabs.map(p => this.codeTab(p, t, parked))).when(!parked && Boolean(this.graphTab), el => el.child(this.graphChip(t))))
      .when(showSplit, el => el.child(this.button("code-split-editor", "split", "Split editor", cx => this.splitEditor(cx), t, Boolean(this.file))));
    const editor = (code) => div().id(`files-code-${parked ? "p" : "a"}`).flex_1().min_h(0).flex().flex_col().pt(4)
      .child(Editor.new(code).font_family(settings().font_family).text_size(settings().font_size).flex_1().min_h(0));
    const body = !parked && this.showGraph && this.graph
      ? v_flex().id("code-graph").flex_1().min_h(0).min_w(0).child(this.graph.render())
      : !g.file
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
    if (this.graph && Object.getPrototypeOf(this.graph) !== GitGraph.prototype) Object.setPrototypeOf(this.graph, GitGraph.prototype);
    const mode = shared(CODE);
    if (mode && mode.at !== this.adopted) { this.adopted = mode.at; cx.spawn(async cx => this.adopt(mode, cx)); }
    // The chat's agent finished a turn: files it edited show their new text, unless edited here.
    const rl = shared(RELOAD);
    if (rl && rl !== this.reloaded) { this.reloaded = rl; cx.spawn(async cx => this.reloadClean(cx)); }
    const req = shared(OPEN);
    if (req && req.at !== this.opened) { this.opened = req.at; if (Date.now() - req.at < 10000) cx.spawn(async cx => this.handleOpen(req, cx)); }
    // A search result asked for a line: select it once its file has loaded.
    const pl = this.pendingLine;
    if (pl && this.file === pl.path && this.code && typeof this.text === "string") {
      this.pendingLine = null;
      const lines = this.text.split("\n"), n = Math.min(pl.line, lines.length) - 1;
      let at = 0; for (let i = 0; i < n; i++) at += lines[i].length + 1;
      try { this.code.set_selected_range({ start: at, end: at + lines[n].length }); this.code.focus(); } catch {}
    }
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

  // ---- Source control: the message box, Staged / Changes with + − ↺ per file, commit, push, pull ----
  // Every git command runs in the editor's folder with paths relative to it (changed() lists only
  // what's under it), so Commit never takes files the list didn't show.
  scmState() {
    if (this.scm) return this.scm;
    const input = InputState.new({ placeholder: "Message (Enter to commit)" });
    this.scm = { input, busy: null, generating: false, genSeq: 0, discard: null, shut: new Set() };
    input.on("submit", (_e, cx) => this.commit(cx));
    return this.scm;
  }

  // The listed changes as git sees them: in the index (Staged) and in the work tree (Changes).
  scmGroups() {
    const base = this.root ? (this.root.endsWith("/") ? this.root : this.root + "/") : "";
    const staged = [], changes = [];
    for (const f of this.changed()) {
      const xy = this.xys?.[base + f.path] ?? " M", x = xy[0], y = xy[1];
      const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
      if (xy !== "??" && x !== " " && !conflict) staged.push({ ...f, mark: x === "A" ? "A" : x === "D" ? "D" : "M" });
      if (xy === "??" || y !== " " || conflict) changes.push({ ...f, mark: conflict ? "U" : xy === "??" ? "A" : y === "D" ? "D" : "M", untracked: xy === "??" });
    }
    // Staged elsewhere in the repo (above or beside this folder): git commit would take these too.
    const outside = Object.entries(this.xys ?? {}).filter(([p, xy]) => !p.startsWith(base) && xy !== "??" && xy[0] !== " ")
      .map(([p]) => p.split("/").pop());
    return { staged, changes, outside };
  }

  // A new git status now, not the scan cached for the next 10 s.
  rescan(cx) {
    const c = this.context;
    if (!c) return;
    c.dirtyAt = Date.now(); c.catchUp = true;
    if (!this.loading) this.refresh(cx);
  }

  // Runs git steps in order in the folder ([args, timeout?] each), stops at the first failure,
  // then rescans. ok(stdout of the last step) says how it went.
  scmRun(label, steps, cx, ok = null) {
    const S = this.scmState(), cwd = this.root, on = this.on, context = this.context;
    if (!cwd || S.busy) return;
    S.busy = label; this.scmNote = null;
    let committed = false;
    cx.spawn(async cx => {
      try {
        let out = "";
        for (const [args, timeout] of steps) {
          const r = await exec("env", [...QUIET, "git", ...args], { cwd, on, timeout: timeout ?? 30000 });
          if (r.code !== 0) throw gitError(r, `git ${args.find(a => !a.startsWith("-"))}`);
          if (args[0] === "commit") committed = true;
          out = r.stdout;
        }
        if (this.context === context && ok) { const text = ok(out); if (text) this.scmNote = { text }; }
      } catch (e) {
        if (committed) S.input.set_value("");
        if (this.context === context) this.scmNote = { error: true, text: `${committed ? "Committed, but the push failed" : `${label} failed`}: ${e?.message ?? e}` };
      }
      finally { S.busy = null; this.rescan(cx); cx.notify(); }
    });
    cx.notify();
  }

  stage(paths, cx) { if (paths.length) this.scmRun("Stage", [[["--literal-pathspecs", "add", "-A", "--", ...paths]]], cx); }
  unstage(paths, cx) { if (paths.length) this.scmRun("Unstage", [[["--literal-pathspecs", "reset", "-q", "--", ...paths]]], cx); }

  // Throws away a file's unstaged change (a new file: deletes it). Asks first: the first press
  // arms it for 3 s, the second does it.
  discard(f, cx) {
    const S = this.scmState(), at = Date.now();
    if (S.discard?.path !== f.path) {
      S.discard = { path: f.path, at };
      cx.timer.after(3000, cx => { if (S.discard?.at === at) { S.discard = null; cx.notify(); } });
      return;
    }
    S.discard = null;
    const args = f.untracked ? ["--literal-pathspecs", "clean", "-f", "-q", "--", f.path] : ["--literal-pathspecs", "restore", "--worktree", "--", f.path];
    this.scmRun("Discard", [[args]], cx, () => `Discarded ${f.path}`);
  }

  // Commits what's staged; with nothing staged, stages the listed changes first (as VS Code does).
  // push: then pushes (setting the upstream on a branch's first push). From the ⋯ menu also:
  // all (stage every listed change first), stagedOnly, amend (an empty message keeps the last), signoff.
  commit(cx, push = false, opts = {}) {
    const S = this.scmState(), message = S.input.value().trim(), amend = Boolean(opts.amend);
    if (S.busy || S.generating) return;
    if (!message && !amend) { this.scmNote = { error: true, text: "Type a commit message first" }; S.input.focus(); cx.notify(); return; }
    const { staged, changes, outside } = this.scmGroups();
    if (outside.length) {
      this.scmNote = { error: true, text: `${outside.length} file${outside.length > 1 ? "s are" : " is"} staged outside this folder (${outside.slice(0, 3).join(", ")}${outside.length > 3 ? "…" : ""}): unstage ${outside.length > 1 ? "them" : "it"} first, or commit from the Changes panel` };
      cx.notify(); return;
    }
    const listed = changes.filter(f => f.mark !== "U").map(f => f.path);
    const extra = opts.all || (!opts.stagedOnly && !staged.length) ? listed : [];
    if (opts.stagedOnly && !staged.length && !amend) { this.scmNote = { error: true, text: "Nothing is staged: stage files with + first" }; cx.notify(); return; }
    if (!staged.length && !extra.length && !amend) { this.scmNote = { error: true, text: "No changes to commit" }; cx.notify(); return; }
    const steps = [];
    if (extra.length) steps.push([["--literal-pathspecs", "add", "-A", "--", ...extra]]);
    steps.push([["commit", ...(message ? ["-m", message] : ["--no-edit"]), ...(amend ? ["--amend"] : []), ...(opts.signoff ? ["--signoff"] : [])], 120000]); // hooks can take a while
    if (push) steps.push([this.sync?.none ? ["push", "-u", this.sync.remote, "HEAD"] : ["push"], 120000]);
    const what = amend ? "Amended" : "Committed";
    this.scmRun(push ? "Commit & push" : amend ? "Amend" : "Commit", steps, cx, out => {
      S.input.set_value("");
      return push ? `${what} and pushed${message ? `: ${message}` : ""}` : tail(out, 1) || `${what}${message ? `: ${message}` : ""}`;
    });
  }

  // The ⋯ menu's work (mods/git-menu), asked for this explorer. Commits, staging and discards go
  // through the folder-scoped functions above; the rest is repo-wide git, run as the Changes panel runs it.
  menuOp(op, cx) {
    const S = this.scmState();
    if (["view", "sort", "mode", "preview"].includes(op.kind)) return;
    if (op.kind === "commit") return this.commit(cx, false, { all: op.all, stagedOnly: !op.all && !op.smart, amend: op.amend, signoff: op.signoff });
    const { staged, changes } = this.scmGroups();
    const say = (text) => { this.scmNote = { error: true, text }; cx.notify(); };
    if (op.kind === "stage-all" || op.kind === "discard-all") {
      const items = changes.filter(f => f.mark !== "U" && (op.tracked ? !f.untracked : op.untracked ? f.untracked : true));
      if (!items.length) return say(op.kind === "stage-all" ? "Nothing to stage" : "Nothing to discard");
      if (op.kind === "stage-all") return this.stage(items.map(f => f.path), cx);
      // Many files at once: the note asks, its button does it.
      const fresh = items.filter(f => f.untracked).length;
      this.scmNote = { error: true, text: `Discard ${items.length} file${items.length > 1 ? "s" : ""}?${fresh ? ` ${fresh} new file${fresh > 1 ? "s are" : " is"} deleted.` : ""} This can't be undone.`,
        confirm: { label: "Discard", run: cx => this.discardAll(items, cx) } };
      cx.notify(); return;
    }
    if (op.kind === "unstage-all") return staged.length ? this.unstage(staged.map(f => f.path), cx) : say("Nothing is staged");
    const cwd = this.root, on = this.on, context = this.context, label = op.label ?? "Git";
    if (!cwd) return say("Not a git repository");
    if (S.busy) return say(`${label} didn't run: ${S.busy} is still running`);
    S.busy = label; this.scmNote = null;
    cx.spawn(async cx => {
      const opts = { cwd, on, timeout: 300000 };
      try {
        let out = "";
        if (op.kind === "git") {
          for (const args of op.steps) {
            const r = await exec("env", [...QUIET, "git", ...args], opts);
            if (r.code !== 0) throw gitError(r, `git ${args[0]}`);
            out = `${r.stdout}\n${r.stderr}`;
          }
        } else if (op.kind === "sh") {
          const r = await exec("env", [...QUIET, "sh", "-c", op.script, "sh", ...(op.args ?? [])], opts);
          if (r.code !== 0) throw gitError(r, label);
          out = `${r.stdout}\n${r.stderr}`;
        } else if (op.kind === "undo") {
          // As VS Code: the commit goes, its changes stay staged and its message comes back.
          const msg = await exec("git", ["log", "-1", "--format=%B"], opts);
          if (msg.code !== 0) throw new Error("There is no commit to undo");
          const parent = await exec("git", ["rev-parse", "-q", "--verify", "HEAD~1"], opts);
          const r = parent.code === 0 ? await exec("git", ["reset", "--soft", "HEAD~1"], opts) : await exec("git", ["update-ref", "-d", "HEAD"], opts);
          if (r.code !== 0) throw gitError(r, "git reset --soft HEAD~1");
          if (!S.input.value().trim()) S.input.set_value(msg.stdout.trim().split("\n")[0]);
          out = "Last commit undone: its changes are staged";
        } else if (op.kind === "clone") {
          // Here: a folder picked for it; on another machine: next to this folder. It opens as a new space.
          const into = on ? cwd.replace(/\/[^/]+\/?$/, "") || "/" : await pickFolder({ prompt: "Clone into" });
          if (!into) { out = "Clone cancelled"; }
          else {
            const name = op.url.replace(/[/:]+$/, "").split(/[/:]/).pop().replace(/\.git$/, "") || "repo";
            S.busy = `Cloning ${name}`; cx.notify();
            const r = await exec("env", [...QUIET, "git", "clone", "--", op.url, name], { cwd: into, on, timeout: 600000 });
            if (r.code !== 0) throw gitError(r, `git clone ${op.url}`);
            const folder = `${into.replace(/\/$/, "")}/${name}`;
            run("space.new", { folder, machine: on ?? "" });
            out = `Cloned into ${folder.replace(home(), "~")}`;
          }
        } else return;
        if (this.context === context) this.scmNote = { text: `${label}: ${tail(out, 1) || "done"}` };
      } catch (e) { if (this.context === context) this.scmNote = { error: true, text: `${label} failed: ${e?.message ?? e}` }; }
      finally { S.busy = null; this.rescan(cx); cx.notify(); }
    });
    cx.notify();
  }

  // The status bar's sync: pull then push, or publish a branch with no upstream.
  syncNow(cx) {
    const sync = this.sync;
    if (!sync) { this.scmNote = { error: true, text: "Nothing to sync with: this repository has no remote" }; cx.notify(); return; }
    if (sync.none) this.scmRun("Publish", [[["push", "-u", sync.remote, "HEAD"], 120000]], cx, () => `Published to ${sync.remote}`);
    else this.scmRun("Sync", [[["pull", "--no-edit"], 120000], [["push"], 120000]], cx, () => "Synced");
  }

  // Git Graph: the repo's history (mods/git-graph).
  openGraph(cx) {
    if (!this.root) return;
    setShared(OPEN, { key: this.context?.key ?? null, graph: true, at: Date.now() });
  }

  // ---- Git Graph as an editor tab (the editor copy) ----
  // Not a file: its own chip after the file tabs and its own flag, so this.file and everything
  // reading it (save, status bar, explorer, chat) stay as they are. Made here, from a task.
  showGraphTab(cx) {
    if (!this.root) return;
    if (!this.graph || this.graph.opts.root !== this.root) {
      const g = Object.create(GitGraph.prototype);
      g.opts = { root: this.root, on: this.on ?? null, embedded: true };
      g.init(null, cx);
      this.graph = g;
    }
    this.graphTab = true; this.showGraph = true;
    cx.notify();
  }

  closeGraphTab(cx) {
    this.graph = null; this.graphTab = false; this.showGraph = false;
    cx.notify();
  }

  graphChip(t) {
    const on = this.showGraph;
    return h_flex().id("code-tab-graph").h(28).pl(10).pr(5).gap(7).items_center().flex_none().rounded(7).text_size(12.5).cursor_pointer()
      .when(on, el => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
      .when(!on, el => el.text_color(t.dim).border_1().border_color(t.background).hover(s => s.bg(t.hover).text_color(t.muted)))
      .on_click((_e, cx) => { this.showGraph = true; this.closing = null; cx.notify(); })
      .on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); this.closeGraphTab(cx); })
      .child(svg(`${FT}/scm-graph.svg`).size(14).text_color(t.ansi4))
      .child("Git Graph")
      .child(div().id("code-close-graph").size(18).flex().flex_none().items_center().justify_center().rounded(5).tooltip("Close (middle-click)")
        .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.closeGraphTab(cx); })
        .child(svg("mods/workspace-chrome/x.svg").size(11)));
  }

  discardAll(items, cx) {
    const tracked = items.filter(f => !f.untracked).map(f => f.path), fresh = items.filter(f => f.untracked).map(f => f.path), steps = [];
    if (tracked.length) steps.push([["--literal-pathspecs", "restore", "--worktree", "--", ...tracked]]);
    if (fresh.length) steps.push([["--literal-pathspecs", "clean", "-f", "-q", "--", ...fresh]]);
    this.scmRun("Discard", steps, cx, () => `Discarded ${items.length} file${items.length > 1 ? "s" : ""}`);
  }

  generate(cx) {
    const S = this.scmState(), cwd = this.root, on = this.on, context = this.context;
    if (!cwd || S.busy || S.generating) return;
    const { staged, changes } = this.scmGroups();
    if (!staged.length && !changes.length) return;
    const seq = ++S.genSeq;
    S.generating = true; this.scmNote = null;
    cx.spawn(async cx => {
      try {
        const args = staged.length ? ["cached", ...staged.map(f => f.path)] : ["all", ...changes.map(f => f.path)];
        const r = await exec("env", ["GIT_LITERAL_PATHSPECS=1", "sh", "-c", GENERATE, "sh", ...args], { cwd, on, timeout: 120000 });
        if (seq !== S.genSeq) return;
        const line = (r.stdout ?? "").split("\n").map(l => l.trim().replace(/^["'`]+|["'`]+$/g, "").trim()).filter(Boolean).pop();
        if (r.code !== 0 || !line) throw new Error(tail(r.stderr, 1) || `exit code ${r.code}`);
        if (this.context === context) { S.input.set_value(line); S.input.focus(); }
      } catch (e) { if (seq === S.genSeq && this.context === context) this.scmNote = { error: true, text: `Could not write a message: ${e?.message ?? e}` }; }
      finally { if (seq === S.genSeq) { S.generating = false; cx.notify(); } }
    });
    cx.notify();
  }

  // A small icon button for a row or heading; its press doesn't reach the row (which opens the file).
  scmIcon(id, icon, tip, act, t, color = null) {
    return div().id(id).size(20).flex().flex_none().items_center().justify_center().rounded(4).cursor_pointer()
      .text_color(color ?? t.dim).tooltip(tip).hover(s => s.bg(t.selected).text_color(color ?? t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); act(cx); cx.notify(); })
      .child(svg(`${FT}/${icon}.svg`).size(13));
  }

  scmRow(f, group, t) {
    const S = this.scm, name = f.path.split("/").pop(), dir = f.path.slice(0, -name.length - 1);
    const color = this.markColor(f.mark, t), arming = group === "changes" && S.discard?.path === f.path;
    const rowKey = `${group}:${f.path}`, hovered = this.scmHover === rowKey;
    return h_flex().id(`code-ch-${group}-${f.path}`).h(26).flex_none().mx(6).pl(10).pr(6).gap(7).items_center().rounded(6).cursor_pointer()
      .hover(s => s.bg(t.hover)).when(f.path === this.file, el => el.bg(t.selected))
      // The row's buttons show while the pointer is on it, as in VS Code.
      .on_hover((on, cx) => { if (on) this.scmHover = rowKey; else if (this.scmHover === rowKey) this.scmHover = null; cx.notify(); })
      .on_click(() => { if (f.mark !== "D") this.openInEditor(f.path); })
      .child(typeIcon(FT, name, t))
      .child(div().flex_none().max_w(150).truncate().text_color(color).when(f.mark === "D", el => el.line_through()).child(name))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(dir))
      .child(h_flex().flex_none().gap(1).items_center().when(!arming && !hovered, el => el.invisible())
        .when(group === "changes", el => el
          .when(f.mark !== "U", el => el.child(arming ? div().id(`code-dc-${f.path}`).h(20).px(6).flex().items_center().rounded(4).cursor_pointer().bg(t.ansi1 + "22").text_size(11).text_color(t.ansi1)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.discard(f, cx); cx.notify(); }).child(f.untracked ? "Delete?" : "Discard?")
            : this.scmIcon(`code-d-${f.path}`, "scm-discard", f.untracked ? "Delete this new file" : "Discard changes", cx => this.discard(f, cx), t)))
          .child(this.scmIcon(`code-s-${f.path}`, "scm-add", "Stage", cx => this.stage([f.path], cx), t)))
        .when(group === "staged", el => el.child(this.scmIcon(`code-u-${f.path}`, "scm-remove", "Unstage", cx => this.unstage([f.path], cx), t))))
      .child(div().w(18).h(18).flex().flex_none().items_center().justify_center().rounded(4).bg(color + "22")
        .text_size(10.5).font_semibold().text_color(color).child(f.mark));
  }

  changedList(t) {
    const S = this.scm;
    if (!S) return v_flex().id("code-changes").flex_1().min_h(0);
    const { staged, changes } = this.scmGroups(), sync = this.sync ?? {};
    const busy = S.busy || (S.generating ? "Writing a message" : null), any = staged.length + changes.length > 0;
    const group = (id, title, list, actions) => {
      const shut = S.shut.has(id);
      return [this.section(`code-scm-${id}`, title, shut, () => { shut ? S.shut.delete(id) : S.shut.add(id); }, t, list.length, actions),
        ...(shut ? [] : list.map(f => this.scmRow(f, id, t)))];
    };
    const primary = (id, label, act, enabled) => div().id(id).h(28).flex_1().flex().items_center().justify_center().gap(6).rounded(6).when(Boolean(this.sync), el => el.rounded_l(6).rounded_r(0)).text_size(12.5).font_medium()
      .bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim)
      .when(enabled, el => el.cursor_pointer().hover(s => s.opacity(0.9))).on_click((_e, cx) => { if (enabled) act(cx); })
      .child(svg(`${FT}/scm-check.svg`).size(13)).child(label);
    const canCommit = any && !busy;
    const pushPull = [];
    if (!sync.none && sync.behind) pushPull.push(["code-scm-pull", "arrow-down", `Pull ${sync.behind} commit${sync.behind > 1 ? "s" : ""}`, cx => this.scmRun("Pull", [[["pull", "--ff-only"], 120000]], cx, out => tail(out, 1) || "Pulled")]);
    if (sync.none || sync.ahead) pushPull.push(["code-scm-push", "arrow-up", sync.none ? `Publish this branch to ${sync.remote}` : `Push ${sync.ahead} commit${sync.ahead > 1 ? "s" : ""}`,
      cx => this.scmRun("Push", [[sync.none ? ["push", "-u", this.sync.remote, "HEAD"] : ["push"], 120000]], cx, () => "Pushed")]);
    return v_flex().id("code-changes").flex_1().min_h(0)
      // The message box: Generate sits in it; Commit (Enter) under it, Commit & push beside.
      .child(v_flex().flex_none().px(10).pt(6).pb(8).gap(6)
        .child(h_flex().items_center().gap(4).pl(8).pr(3).py(2).rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(13)
          .child(div().flex_1().min_w(0).child(Input.new(S.input)))
          .child(S.generating ? div().size(20).flex().flex_none().items_center().justify_center().child(svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.dim).spin(900))
            : this.scmIcon("code-scm-gen", "scm-sparkle", "Write a commit message (Claude)", cx => this.generate(cx), t)))
        .child(h_flex().gap(1)
          .child(primary("code-scm-commit", busy ? `${busy}…` : staged.length || !any ? "Commit" : "Commit all", cx => this.commit(cx), canCommit))
          .when(Boolean(this.sync), el => el.child(div().id("code-scm-commit-push").h(28).w(30).flex().flex_none().items_center().justify_center().rounded_r(6)
            .bg(canCommit ? t.solid : t.raised).text_color(canCommit ? t.solid_foreground : t.dim).tooltip("Commit & push")
            .when(canCommit, el => el.cursor_pointer().hover(s => s.opacity(0.9))).on_click((_e, cx) => { if (canCommit) this.commit(cx, true); })
            .child(svg(`${FT}/arrow-up.svg`).size(13)))))
        .when(Boolean(this.scmNote), el => el.child(div().text_size(11.5).text_color(this.scmNote.error ? t.ansi1 : t.ansi2).child(this.scmNote.text)))
        .when(Boolean(this.scmNote?.confirm), el => el.child(h_flex().gap(6)
          .child(div().id("code-scm-confirm").h(24).px(10).flex().items_center().rounded(6).cursor_pointer().bg(t.ansi1).text_size(12).text_color("#ffffff")
            .hover(s => s.opacity(0.9)).on_click((_e, cx) => { const c = this.scmNote?.confirm; this.scmNote = null; c?.run(cx); cx.notify(); }).child(this.scmNote.confirm.label))
          .child(div().id("code-scm-cancel").h(24).px(10).flex().items_center().rounded(6).cursor_pointer().bg(t.raised).text_size(12).text_color(t.foreground)
            .hover(s => s.bg(t.hover)).on_click((_e, cx) => { this.scmNote = null; cx.notify(); }).child("Cancel")))))
      .child(v_flex().id("code-changes-list").flex_1().min_h(0).overflow_y_scrollbar().pb(4)
        .when(!any, el => el.child(v_flex().items_center().gap(8).pt(24).text_size(12).text_color(t.dim)
          .child(svg("mods/workspace-chrome/circle-check.svg").size(22).text_color(t.ansi2)).child("No changes")))
        .when(staged.length > 0, el => el.children(group("staged", "Staged changes", staged,
          [["code-scm-unstage-all", `${FT}/scm-remove.svg`, "Unstage all", cx => this.unstage(staged.map(f => f.path), cx)]])))
        .when(changes.length > 0, el => el.children(group("changes", "Changes", changes,
          [["code-scm-stage-all", `${FT}/scm-add.svg`, "Stage all", cx => this.stage(changes.filter(f => f.mark !== "U").map(f => f.path), cx)]]))))
      .when(pushPull.length > 0, el => el.child(h_flex().flex_none().px(10).py(6).gap(6).border_t(1).border_color(t.border)
        .children(pushPull.map(([id, icon, label, act]) => h_flex().id(id).h(26).flex_1().gap(6).items_center().justify_center().rounded(6).cursor_pointer()
          .bg(t.raised).text_size(12).text_color(t.foreground).hover(s => s.bg(t.hover))
          .on_click((_e, cx) => { if (!S.busy) { act(cx); cx.notify(); } })
          .child(svg(`${FT}/${icon}.svg`).size(13)).child(label)))));
  }

  // A foldable section heading, as Cursor draws them: full width, capitals, actions on the right.
  section(id, title, shut, toggle, t, count = null, actions = []) {
    return h_flex().id(id).h(24).flex_none().pl(4).pr(6).gap(4).items_center().cursor_pointer()
      .text_size(11).font_semibold().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { toggle(); cx.notify(); })
      .child(svg(`${FT}/chevron-${shut ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().child(String(title).toUpperCase()))
      .when(!shut, el => el.children(actions.map(([aid, icon, tip, act]) => div().id(aid).size(20).flex().flex_none().items_center().justify_center().rounded(4)
        .text_color(t.dim).tooltip(tip).hover(s => s.bg(t.selected).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); act(cx); cx.notify(); })
        .child(svg(icon).size(13)))))
      .when(count != null && count > 0, el => el.child(div().h(16).px(6).flex().flex_none().items_center().rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(count))));
  }

  // Open editors: per group when the editor is split; x on the row under the pointer or the shown one.
  openEditors(st, t) {
    const groups = st?.key === this.context?.key ? st.groups : [];
    const out = [];
    groups.forEach((g, gi) => {
      if (groups.length > 1) out.push(div().h(22).flex_none().pl(20).flex().items_center().text_size(11).font_semibold().text_color(t.muted).child(`GROUP ${gi + 1}`));
      for (const path of g.tabs) {
        const name = path.split("/").pop(), dir = path.slice(0, -name.length - 1), on = path === g.file && gi === st.active, dirty = g.dirty.includes(path);
        const key = `${gi}:${path}`, hot = this.hoverOE === key;
        out.push(h_flex().id(`code-oe-${gi}-${path}`).h(22).flex_none().pl(groups.length > 1 ? 18 : 10).pr(8).gap(5).items_center().cursor_pointer()
          .when(on, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).tooltip(path)
          .on_hover((h, cx) => { if (h) this.hoverOE = key; else if (this.hoverOE === key) this.hoverOE = null; cx.notify(); })
          .on_click(() => this.openInEditor(path, false, gi))
          .child(div().id(`code-oe-x-${gi}-${path}`).size(16).flex().flex_none().items_center().justify_center().rounded(4).text_color(t.muted)
            .hover(s => s.bg(t.selected).text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.openInEditor(path, true, gi); })
            .child(hot || (on && !dirty) ? svg("mods/workspace-chrome/x.svg").size(11) : dirty ? div().size(7).rounded(4).bg(t.foreground) : div()))
          .child(typeIcon(FT, name, t))
          .child(div().flex_none().max_w(160).truncate().text_color(on ? t.foreground : t.muted).child(name))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(dir)));
      }
    });
    if (!out.length) out.push(div().pl(30).h(22).flex().items_center().text_size(12).text_color(t.dim).child("No open files"));
    return out;
  }

  // ---- Search (ripgrep in the folder) ----

  searchState() {
    if (this.search) return this.search;
    const input = InputState.new({ placeholder: "Search" });
    this.search = { input, query: "", results: [], files: 0, busy: false, error: null, shut: new Set() };
    input.on("change", (_e, cx) => this.searchSoon(cx));
    input.on("submit", (_e, cx) => this.runSearch(cx));
    return this.search;
  }
  searchSoon(cx) {
    const q = this.search.input.value();
    cx.spawn(async cx => { await cx.sleep(300); if (this.search.input.value() === q) this.runSearch(cx); });
  }
  runSearch(cx) {
    const S = this.search, q = S.input.value().trim();
    if (q === S.query && !S.error) return;
    S.query = q;
    if (!q || !this.root) { S.results = []; S.files = 0; S.error = null; cx.notify(); return; }
    S.busy = true; cx.notify();
    cx.spawn(async cx => {
      let r = null;
      try {
        // Through head: a search over a big folder (a home) stops at 2,000 lines.
        r = await exec("bash", ["-c", 'rg "$@" | head -n 2000', "rg", "--line-number", "--no-heading", "--color", "never", "--smart-case", "--fixed-strings", "--max-count", "50",
          "--max-columns", "240", "--max-columns-preview", "--", q, "."], { cwd: this.root, on: this.on ?? undefined, timeout: 20000 });
      } catch (e) { r = { code: 2, stdout: "", stderr: String(e) }; }
      if (S.query !== q) return; // typed on meanwhile
      const byFile = new Map();
      for (const line of (r.stdout ?? "").split("\n").slice(0, 2000)) {
        const m = /^(?:\.\/)?(.+?):(\d+):(.*)$/.exec(line);
        if (!m) continue;
        if (!byFile.has(m[1])) byFile.set(m[1], []);
        byFile.get(m[1]).push({ line: Number(m[2]), text: m[3] });
      }
      S.results = [...byFile.entries()].map(([path, hits]) => ({ path, hits }));
      S.files = S.results.length;
      S.error = r.code > 1 ? (r.stderr || "Search failed").split("\n")[0] : null;
      S.busy = false;
      cx.notify();
    });
  }
  // A result line, with the match marked.
  hitText(text, q, t) {
    const lead = text.replace(/^\s+/, ""), at = lead.toLowerCase().indexOf(q.toLowerCase());
    if (at < 0 || !q) return div().flex_1().min_w(0).truncate().child(lead);
    const pre = at > 24 ? "…" + lead.slice(at - 20, at) : lead.slice(0, at);
    return h_flex().flex_1().min_w(0).overflow_hidden()
      .child(div().flex_none().child(pre))
      .child(div().flex_none().rounded(2).bg(t.accent + "40").text_color(t.foreground).child(lead.slice(at, at + q.length)))
      .child(div().flex_1().min_w(0).truncate().child(lead.slice(at + q.length)));
  }
  searchView(t) {
    const S = this.searchState(), total = S.results.reduce((n, f) => n + f.hits.length, 0);
    const rows = [];
    for (const f of S.results) {
      const name = f.path.split("/").pop(), dir = f.path.slice(0, -name.length - 1), shut = S.shut.has(f.path);
      rows.push(h_flex().id(`code-sr-${f.path}`).h(22).flex_none().pl(6).pr(8).gap(5).items_center().cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { shut ? S.shut.delete(f.path) : S.shut.add(f.path); cx.notify(); })
        .child(svg(`${FT}/chevron-${shut ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
        .child(typeIcon(FT, name, t))
        .child(div().flex_none().max_w(150).truncate().child(name))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(dir))
        .child(div().h(16).px(6).flex().flex_none().items_center().rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(f.hits.length))));
      if (!shut) f.hits.forEach((h, i) => rows.push(h_flex().id(`code-sh-${f.path}-${i}`).h(22).flex_none().pl(36).pr(8).gap(6).items_center().cursor_pointer()
        .text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(`${f.path}:${h.line}`)
        .on_click(() => setShared(OPEN, { key: this.context?.key ?? null, path: f.path, line: h.line, at: Date.now() }))
        .child(this.hitText(h.text, S.query, t))));
    }
    return v_flex().flex_1().min_h(0)
      .child(div().flex_none().mx(10).mt(8).mb(6).px(8).py(3).rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(13).child(Input.new(S.input)))
      .child(div().flex_none().px(12).pb(6).text_size(11.5).text_color(S.error ? t.ansi1 : t.dim)
        .child(S.error ?? (S.busy ? "Searching…" : !S.query ? "Type to search the folder's files (ripgrep, .gitignore respected)"
          : total ? `${total}${total >= 2000 ? "+" : ""} result${total === 1 ? "" : "s"} in ${S.files} file${S.files === 1 ? "" : "s"}` : "No results")))
      .child(v_flex().id("code-search-results").flex_1().min_h(0).overflow_y_scrollbar().pb(6).children(rows));
  }

  renderExplorer(cx, t) {
    const mode = shared(CODE);
    if (mode && mode.at !== this.adopted) { this.adopted = mode.at; cx.spawn(async cx => this.adopt(mode, cx)); }
    const st = shared(STATE);
    this.file = st?.key === this.context?.key ? st.groups[st.active]?.file ?? null : null; // the tree marks the editor's file
    const ask = shared(SCM_ASK);
    if (ask && ask.at !== this.askSeen) {
      const fresh = this.askSeen !== undefined && ask.key === this.context?.key && Date.now() - ask.at < 5000;
      this.askSeen = ask.at;
      if (fresh) cx.spawn(async cx => { if (ask.kind === "sync") this.syncNow(cx); else if (ask.kind === "graph") this.openGraph(cx); });
    }
    const op = shared(GITOP);
    if (op?.seq && op.seq !== this.opSeq) { this.opSeq = op.seq; if (this.uid && op.owner === this.uid) cx.spawn(async cx => this.menuOp(op, cx)); }
    if (this.part === "explorer" && !this.uid) { this.uid = `${Date.now()}-${Math.random()}`; this.opSeq = op?.seq ?? null; } // hot-reloaded from before
    if (this.part === "explorer" && !this.scm && !this.scmMaking) { this.scmMaking = true; cx.spawn(async cx => { this.scmState(); this.scmMaking = false; cx.notify(); }); }
    const side = this.side ?? "files", count = this.changed().length;
    const opened = st?.key === this.context?.key ? st.groups.reduce((n, g) => n + g.tabs.length, 0) : 0;
    const rootName = this.root?.split(/[\\/]/).pop() || this.root || "";
    // The activity bar: Explorer, Search, Source Control; leave on the right.
    const act = (id, path, tip, on, badge, click) => div().id(id).size(30).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer().tooltip(tip)
      .when(on, el => el.bg(t.raised).text_color(t.foreground)).when(!on, el => el.text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { click(); cx.notify(); })
      .child(div().relative().size(18).flex().items_center().justify_center().child(svg(path).size(17))
        .when(badge > 0, el => el.child(div().absolute().top(-6).right(-9).h(14).min_w(14).px(3).flex().items_center().justify_center().rounded(7)
          .bg(t.accent).text_color(t.accent_foreground).text_size(9).font_semibold().child(String(badge > 99 ? "99+" : badge)))));
    const title = (text, ...rest) => h_flex().h(30).flex_none().pl(12).pr(6).items_center().text_size(11).font_semibold().text_color(t.muted)
      .child(div().flex_1().child(text)).children(rest);
    return this.frame(t, true).bg(t.background)
      .child(h_flex().h(42).flex_none().px(8).gap(2).items_center().border_b(1).border_color(t.border)
        .child(act("code-x-files", "mods/workspace-chrome/files.svg", "Explorer", side === "files", 0, () => { this.side = "files"; }))
        .child(act("code-x-search", "mods/workspace-chrome/search.svg", "Search", side === "search", 0, () => { this.side = "search"; this.searchState().input.focus(); }))
        .child(act("code-x-git", "mods/workspace-chrome/git-branch.svg", "Source control", side === "changes", count, () => { this.side = "changes"; }))
        .child(div().flex_1())
        .child(this.button("code-x-exit", `${FT}/exit.svg`, "Leave the code editor", () => setShared(OPEN, { key: this.context?.key ?? null, leave: true, at: Date.now() }), t)))
      .when(side === "files", el => el
        .child(this.section("code-x-open", "Open editors", this.openShut, () => { this.openShut = !this.openShut; }, t, this.openShut ? opened : null))
        .when(!this.openShut, el => el.child(v_flex().flex_none().pb(2).children(this.openEditors(st, t))))
        .child(this.section("code-x-root", rootName, this.rootShut, () => { this.rootShut = !this.rootShut; }, t, null, [
          ["code-x-collapse", "mods/workspace-chrome/minus.svg", "Collapse folders", () => { this.folders.clear(); }],
        ]))
        .when(!this.rootShut, el => el.child(this.tree(t))))
      .when(side === "search", el => el.child(title("SEARCH")).child(this.searchView(t)))
      .when(side === "changes", el => el
        .child(title("SOURCE CONTROL", div().h(16).px(6).mr(4).flex().items_center().rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(count)),
          this.scmIcon("code-scm-tb-commit", "scm-check", "Commit", cx => this.commit(cx), t),
          this.scmIcon("code-scm-refresh", "scm-refresh", "Refresh", cx => this.rescan(cx), t),
          this.scmIcon("code-scm-graph", "scm-graph", "Git Graph", cx => this.openGraph(cx), t),
          div().id("code-scm-more").child(this.scmIcon("code-scm-more-b", "scm-more", "More actions…", () => openOverlay({ mod: "git-menu", kind: "popup", at: "pointer", width: 270, height: 500,
            props: { root: this.root, on: this.on ?? null, owner: this.uid, noView: true } }), t))))
        .child(this.changedList(t)));
  }

  // ---- The status bar (bottom) ----

  renderStatus(t) {
    const st = shared(CODE) ? shared(STATE) : null, space = spaces().find(s => s.active), file = st?.file ?? null;
    const item = (child, tip) => h_flex().flex_none().h(20).px(7).gap(5).items_center().rounded(5).tooltip(tip).hover(s => s.bg(t.hover).text_color(t.foreground)).child(child);
    // A click asks the explorer, which has the folder's git state.
    const ask = (id, kind, child, tip) => item(child, tip).id(id).cursor_pointer().on_click(() => setShared(SCM_ASK, { key: key(), kind, at: Date.now() }));
    const sy = shared(SYNC_STATE), sync = sy?.key === key() ? sy.sync : null;
    const counts = sync && !sync.none ? [sync.behind ? `${sync.behind}↓` : "", sync.ahead ? `${sync.ahead}↑` : ""].filter(Boolean).join(" ") : "";
    const waiting = agents().filter(a => a.space === space?.id && (a.status === "blocked" || a.status === "done")).length;
    return h_flex().id("code-status").size_full().px(6).gap(2).items_center().bg(t.chrome).text_size(11.5).text_color(t.muted)
      .when(Boolean(space?.branch), el => el
        .child(item(h_flex().gap(5).items_center().child(svg("mods/workspace-chrome/git-branch.svg").size(12)).child(space.branch), "Branch"))
        .when(Boolean(sync), el => el.child(ask("code-st-sync", "sync", h_flex().gap(4).items_center().child(svg(`${FT}/scm-refresh.svg`).size(12)).when(Boolean(counts), el => el.child(counts)),
          sync?.none ? `Publish ${space.branch} to ${sync.remote}` : counts ? `Synchronize changes (${counts})` : "Synchronize changes"))))
      .child(item(h_flex().gap(5).items_center().child(svg("mods/workspace-chrome/folder.svg").size(12)).child(space?.name ?? ""), "Space"))
      .when(Boolean(space?.branch), el => el.child(ask("code-st-graph", "graph", h_flex().gap(5).items_center().child(svg(`${FT}/scm-graph.svg`).size(12)).child("Git Graph"), "Show the commit graph")))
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
