# Herdr — FrederykAbryan's fork

> [!IMPORTANT]
> **This is a personal fork of [herdrdev/herdr-app](https://github.com/herdrdev/herdr-app)**, the Herdr desktop app by the Herdr team.
> It is not an official Herdr release, and it is not affiliated with or endorsed by the Herdr maintainers.
> All credit for Herdr itself goes to them. Report problems with Herdr upstream, and problems with this fork's panels here.
>
> Upstream accepts only fixes for its shipped panels ([CONTRIBUTING.md](CONTRIBUTING.md)), so these features live here as personal mods instead of a pull request.

This fork changes the JavaScript panels (mods) in `defaults/mods/` and adds a few helper scripts. The app's own code (`src/`, `crates/`) is untouched, so everything installs into a regular released Herdr without building the app.

## What this fork adds

**Changes panel — focus on what the agent did** (`defaults/mods/changes`)
- **Session focus.** When an agent starts, the panel snapshots its repo's working tree. **Session** mode then shows only what that agent changed and leaves out changes that were already there before it started, even inside the same file. **All** shows everything, as before. Snapshots go through a scratch git index in `/tmp`, so the repo's own index, HEAD and branches are never touched.
- **One session, every repo it touches.** An agent that works on the frontend and the backend in one chat (or one started in a plain folder like `~`) gets all its changes in one panel. Each repo has its own header (name, `~/path`, branch, file count), so you can tell them apart. Click a header, a file, or stage something to pick the repo that **Commit to &lt;repo&gt;** and ✨ Generate act on. The panel finds the other repos from the agent's own transcript: Claude Code's Edit/Write calls and Codex's `apply_patch` files. Files that change in such a repo while the agent runs a command there count too, but your own edits there don't.
- **Staging like VS Code's Source Control.** It has **Staged Changes**, **Changes**, **Staged outside this session** and **Committed by this session** groups. Hover a file, folder or group to get **+** (stage) or **−** (unstage), and **Commit** commits exactly what's staged.
- **Tree or list view** with folder, chevron and file icons, and git letters (U, M, A, D, C).
- **✨ Generate** writes a one-line commit message from the staged diff in the style of the repo's recent commits, using Claude Code in print mode (`claude-auto` or `claude`, haiku model, no tools).
- **Readable diffs**: syntax colors, indent guides, strong added/removed backgrounds, and the exact changed words highlighted.
- **Follows the focused pane.** A line shows which terminal or agent it's tracking, e.g. `Claude Code · be-erp · since 10:14`.

**Agents sidebar — your own view** (`defaults/mods/agents`)
- A View menu with **Group by** status, space, tab, agent or none; **Sort by** most urgent, recently changed, name or sidebar order; and **Hide idle agents**.

**Tab bar — grids and full screen** (`defaults/mods/tabs`, new `defaults/mods/pane-grid`)
- **Grid button.** Split the focused pane into 2 side by side, 2 stacked, 1 + 2 or 2 × 2, with a terminal or any installed agent in each new pane.
- **Full screen.** Hides the sidebar, side panel and status bar and maximizes the window; click again to restore exactly what was shown.

**Compare view — a file side by side** (new `defaults/mods/diff-view`)
- Opens from the Changes panel: the split icon on a file row, a double-click, or **Compare** above the inline diff.
- **Side by side or inline**, showing only the changes with unchanged lines folded, or the whole file. Drag the middle line to resize the sides; both scroll sideways together.
- **n / p** jump to the next or previous change (or click the counter), and **[ / ]** to the previous or next file.
- **Live.** The right side is read again every few seconds, so an agent's edits show as they happen.
- What it compares follows the panel: in Session mode the agent's starting snapshot against the working tree, for staged files HEAD against the index, and in All mode the index against the working tree.

**Git graph — the repo's history** (new `defaults/mods/git-graph`)
- The graph button in the Changes panel opens the repo's commits as a graph, with lanes, branches, remote branches and tags.
- Click a commit for its message and files, then click a file to compare it in the compare view. Commits load in pages of 800.

**Status bar — switch branches** (`defaults/mods/workspace-status`)
- Click the branch in the status bar for a branch picker: filter, switch to a local branch, track a remote one, or create a new branch.

**Spaces sidebar — groups** (`defaults/mods/spaces`, `defaults/mods/menu`)
- **New group.** Use the folder button next to **+** in the Spaces header, or right-click a space and choose **New group…** to start a group with that space in it.
- **Move spaces in and out.** Right-click a space for **Move to <group>** or **Remove from <group>**, or drag it onto a group's header or among the spaces of another group (or the ungrouped ones).
- **Fold a group** by clicking its header. A folded group with the active space in it stays highlighted. Right-click a header to **Rename** or **Delete** it; deleting a group keeps its spaces.
- Ungrouped spaces come first, then each group with a count. Worktree spaces stay with their checkout. In the narrow sidebar rail, a group is a thin line that folds it when clicked.
- Groups only change how the list is shown: they're saved in the shared key `spaces.groups`, and the order of spaces stays Herdr's.

**GNOME dock — no gear icon at launch** (Linux, Wayland; new `scripts/appid-shim`)
- A released Herdr names its window about 70 ms after opening it. Until then GNOME can't match the window to `herdr-app.desktop`, so the dock shows a generic gear icon for a moment.
- `herdr-appid-shim.c` is a tiny `LD_PRELOAD` library that names the window the moment it is created. It touches nothing else and drops itself from the environment once the window opens, so herdr-core, your shells and your agents don't inherit it.
- The install script builds it into `~/.local/lib/herdr-appid-shim/` and points the launcher's `Exec=` line in `herdr-app.desktop` at it. Opening Herdr from the dock or app grid uses it, but running `herdr-app` in a terminal doesn't. To undo it, set the line back to `Exec=$HOME/.local/bin/herdr-app` (with your home written out in full).

## Install the panels into Herdr

You need [Herdr](#install) installed and running. Then:

```sh
git clone https://github.com/FrederykAbryan/herdr-app.git
cd herdr-app
git switch feat/changes-session-focus   # the default branch of this fork
sh scripts/install-fork-mods.sh
```

The script installs everything as **personal copies**: `changes-focus`, `agents-view`, `tabs-plus`, `pane-grid`, `diff-view`, `git-graph`, `workspace-status-plus`, `spaces-plus` and `menu-plus`, plus a layout `main-focus` that uses them, and switches to that layout. Herdr's own panels and your existing layout stay as they were. **Ctrl+Shift+L** switches layouts, and deleting those folders in `~/.config/herdr-app` removes the fork's panels. App updates never overwrite personal copies, but they also don't bring upstream fixes into them. Re-run the script after pulling this fork. On Linux it also installs the [app-id shim](#what-this-fork-adds). A Herdr update rewrites `herdr-app.desktop`, which brings the gear icon back, so re-run the script after updating Herdr too.

**Requirements and limits:**
- Session focus and Generate need `git`, and on remote machines `env`, `cp` and `/tmp` (Linux, macOS, Unix servers; not Windows).
- Generate needs Claude Code installed and signed in.
- The syntax highlighter is a small one-line-at-a-time highlighter, not a full parser.
- The app-id shim needs a C compiler (`cc`) and the Wayland client headers (`wayland-devel` on Fedora, `libwayland-dev` on Debian/Ubuntu). Without them the script skips it.

## License and credits

- Herdr is © the Herdr authors and licensed under the [Apache License 2.0](LICENSE); this fork keeps that license. The fork's changes are the files under `defaults/mods/changes`, `defaults/mods/agents`, `defaults/mods/tabs`, `defaults/mods/pane-grid`, `defaults/mods/diff-view`, `defaults/mods/git-graph`, `defaults/mods/workspace-status`, `defaults/mods/spaces`, `defaults/mods/menu` and `scripts/install-fork-mods.sh`, plus this section of the README.
- The `scm-*.svg` icons are [Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft, licensed CC BY 4.0. See `CODICONS-LICENSE` in the mod folders.

---

*Upstream README follows, unchanged.*

# Herdr

Herdr is a desktop app for terminals and coding agents. Keep work in spaces, see which agents need you, and leave terminals running when you close the window.

## Install

### Linux and macOS

```sh
curl -fsSL https://releases.herdr.dev/app/install.sh | sh
```

Linux needs a desktop session and a working Vulkan driver. macOS builds are available for Apple Silicon; Intel Mac users can [build from source](#build-from-source). Linux builds are x86-64 and ARM64.

The installer adds Herdr to your apps and puts the command in `~/.local/bin`.
Add that folder to your PATH if the installer asks.
On macOS the app lives in `~/Applications/Herdr.app`.
For drag-and-drop installation on Apple Silicon, download [Herdr.dmg](https://releases.herdr.dev/app/Herdr.dmg) and drag Herdr to Applications.

On macOS (Apple Silicon), you can also install with [Homebrew](https://brew.sh/):

```sh
brew install --cask herdr-app
```

### Windows

Run in PowerShell on x64 Windows with curl and tar installed (Windows 10 1803 or newer):

```powershell
irm https://releases.herdr.dev/app/install.ps1 | iex
```

Herdr appears in the Start menu. The installer adds `%LOCALAPPDATA%\Programs\herdr-app` to your user PATH. Open a new terminal to pick it up.

The shell and PowerShell installers download and run code. Read the [shell installer](distribution/install.sh) or [PowerShell installer](distribution/install.ps1) first if you prefer.
They also install [herdr-core](https://github.com/herdrdev/herdr-core) if it is missing.
The app can help install or update a core it cannot use.

## Find your work

A **space** holds work on one machine, usually in one repo. Each space has **tabs**. Split a tab into **panes** to put terminals or mod panels beside each other.

An unnamed space follows its first terminal's folder. Name a space or tab when you want a label that stays.
New tabs start in the focused terminal's folder.

The agents sidebar brings agents from your spaces into one list, including workers started by another agent.
Agents that report status show as:

- **Working:** still busy.
- **Blocked:** waiting for you.
- **Done:** finished while you were looking elsewhere.
- **Idle:** not working, or a finished agent you have looked at.

Click an agent to see it. A worker without a pane opens in **peek**, over your tab. Keep it as a tab if you want it beside your other work.
Ctrl-click a live terminal address in terminal text to peek at it; use Cmd-click on macOS.
An address such as `t7` means a terminal on the same machine as the terminal showing it. `vps/t7` names one on another machine.

The window arranges terminals. The core runs them.
Closing the window leaves them running; closing a pane or tab ends its terminals.
After a reboot or core crash, kept panes come back in their last folders.
A program that tells the terminal how to resume it ([OSC 7577](https://www.superlogical.com/rex/docs/build/program-resume), pi does) starts again there; other panes get a fresh shell.

## Work on another machine

Add an SSH machine from Settings → Machines or the sidebar's Add machine action.
Pick a host from your SSH config or type how SSH reaches it.
Spaces on that machine run their terminals there, not on your computer.

Each machine keeps its spaces, tabs and splits in its core. Connected screens share that structure and the live terminals, but keep their own focus and zoom.
Remote work keeps running when your local window closes or your laptop sleeps, as long as the remote machine and core stay up.

## Make it yours

Open the command palette to find an action by name, or open Settings to change fonts, colors, sounds and other preferences.
Settings > Look also adjusts terminal line height, cell width and scroll speed. All default to 100%; layouts can override them with `terminal_line_height` (0.8–2), `terminal_cell_width` (0.8–2) and `terminal_scroll_speed` (0.1–5).
The built-in layouts include Herdr, Terminals and Herdr 98.
A **layout** arranges the window. **Mods** are small JavaScript programs that draw its panels, menus and dialogs.

Duplicate a shipped layout or mod before changing its structure or code. Your copies stay yours; Herdr updates the shipped ones on start.
Save a personal layout, mod or key file and the window reloads it.
A broken edit keeps the last good version and reports the error.

Ctrl+Shift+P shows every command and its key (Cmd+Shift+P on macOS). Change any key in `keys.json`; see [the keys section](defaults/AGENTS.md#keys-keysjson) of the mod guide for the format, including JSON objects for named, typed command arguments.

On macOS, Cmd+A selects the terminal's whole screen and scrollback, ready for Cmd+C.
In vim and other alternate-screen apps, it selects only that screen.
Linux and Windows keep Ctrl+A for the shell; bind `terminal.select_all` in `keys.json` if desired.

[Layouts and mods](docs/mods.md) · [Commands](docs/commands.md)

## Updates and privacy

Installed releases check for updates in the background and download a new app beside the running one. It takes over when you quit and reopen, or choose the update action. Your terminals keep running in the core.
Settings → Updates shows what is available. What's New opens after an update; you can open it again from the command palette.
Builds from source do not update themselves.

Usage telemetry is on by default in releases. Turn it off in Settings → Privacy.
Mods are trusted code, not sandboxed extensions. Read [security and privacy](docs/security.md) before installing someone else's mod.

## For agents

```sh
herdr-app --skill
```

This prints the agent guide for driving the window. The herdr-core skill points agents here.
Use herdr-core for running and coordinating programs; use the app to change what you see.

```sh
herdr-app ls
herdr-app status
herdr-app commands
```

The first two inspect the open window. The command list also works without one.
See the [command reference](docs/commands.md) for arguments.

## Build from source

For bugs, mod API requests and code contributions, see [Contributing](CONTRIBUTING.md).

Clone this repo with its submodules. Use Rust 1.95.0 and Zig 0.16.0, the versions used in [CI](.github/workflows/ci.yml).
Linux needs the development packages listed in that workflow.

```sh
git clone --recurse-submodules https://github.com/herdrdev/herdr-app.git
cd herdr-app
just build
just test
just install
```

Install [just](https://github.com/casey/just) to use these recipes.
The platform installer builds a release and adds the app to your desktop.
On Linux it links to this checkout, so keep the checkout in place.
Quit and reopen Herdr to use the new build.

Documentation checks also need [Bun](https://bun.sh): `just docs-check` checks generated pages and CLI examples; `just docs-generate` refreshes the reference pages.

To compare drawing changes on Windows, Linux or macOS, run the same fixed workloads against each build:

```sh
python scripts/bench.py --bin <app executable> --set spinners --seconds 20
```

The runner requires `hc` on PATH and uses the Python executable running the script. It prints a unique artifact folder with the run settings, counters and results, then stops its private app, terminals and core. Every set uses Python fixture programs; the default set’s TUI workload replaces historical `btop` measurements. `--only spinners` measures just the quiet native spinner scenario. `--set titles` runs eight agents whose titles spin after a prefix (`π ⠹ task`) on the main layout. Keep the window visible and the display awake, and compare the same window activity and display settings; inactive windows may draw at a lower rate. Windows records visibility, foreground activity and display Hz at each measurement boundary; other platforms mark these observations unavailable. Visibility does not establish occlusion. Draws are window render calls. Render-to-paint elapsed time stops before scene finalization, backend drawing, uploads and presentation; it is separate from OS process CPU time. Neither measures physical presentation or the FPS HUD’s derived MAX FPS.

`python scripts/bench_compare.py ghostty --root <artifact folder>` reuses a run’s fake agent for the macOS comparison. Benchmark checks: `python -m unittest discover -s scripts -p test_bench.py`.
