// The code editor's AI chat (left side, props.part "chat"): chats with an agent the person
// picks (Claude Code, Codex, Cursor Agent, Antigravity), each message one headless run of
// that agent in the project folder, continuing its session. Chats are kept per folder.
import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, TextView, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, theme, shared, setShared, knownAgents, readTextFile, home, run as command } from "herdr";

const STATE = "files.code.state", RELOAD = "files.code.reload";

// What a tool call did, in a few words.
const short = (s, n = 70) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const toolLine = (name, input = {}) => {
  const target = input.file_path ?? input.path ?? input.notebook_path ?? input.pattern ?? input.command ?? input.url ?? input.query ?? input.description ?? "";
  return `${name}${target ? ` ${short(target)}` : ""}`;
};
const lines = (out) => out.split("\n").map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

// What a login shell prints, a line at a time, without the zero-width marks some CLIs add.
const shellLines = async (cmd) => {
  const r = await exec("bash", ["-lc", cmd], { timeout: 60000 });
  return (r.stdout ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").split("\n").map(l => l.trim()).filter(Boolean);
};
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
// "claude-opus-5-5" → "Opus 5.5"; other names stay as they are.
const modelName = (id) => {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?/.exec(id ?? "");
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : id;
};
const flag = (name, v) => v ? [name, v] : [];

// How to run each agent once without a terminal, and how to read what it said.
// opt: { model, effort } chosen for the chat (null: the CLI's own default).
const ENGINES = {
  claude: {
    name: "Claude Code", bin: "claude", program: "claude",
    argv: (msg, sid, opt) => ["claude", "-p", msg, "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits",
      ...flag("--model", opt.model), ...flag("--effort", opt.effort), ...(sid ? ["--resume", sid] : [])],
    efforts: () => EFFORTS,
    // Claude Code can't list its models; these are the current ones (any full name works).
    models: async () => ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"].map(id => ({ id, label: modelName(id) })),
    parse(out) {
      let session = null, text = "", tools = [], error = null, model = null;
      for (const e of lines(out)) {
        if (e.session_id) session = e.session_id;
        if (e.type === "system" && e.subtype === "init" && e.model) model = e.model;
        if (e.type === "assistant") for (const c of e.message?.content ?? []) if (c.type === "tool_use") tools.push(toolLine(c.name, c.input));
        if (e.type === "result") { text = e.result ?? text; if (e.is_error) error = e.result || "The run failed"; }
      }
      return { session, text, tools, error, model };
    },
  },
  codex: {
    name: "Codex", bin: "codex", program: "codex",
    argv: (msg, sid, opt) => ["codex", "exec", "--skip-git-repo-check", "--json", "-s", "workspace-write",
      ...flag("-m", opt.model), ...(opt.effort ? ["-c", `model_reasoning_effort="${opt.effort}"`] : []), ...(sid ? ["resume", sid] : []), msg],
    // Each model says which efforts it takes.
    efforts: (model, list) => list?.find(m => m.id === model)?.efforts ?? EFFORTS,
    async models() {
      const d = JSON.parse(await readTextFile(`${home()}/.codex/models_cache.json`));
      return (d.models ?? d).filter(m => m.visibility === "list")
        .map(m => ({ id: m.slug, label: m.display_name ?? m.slug, efforts: (m.supported_reasoning_levels ?? []).map(e => e.effort).filter(Boolean) }));
    },
    parse(out) {
      let session = null, texts = [], tools = [], error = null;
      for (const e of lines(out)) {
        if (e.type === "thread.started") session = e.thread_id;
        if (e.type === "item.completed") {
          const it = e.item ?? {};
          if (it.type === "agent_message") texts.push(it.text);
          else if (it.type === "command_execution") tools.push(`Ran ${short(it.command)}`);
          else if (it.type === "file_change") tools.push(`Edited ${(it.changes ?? []).map(c => c.path?.split("/").pop()).join(", ") || "files"}`);
          else if (it.type === "web_search") tools.push(`Searched ${short(it.query)}`);
        }
        if (e.type === "error" || e.type === "turn.failed") error = e.message ?? e.error?.message ?? "The run failed";
      }
      return { session, text: texts.join("\n\n"), tools, error };
    },
  },
  "cursor-agent": {
    name: "Cursor Agent", bin: "cursor-agent", program: "cursor",
    argv: (msg, sid, opt) => ["cursor-agent", "-p", msg, "--output-format", "json", ...flag("--model", opt.model), ...(sid ? ["--resume", sid] : [])],
    efforts: () => null, // Cursor's model names carry the effort (…-high, …-xhigh)
    models: async () => (await shellLines("cursor-agent --list-models")).map(l => l.match(/^(\S+) - (.+?)(?: \((?:current|default)[^)]*\))*$/)).filter(Boolean)
      .map(m => ({ id: m[1], label: m[2] })).filter(m => m.id !== "auto"),
    parse(out) {
      const e = lines(out).reverse().find(x => x.result !== undefined || x.session_id) ?? {};
      return { session: e.session_id ?? null, text: e.result ?? "", tools: [], error: e.is_error ? e.result : null };
    },
  },
  agy: {
    name: "Antigravity", bin: "agy", program: "agy",
    argv: (msg, sid, opt) => ["agy", "-p", msg, "--output-format", "json", "--mode", "accept-edits",
      ...flag("--model", opt.model), ...flag("--effort", opt.effort), ...(sid ? ["--conversation", sid] : [])],
    efforts: () => EFFORTS,
    models: async () => (await shellLines("agy models")).map(l => l.split("\t")).filter(p => p.length >= 2).map(([id, label]) => ({ id, label })),
    parse(out) {
      const e = lines(out).reverse().find(x => x.conversation_id || x.response !== undefined) ?? {};
      return { session: e.conversation_id ?? null, text: (e.response ?? "").trim(), tools: [], error: e.status && e.status !== "SUCCESS" ? `The run ended: ${e.status}` : null };
    },
  },
};

function folder() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  return pane?.cwd || f?.cwd || space?.folder || null;
}

export class Chat {
  init(cx) {
    this.input = TextareaState.new({ placeholder: "Plan, build, ask… (Enter sends)", rows: 3 });
    this.input.set_auto_grow(2, 10);
    this.input.on("submit", (e, cx) => { if (!e?.shift) this.send(cx); });
    this.scroll = ScrollHandle.new();
    this.installed = null; this.picking = false; this.withFile = true;
    this.folder = null; this.chats = []; this.at = 0; this.running = new Map();
    this.menu = null; this.models = {}; // menu: "model" | "effort"; models: engine -> list | "loading" | "failed"
    cx.spawn(async cx => {
      // Which agents this machine has: the shell agents start in decides, as for the + menu.
      let known = [];
      try { known = await knownAgents({}); } catch {}
      this.icons = {}; this.installed = [];
      for (const [id, eng] of Object.entries(ENGINES)) {
        // Cursor's launcher is `agent`; its headless CLI is cursor-agent.
        const k = known.find(a => a.run?.[0] === eng.bin || (id === "cursor-agent" && a.run?.[0] === "agent"));
        if (k?.icon) this.icons[id] = k;
        const r = await exec("bash", ["-lc", `command -v ${eng.bin}`]).catch(() => null);
        if (r?.code === 0) this.installed.push(id);
      }
      cx.notify();
    });
  }

  // Chats belong to the folder the space is in; switching folders shows that folder's.
  load() {
    const f = folder();
    if (f === this.folder) return;
    this.save();
    this.folder = f;
    try { const s = JSON.parse(localStorage.getItem(`chats:${f}`) ?? "null"); this.chats = s?.chats ?? []; this.at = s?.at ?? 0; } catch { this.chats = []; this.at = 0; }
  }
  save() {
    if (!this.folder) return;
    try { localStorage.setItem(`chats:${this.folder}`, JSON.stringify({ chats: this.chats.slice(-20), at: this.at })); } catch {}
  }
  chat() { return this.chats[this.at] ?? null; }

  newChat(engine) {
    // A new chat starts with the model and effort last picked for that agent.
    let pref = {};
    try { pref = JSON.parse(localStorage.getItem(`chat.pref.${engine}`) ?? "{}") ?? {}; } catch {}
    this.chats.push({ id: `c${Date.now().toString(36)}`, engine, session: null, messages: [], model: pref.model ?? null, effort: pref.effort ?? null });
    this.at = this.chats.length - 1; this.picking = false; this.save();
    this.input.focus();
  }
  // Model and effort for the shown chat; the choice also becomes that agent's default.
  choose(c, key, value) {
    c[key] = value;
    if (key === "model") { const ok = ENGINES[c.engine].efforts(value, this.modelList(c.engine)); if (c.effort && ok && !ok.includes(c.effort)) c.effort = null; }
    try { localStorage.setItem(`chat.pref.${c.engine}`, JSON.stringify({ model: c.model, effort: c.effort })); } catch {}
    this.menu = null; this.save();
  }
  modelList(engine) { const l = this.models[engine]; return Array.isArray(l) ? l : null; }
  loadModels(engine, cx) {
    if (this.models[engine] && this.models[engine] !== "failed") return;
    this.models[engine] = "loading";
    cx.spawn(async cx => {
      try { const l = await ENGINES[engine].models(); this.models[engine] = l.length ? l : "failed"; } catch { this.models[engine] = "failed"; }
      cx.notify();
    });
  }

  closeChat(i) {
    this.chats.splice(i, 1);
    this.at = Math.max(0, Math.min(this.at, this.chats.length - 1)); this.save();
  }

  send(cx) {
    let text = this.input.value().replace(/\n+$/, "").trim();
    if (!text || !this.folder) return;
    let c = this.chat();
    if (!c) { const first = this.installed?.[0]; if (!first) return; this.newChat(first); c = this.chat(); }
    if (this.running.has(c.id)) return;
    this.input.set_value("");
    const st = shared(STATE), file = this.withFile && st?.file ? st.file : null;
    c.messages.push({ role: "user", text, file });
    if (!c.title) c.title = short(text, 28);
    const prompt = file ? `(I have ${file} open in the editor.)\n\n${text}` : text;
    const eng = ENGINES[c.engine], pid = `/tmp/herdr-chat-${c.id}.pid`, cwd = this.folder;
    this.running.set(c.id, { pid, started: Date.now() });
    this.save(); this.toEnd(); cx.notify();
    cx.spawn(async cx => {
      let msg;
      try {
        // Through a login shell (the agents' PATH), keeping its pid so Stop can end it.
        const r = await exec("bash", ["-lc", 'echo $$ > "$0"; exec "$@" </dev/null', pid, ...eng.argv(prompt, c.session, { model: c.model ?? null, effort: c.effort ?? null })], { cwd, timeout: 600000 });
        const got = eng.parse(r.stdout ?? "");
        if (got.session) c.session = got.session;
        // The model that answered: what the agent reported, else the one picked.
        const used = got.model ?? c.model;
        if (got.model && !c.model) c.usedDefault = got.model;
        const stopped = this.running.get(c.id)?.stopped;
        msg = got.error || (!got.text && r.code !== 0)
          ? { role: "error", text: stopped ? "Stopped." : got.error || short(r.stderr || `${eng.name} exited with ${r.code}`, 400), tools: got.tools }
          : { role: "agent", text: got.text || "(no reply)", tools: got.tools, model: used ? modelName(used) : null, effort: c.effort ?? null };
      } catch (e) { msg = { role: "error", text: short(String(e), 400) }; }
      this.running.delete(c.id);
      c.messages.push(msg);
      this.save(); this.toEnd();
      setShared(RELOAD, Date.now()); // the agent may have edited open files
      cx.notify();
    });
  }

  stop(c) {
    const run = this.running.get(c.id);
    if (!run) return;
    run.stopped = true;
    exec("sh", ["-c", 'kill "$(cat "$1")" 2>/dev/null; pkill -P "$(cat "$1")" 2>/dev/null; true', "stop", run.pid]).catch(() => {});
  }

  toEnd() { this.wantEnd = true; }

  icon(engine, size = 14) {
    const p = this.icons?.[engine];
    if (!p?.icon) return div().size(size).flex_none().rounded(4).bg(theme().raised);
    return p.tint ? svg(p.icon).size(size).flex_none() : image(p.icon).size(size).flex_none();
  }

  // ---- drawing ----

  button(id, path, tip, click, t, on = false) {
    return div().id(id).size(26).flex().flex_none().items_center().justify_center().rounded(5).cursor_pointer().tooltip(tip)
      .text_color(on ? t.foreground : t.muted).when(on, el => el.bg(t.selected)).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { click(cx); cx.notify(); }).child(svg(path).size(14));
  }

  picker(t) {
    const list = this.installed ?? [];
    return v_flex().id("chat-picker").flex_none().mx(10).mt(6).p(4).rounded(8).bg(t.popover).border_1().border_color(t.border)
      .child(div().px(8).py(4).text_size(11).text_color(t.dim).child(this.installed ? "NEW CHAT WITH" : "Looking for agents…"))
      .when(this.installed && !list.length, el => el.child(div().px(8).py(4).text_size(12.5).text_color(t.muted).child("No supported agent CLI found (claude, codex, cursor-agent, agy)")))
      .children(list.map(id => h_flex().id(`chat-pick-${id}`).h(30).px(8).gap(8).items_center().rounded(5).cursor_pointer().text_size(13)
        .hover(s => s.bg(t.hover)).on_click((_e, cx) => { this.newChat(id); cx.notify(); })
        .child(this.icon(id, 16)).child(div().flex_1().child(ENGINES[id].name))
        .child(div().text_size(11.5).text_color(t.dim).child(ENGINES[id].bin))));
  }

  // No chat open: every agent this machine has, one card each; a click starts a chat with it.
  start(t) {
    const list = this.installed ?? [];
    const what = { claude: "Anthropic's coding agent", codex: "OpenAI's coding agent", "cursor-agent": "Cursor's agent, many models", agy: "Google Antigravity's agent" };
    return v_flex().id("chat-start").flex_1().min_h(0).px(16).pt(28).gap(6).overflow_y_scrollbar()
      .child(div().flex_none().text_size(15).font_semibold().text_color(t.foreground).child("Start a chat"))
      .child(div().flex_none().pb(10).text_size(12.5).text_color(t.dim)
        .child(`Pick an agent. It works in ${this.folder?.split("/").pop() || "this folder"} and can edit files; changes show in the editor.`))
      .when(!this.installed, el => el.child(div().flex_none().text_size(12.5).text_color(t.dim).child("Looking for agents…")))
      .when(Boolean(this.installed) && !list.length, el => el.child(div().flex_none().text_size(12.5).text_color(t.muted)
        .child("No supported agent CLI found. Install one of: claude, codex, cursor-agent, agy.")))
      .children(list.map(id => h_flex().id(`chat-start-${id}`).flex_none().h(52).px(12).gap(12).items_center().rounded(10).cursor_pointer()
        .bg(t.raised).border_1().border_color(t.border).hover(s => s.bg(t.hover).border_color(t.input))
        .on_click((_e, cx) => { this.newChat(id); cx.notify(); })
        .child(div().size(30).flex().flex_none().items_center().justify_center().rounded(8).bg(t.background).child(this.icon(id, 18)))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().text_size(13).text_color(t.foreground).child(ENGINES[id].name))
          .child(div().truncate().text_size(11.5).text_color(t.dim).child(what[id] ?? ENGINES[id].bin)))
        .child(svg("mods/workspace-chrome/chevron-right.svg").size(13).flex_none().text_color(t.dim))));
  }

  // The model or effort list, above the composer.
  optionMenu(c, t) {
    const eng = ENGINES[c.engine], list = this.modelList(c.engine), state = this.models[c.engine];
    const row = (id, value, label, detail, on) => h_flex().id(id).h(28).px(8).gap(8).items_center().flex_none().rounded(5).cursor_pointer().text_size(12.5)
      .text_color(on ? t.foreground : t.muted).when(on, el => el.bg(t.selected)).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { this.choose(c, this.menu, value); cx.notify(); })
      .child(div().flex_1().min_w(0).truncate().child(label))
      .when(Boolean(detail), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(detail)))
      .when(on, el => el.child(svg("mods/workspace-chrome/check.svg").size(12).flex_none()));
    const items = this.menu === "model"
      ? [row("chat-opt-default", null, "Default", "from the CLI's settings", !c.model),
        ...(state === "loading" ? [div().px(8).py(6).text_size(12).text_color(t.dim).child("Loading models…")] : []),
        ...(state === "failed" ? [div().px(8).py(6).text_size(12).text_color(t.dim).child(`Couldn't list ${eng.name}'s models`)] : []),
        ...(list ?? []).map((m, i) => row(`chat-opt-m${i}`, m.id, m.label, m.label.toLowerCase() === m.id ? null : m.id, c.model === m.id))]
      : [row("chat-opt-default", null, "Default", "from the CLI's settings", !c.effort),
        ...(eng.efforts(c.model, list) ?? []).map((e, i) => row(`chat-opt-e${i}`, e, e[0].toUpperCase() + e.slice(1), null, c.effort === e))];
    // A fixed height: a max height on a scroll area keeps the whole max.
    return v_flex().id("chat-options").flex_none().mx(10).mb(-4).p(4).h(Math.min(300, 34 + 28 * items.length)).rounded(8).bg(t.popover).border_1().border_color(t.border).overflow_y_scrollbar()
      .child(div().px(8).py(4).text_size(11).text_color(t.dim).child(this.menu === "model" ? "MODEL" : "EFFORT"))
      .children(items);
  }

  chip(id, label, tip, menu, c, t) {
    const on = this.menu === menu;
    return h_flex().id(id).h(24).px(6).gap(4).items_center().flex_shrink_1().min_w(0).max_w(160).rounded(5).cursor_pointer().text_size(12)
      .text_color(on ? t.foreground : t.muted).when(on, el => el.bg(t.selected)).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => { this.menu = on ? null : menu; this.picking = false; if (menu === "model") this.loadModels(c.engine, cx); cx.notify(); })
      .child(div().min_w(0).truncate().child(label)).child(svg("mods/workspace-chrome/chevron-down.svg").size(10).flex_none());
  }

  message(m, i, c, t) {
    if (m.role === "user") return v_flex().id(`chat-m-${i}`).flex_none().gap(4).mx(10).px(12).py(9).rounded(8).bg(t.raised).border_1().border_color(t.border)
      .when(Boolean(m.file), el => el.child(h_flex().gap(5).items_center().text_size(11.5).text_color(t.dim)
        .child(svg("mods/workspace-chrome/file-text.svg").size(12)).child(m.file)))
      .child(div().text_size(13).text_color(t.foreground).child(m.text));
    return v_flex().id(`chat-m-${i}`).flex_none().gap(6).px(14)
      .when(Boolean(m.tools?.length), el => el.child(v_flex().gap(2).text_size(12).text_color(t.dim)
        .children(m.tools.slice(0, 30).map((l, j) => h_flex().id(`chat-t-${i}-${j}`).gap(6).items_center()
          .child(div().size(5).rounded(3).flex_none().bg(t.dim)).child(div().min_w(0).truncate().child(l))))
        .when(m.tools.length > 30, el => el.child(div().pl(11).child(`… ${m.tools.length - 30} more`)))))
      .child(m.role === "error"
        ? div().text_size(13).text_color(t.ansi1).child(m.text)
        : TextView.markdown(`chat-md-${c.id}-${i}`, m.text).text_size(13).text_color(t.foreground).selectable(true))
      .when(Boolean(m.model), el => el.child(div().text_size(11).text_color(t.dim).child(`${m.model}${m.effort ? ` · ${m.effort} effort` : ""}`)));
  }

  render(t) {
    this.load();
    const c = this.chat(), run = c && this.running.get(c.id), st = shared(STATE), file = st?.file;
    if (this.wantEnd && c) { this.wantEnd = false; try { this.scroll.scroll_to_item(c.messages.length + (run ? 1 : 0)); } catch {} }
    const tabs = h_flex().id("chat-tabs").h(40).flex_none().pl(6).pr(6).gap(2).items_center().bg(t.background).border_b(1).border_color(t.border)
      .child(h_flex().id("chat-tab-row").flex_1().min_w(0).h_full().gap(2).items_center().overflow_x_scroll().children(this.chats.map((ch, i) => {
        const on = i === this.at;
        return h_flex().id(`chat-tab-${ch.id}`).h(28).pl(9).pr(5).gap(6).items_center().flex_none().max_w(180).rounded(7).cursor_pointer().text_size(12.5)
          .tooltip(ch.title ?? ENGINES[ch.engine]?.name)
          .when(on, el => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
          .when(!on, el => el.text_color(t.dim).border_1().border_color(t.background).hover(s => s.bg(t.hover).text_color(t.muted)))
          .on_click((_e, cx) => { this.at = i; this.picking = false; this.menu = null; this.save(); this.toEnd(); cx.notify(); })
          .child(this.icon(ch.engine, 13))
          .child(div().min_w(0).truncate().child(ch.title ?? ENGINES[ch.engine]?.name ?? ch.engine))
          .when(this.running.has(ch.id), el => el.child(div().size(6).rounded(3).flex_none().bg(t.working)))
          .child(div().id(`chat-x-${ch.id}`).size(16).flex().flex_none().items_center().justify_center().rounded(3).text_color(t.dim)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); if (!this.running.has(ch.id)) { this.closeChat(i); cx.notify(); } })
            .child(svg("mods/workspace-chrome/x.svg").size(10)));
      })))
      .when(this.chats.length > 0, el => el.child(this.button("chat-new", "mods/workspace-chrome/plus.svg", "New chat", () => { this.picking = !this.picking; }, t, this.picking)))
      // Hides the chat column; the editor's tab bar has the button to bring it back.
      .child(this.button("chat-close", "mods/workspace-chrome/x.svg", "Close the chat panel", () => command("layout.hide", { id: "code-chat" }), t));
    const body = !c
      ? this.start(t)
      : v_flex().id("chat-list").flex_1().min_h(0).py(12).gap(14).overflow_y_scrollbar().track_scroll(this.scroll)
        .when(!c.messages.length, el => el.child(v_flex().flex_none().items_center().gap(8).pt(40).px(20).text_size(12.5).text_color(t.dim)
          .child(this.icon(c.engine, 28)).child(div().text_size(14).text_color(t.muted).child(ENGINES[c.engine]?.name ?? c.engine))
          .child(div().child(`Works in ${this.folder?.split("/").pop() || "this folder"}; edits show in the editor.`))))
        .children(c.messages.map((m, i) => this.message(m, i, c, t)))
        .when(Boolean(run), el => el.child(h_flex().id("chat-working").flex_none().px(14).gap(8).items_center().text_size(12.5).text_color(t.muted)
          .child(div().text_color(t.working).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90))
          .child(`${ENGINES[c.engine]?.name ?? "Agent"} is working…`)));
    const composer = v_flex().id("chat-composer").flex_none().m(10).p(10).gap(8).rounded(12).bg(t.raised).border_1().border_color(t.border)
      .when(Boolean(file), el => el.child(h_flex().gap(6).items_center()
        .child(h_flex().id("chat-file").h(22).px(7).gap(5).items_center().rounded(5).cursor_pointer().text_size(11.5)
          .tooltip(this.withFile ? "The agent is told this file is open · click to leave it out" : "Tell the agent this file is open")
          .when(this.withFile, el => el.bg(t.raised).text_color(t.foreground)).when(!this.withFile, el => el.text_color(t.dim).border_1().border_color(t.border))
          .on_click((_e, cx) => { this.withFile = !this.withFile; cx.notify(); })
          .child(svg("mods/workspace-chrome/file-text.svg").size(11)).child(div().max_w(220).truncate().child(file.split("/").pop())))))
      .child(div().flex_none().text_size(13).child(Textarea.new(this.input)))
      .child(h_flex().gap(4).items_center().min_w(0).overflow_hidden()
        .child(h_flex().id("chat-engine").h(24).px(6).gap(4).items_center().flex_none().rounded(5).cursor_pointer().text_size(12).text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(c ? `${ENGINES[c.engine]?.name ?? c.engine} · start a chat with another agent` : "Start a chat with an agent")
          .on_click((_e, cx) => { this.picking = !this.picking; this.menu = null; cx.notify(); })
          .when(Boolean(c), el => el.child(this.icon(c.engine, 14)))
          .when(!c, el => el.child("Pick an agent"))
          .child(svg("mods/workspace-chrome/chevron-down.svg").size(10)))
        .when(Boolean(c && ENGINES[c.engine]), el => {
          const eng = ENGINES[c.engine], list = this.modelList(c.engine);
          const model = c.model ? list?.find(m => m.id === c.model)?.label ?? modelName(c.model)
            : c.usedDefault ? modelName(c.usedDefault) : "Model";
          return el.child(this.chip("chat-model", model, "Model for this chat", "model", c, t))
            .when(eng.efforts(c.model, list) !== null, el => el.child(this.chip("chat-effort",
              c.effort ? `${c.effort[0].toUpperCase()}${c.effort.slice(1)}` : "Effort", "Reasoning effort for this chat", "effort", c, t)));
        })
        .child(div().flex_1().min_w(0))
        .child(run
          ? div().id("chat-stop").size(26).flex().flex_none().items_center().justify_center().rounded(13).cursor_pointer().bg(t.raised).tooltip("Stop")
            .hover(s => s.bg(t.hover)).on_click((_e, cx) => { this.stop(c); cx.notify(); })
            .child(div().size(9).rounded(2).bg(t.foreground))
          : div().id("chat-send").size(26).flex().flex_none().items_center().justify_center().rounded(13).cursor_pointer().bg(t.solid).text_color(t.solid_foreground).tooltip("Send (Enter)")
            .on_click((_e, cx) => this.send(cx))
            .child(svg("mods/workspace-chrome/chevron-right.svg").size(14))));
    return v_flex().id("chat").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(tabs)
      .when(this.picking && Boolean(c), el => el.child(this.picker(t)))
      .child(body)
      .when(Boolean(c && this.menu), el => el.child(this.optionMenu(c, t)))
      .when(Boolean(c), el => el.child(composer)); // no chat yet: the agents to pick from are the whole panel
  }
}
