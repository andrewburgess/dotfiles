// The sidebar by unit of work, in two roles. The list (the default) has home spaces, workstreams
// (~/.herdr/streams/<key>/stream.json, made by the workstreams skill's herdr-stream) and every other
// checkout at one level, with a line under a row for each agent open in its spaces, or (Your turn)
// the same rows grouped by what they need from you, plus worktrees ready to clean up. Clicking
// a row shows its space and stores the row in `shared` for the detail role (props { role: "detail" }),
// which has the branches, ahead/behind, every agent and the actions.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, InputState, Input, Scrollbar } from "gpui-base";
import { spaces, panes, agents, focused, run, exec, home, checking, readTextFile, pickFolder, openOverlay, closeOverlay, props, theme, settings, shared, setShared, watchFolder, window, layout, notify } from "herdr";
import { openItem } from "./open-item.js";

const SCRIPT = () => `${home()}/.claude/skills/workstreams/bin/herdr-stream`;
const STREAMS = () => `${home()}/.herdr/streams`;
/** Shared: the selected row's id, `ws:<key>` or `sp:<space id>`. */
const SELECTED = "workstreams.selected";
/** Shared: folder to "home" or "checkout", for spaces someone moved; it beats the defaults in `section`. */
const PLACES = "workstreams.places";
/** Shared: agent address to when its turn became yours. It holds until the agent works again or its tab is settled. */
const TURN = "workstreams.turn";
/** Shared: worktrees whose branch is gone from the remote, from the list's scan. */
const CLEANUP = "workstreams.cleanup";
/** Shared: `<path>|<branch>` of finished worktrees someone chose to keep. */
const KEPT = "workstreams.kept";
/** Shared: the key whose archive the detail is asking to confirm, so the row's menu can ask there too. */
const ARCHIVING = "workstreams.archiving";
// A gone upstream shows up only after a fetch, and nothing waits on it: this often is plenty for one
// `git status` per worktree.
const SCAN = 10 * 60000;
const WORKTREES = () => `${home()}/.herdr/worktrees`;
// Changes made outside Herdr (an editor's save, a commit in another app): looked for this
// often, in repos on screen, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (two git runs each); more at once runs out of the app's open
// files when started from the Dock, or past core's 16 running execs.
const AT_ONCE = 6;
// Git's own churn under .git that moves no branch or count. Git LFS writes lfs/tmp whenever
// another panel's `git status` runs its filter, so reacting to it would loop.
const CHURN = /^\/?(objects|logs|lfs)(\/|$)/;
const RAIL_CELL = 32;

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

const trim = (path) => (path ?? "").replace(/\/+$/, "");
const base = (path) => trim(path).split("/").pop();
const inside = (path, dir) => path === dir || path.startsWith(`${dir}/`);
const placeKey = (machine, path) => JSON.stringify([machine ?? null, path]);
// A repo's name from its git folder: the folder holding .git, a bare repo's own name, or
// the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
const tilde = (path) => (path.startsWith(home()) ? `~${path.slice(home().length)}` : path);

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

const moved = () => shared(PLACES) ?? {};

/**
 * Whether a loose space goes under Home or Checkouts. A folder that isn't a git repo is always a
 * home; a repo goes where someone moved it, else Home for product and Checkouts for the rest.
 * @param f The space's folder
 * @param g Its git info: null when not a repo, undefined while unknown
 */
function section(f, g) {
  if (g === null) return "home";
  return moved()[f] ?? (f === `${home()}/Projects/product` ? "home" : "checkout");
}

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** A workstream notes file's `## Now` section as one paragraph; empty when there's none. */
function nowOf(text) {
  const lines = (text ?? "").split("\n");
  const start = lines.findIndex((l) => /^##\s+Now\s*$/i.test(l));
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,2}\s/.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join(" ").replace(/\s+/g, " ").trim();
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator after it,
// and Codex's blinking "[ ! ] " mark. Stops at a bracket, quote or emoji (same rule as my-agents).
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]️?(?=\s)|(?!(?:\p{Emoji}️|[#*]⃣))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

/**
 * What an agent is doing, for its line: the tab's name when someone (or the agent) named it,
 * else the agent's own title when it says more than the program's name or a path.
 */
function agentLabel(a, tab) {
  const prog = a.program?.name;
  // A tab named after its program was named by Herdr, not a person: it follows the live title, as the tab bar does.
  if (tab?.named && tab.name !== prog) return tab.name;
  const live = clean(a.title);
  const path = /^[~/]/.test((a.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  return live && !path && live !== prog && live.toLowerCase() !== a.program?.key ? live : prog || a.tab_name || "";
}

/**
 * Sorts spaces into rows. A space whose folder is in a workstream's home or one of its worktrees
 * joins that workstream; any other is a home or a checkout (see `section`).
 * Checkouts of one repo sit together, its main checkout first.
 * @param streams Loaded stream.json files, each with its `home`
 * @param info Place key to git info (see Git), null when not a repo
 * @returns `{ homes, streams, checkouts, rowOf, keyOf, repoOf }`: rows, then space id to its row,
 *   to the place whose git it shows, and (in a workstream) to its repo or "home"
 */
function model(streams, info, sp, ps) {
  const wsRows = streams.map((st) => ({ id: `ws:${st.key}`, kind: "ws", stream: st, spaces: [], agents: [], tabs: [] }));
  const rowOf = new Map(), keyOf = new Map(), repoOf = new Map();
  const loose = [];
  for (const s of sp) {
    const f = trim(s.folder);
    let row = null;
    if (!s.machine) {
      for (const r of wsRows) {
        const w = r.stream.worktrees.find((x) => inside(f, x.path));
        if (!w && !inside(f, r.stream.home)) continue;
        row = r;
        r.spaces.push(s);
        repoOf.set(s.id, w ? w.repo : "home");
        if (w) keyOf.set(s.id, placeKey(null, w.path));
        break;
      }
    }
    if (!row) {
      const key = placeKey(s.machine, place(s, ps));
      const g = info[key];
      row = { id: `sp:${s.id}`, kind: section(f, g), space: s, spaces: [s], key, g, agents: [], tabs: [] };
      keyOf.set(s.id, key);
      loose.push(row);
    }
    rowOf.set(s.id, row);
  }
  const groups = new Map();
  for (const r of loose.filter((x) => x.kind === "checkout")) {
    const k = r.g?.repo ?? r.id;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const checkouts = [...groups.values()].flatMap((g) => g.sort((x, y) => Number(Boolean(x.g?.linked)) - Number(Boolean(y.g?.linked))));
  const tabs = new Map(sp.flatMap((s) => s.tabs.map((t) => [t.id, t])));
  const turns = shared(TURN) ?? {};
  const all = agents();
  for (const a of all) {
    const r = rowOf.get(a.space);
    const tab = tabs.get(a.tab);
    if (r) r.agents.push({ ...a, label: agentLabel(a, tab), changedAt: tab?.changed_at ?? null, turn: turns[a.address] ?? null, settled: Boolean(tab?.settled) });
  }
  // Tabs with no agent in them, such as a dev server or a shell.
  const withAgent = new Set(all.map((a) => a.tab));
  for (const s of sp) {
    const r = rowOf.get(s.id);
    for (const tab of s.tabs) {
      if (withAgent.has(tab.id)) continue;
      // A shell's program is the shell only while nothing runs in it; unnamed tabs of idle shells stay out.
      const mine = ps.filter((x) => x.tab === tab.id);
      if (!tab.named && mine.length && mine.every((x) => x.terminal && x.program?.shell)) continue;
      const p = ps.find((x) => x.tab === tab.id && x.focused) ?? ps.find((x) => x.tab === tab.id && x.terminal) ?? ps.find((x) => x.tab === tab.id);
      const label = p ? agentLabel({ program: p.program, title: p.name ?? p.title, tab_name: tab.name }, tab) : tab.name;
      // A view (an issue, a review) is a tab with no terminal in it.
      r.tabs.push({ tab, space: s.id, pane: p?.pane ?? null, label, who: (p?.program?.name ?? "").split(" ")[0], view: !mine.some((x) => x.terminal) });
    }
  }
  return { homes: loose.filter((x) => x.kind === "home"), streams: wsRows, checkouts, rowOf, keyOf, repoOf };
}

/** An agent waits on you: it's blocked, or it finished a turn you haven't answered or parked. */
const waiting = (a) => a.status === "blocked" || Boolean(a.turn);

/** Park is offered whenever the agent isn't busy and its tab isn't already put away. */
const parkable = (a) => waiting(a) || (!a.settled && a.status !== "working");

const LANES = ["turn", "working", "parked", "idle"];

/** An agent's group on the Your turn view. */
const agentLane = (a) => (waiting(a) ? "turn" : a.status === "working" ? "working" : a.settled ? "parked" : "idle");

/** A row's group on the Your turn view: its most urgent agent's. */
function lane(row) {
  return LANES.find((l) => row.agents.some((a) => agentLane(a) === l)) ?? "idle";
}

/**
 * A row split by lane, each part holding only that lane's agents. Idle agents stay with the row's
 * most urgent part so they don't fold away from it.
 */
function laneParts(row) {
  const top = lane(row);
  const parts = new Map();
  for (const a of row.agents) {
    const l = agentLane(a) === "idle" ? top : agentLane(a);
    parts.set(l, [...(parts.get(l) ?? []), a]);
  }
  if (!parts.size) return [[top, row]];
  return [...parts].map(([l, agents]) => [l, parts.size > 1 ? { ...row, agents, part: l } : row]);
}

/** When a row's longest-waiting agent started waiting. */
const waitedSince = (row) => Math.min(...row.agents.filter(waiting).map((a) => a.turn ?? a.changedAt ?? Date.now()));

const kept = () => shared(KEPT) ?? {};
/** Finished worktrees nobody chose to keep. */
const toClean = () => (shared(CLEANUP) ?? []).filter((it) => !kept()[`${it.path}|${it.branch}`]);

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

/**
 * Branch and ahead/behind for the places on screen, read from refs only (never the work tree),
 * looked at again when a repo's refs change, an agent's turn or a command in it ends, or FALLBACK passes.
 */
class Git {
  constructor() {
    this.info = {}; // place key -> { name, branch, ahead, behind, repo, linked }, null: not a repo, undefined: looking
    this.checked = {};
    this.unsure = new Set(); // places git couldn't answer for yet
    this.pending = new Set();
    this.watching = new Map(); // repo's git folder -> its pending watch
    this.refreshing = false;
  }

  /**
   * @param keys Places on screen
   * @param finished Places where an agent's turn or a command just ended
   */
  tick(keys, finished, cx) {
    const want = new Set(keys);
    for (const k of Object.keys(this.info)) if (!want.has(k)) {
      delete this.info[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.info).filter(Boolean).map((g) => g.repo));
    for (const [repo, w] of this.watching) if (!repos.has(repo)) {
      this.watching.delete(repo);
      w.cancel();
    }
    const due = new Set([...want].filter((k) => !(k in this.info)));
    for (const k of finished) if (want.has(k)) {
      const repo = this.info[k]?.repo;
      due.add(k);
      if (repo) for (const o of want) if (this.info[o]?.repo === repo) due.add(o);
    }
    if (window()?.active) {
      const now = Date.now();
      for (const k of want) if ((this.info[k] || this.unsure.has(k)) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
    }
    if (due.size) this.refresh(due, cx);
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refresh(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const batch = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, batch.length) }, async () => {
          while (next < batch.length) await this.check(batch[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    if (!(key in this.info)) this.info[key] = undefined;
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Two reads: a folder name may itself contain a newline.
      const [top, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (top.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (/not a git repository/i.test(top.code !== 0 ? top.stderr : common.stderr)) this.info[key] = null;
        else this.unsure.add(key);
        return;
      }
      const repo = common.stdout.replace(/\n$/, ""), dir = top.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      // An upstream that's set but missing was deleted on the remote, usually after a merge.
      let gone = false;
      if (counts.code !== 0 && branch.code === 0) {
        const up = await exec("git", ["for-each-ref", "--format=%(upstream)", branch.stdout.trim()], { cwd, on });
        gone = up.code === 0 && up.stdout.trim() !== "";
      }
      this.info[key] = {
        name: repoName(repo),
        branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)",
        ahead,
        behind,
        upstream: counts.code === 0,
        gone,
        repo: placeKey(on, repo),
        linked: repo !== `${dir}/.git`,
      };
      if (!on) this.watch(repo, cx);
    } catch (e) {
      // A folder that's gone isn't coming back by asking; a machine away might.
      if (/no such|not found|does not exist/i.test(String(e?.message ?? e))) this.info[key] = null;
      else this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    const mine = placeKey(null, repo);
    if (this.watching.has(mine)) return;
    let current = watchFolder(repo);
    this.watching.set(mine, current);
    cx.spawn(async (cx) => {
      try {
        for (;;) {
          const paths = await current;
          if (this.watching.get(mine) !== current) return;
          const keys = Object.keys(this.info).filter((k) => this.info[k]?.repo === mine);
          if (!keys.length) break;
          if (paths.some((p) => !CHURN.test(p.slice(repo.length)))) this.refresh(keys, cx);
          current = watchFolder(repo);
          this.watching.set(mine, current);
        }
      } catch {}
      if (this.watching.get(mine) === current) this.watching.delete(mine);
    });
  }
}

// A status at a line's end: a spinner while working, a dot and how long it's waited while it waits
// on you, and a ring for idle where `idle` asks.
function mark(t, a, idle = false) {
  const none = div().flex_none();
  if (!a) return none;
  if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
  if (waiting(a)) {
    const color = a.status === "blocked" ? t.blocked : t.done;
    const since = a.turn ?? a.changedAt;
    const age = since ? duration(Date.now() - since) : null;
    return h_flex().flex_none().gap(5).items_center().text_size(11).text_color(color)
      .when(Boolean(age), (el) => el.child(age))
      .child(div().size(7).rounded(4).bg(color));
  }
  return idle ? div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim) : none;
}

/** Opens the dialog that moves a tab's terminals into a workstream's home space. */
const moveTab = (tab) => openOverlay({ mod: "workstreams", kind: "dialog", width: 380, height: 340, props: { moveTab: tab } });

const pause = () => exec("sleep", ["0.25"]).catch(() => {});

// Asks `test` until it holds, for about ten seconds: Herdr applies parks and adoptions after the core replies.
async function until(test) {
  for (let i = 0; i < 40; i++) {
    if (await test()) return true;
    await pause();
  }
  return false;
}

const spaceOfTab = (tab) => spaces().find((s) => s.tabs.some((x) => x.id === tab))?.id ?? null;

async function labels(terminal) {
  const r = await exec("hc", ["get", terminal]);
  return r.code === 0 ? JSON.parse(r.stdout).labels ?? {} : {};
}

/** Opens the dialog that changes a workstream's title and issue. */
const renameStream = (key) => openOverlay({ mod: "workstreams", kind: "dialog", width: 440, height: 260, props: { editStream: key } });

// Upkeep at the bottom of the detail: plain text, red on hover when it closes or archives something.
const quiet = (t, id, label, action, opts = {}) => div().id(id).flex_none().text_size(12).text_color(t.dim).cursor_pointer()
  .hover((s) => s.text_color(opts.danger ? t.blocked : t.foreground))
  .on_click((_e, cx) => { cx.stop_propagation(); action(cx); }).child(label);

/** Blends `b` into `a` by `w` (0–1); both are `#rrggbb` theme colors, and any alpha is dropped. */
function mix(a, b, w) {
  const ch = (c) => [1, 3, 5].map((i) => parseInt(c?.slice(i, i + 2), 16));
  const [x, y] = [ch(a), ch(b)];
  if ([...x, ...y].some(Number.isNaN)) return a;
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * w).toString(16).padStart(2, "0")).join("")}`;
}

const button = (t, id, label, action, opts = {}) => h_flex().id(id).h(26).px(10).flex_none().items_center().rounded(6)
  .border_1().border_color(opts.danger ? t.blocked : t.input).bg(t.raised).text_size(12)
  .text_color(opts.danger ? t.blocked : t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
  .on_click((_e, cx) => { cx.stop_propagation(); action(cx); }).child(label);

export default class Workstreams extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.newStream || p.editStream) return this.initPrompt(cx);
    if (p.wsMenu || p.spMenu || p.agMenu) return this.initMenu(cx);
    if (p.moveTab) return this.initMove(cx);
    this.detail = p.role === "detail";
    this.streams = [];
    this.git = new Git();
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.scroll = ScrollHandle.new();
    try { this.last = JSON.parse(localStorage.getItem("last") ?? "{}") ?? {}; } catch { this.last = {}; }
    try { this.mode = localStorage.getItem("mode") === "turn" ? "turn" : "tree"; } catch { this.mode = "tree"; }
    if (!checking()) exec("mkdir", ["-p", STREAMS()]).catch(() => {});
    this.loadStreams(cx);
    this.watchStreams(cx);
    cx.timer.every(1000, (cx) => this.tick(cx));
    // The streams folder's watch can be reclaimed or missing: look again now and then.
    cx.timer.every(30000, (cx) => {
      if (window()?.visible === false) return;
      if (!this.streamWatch) this.watchStreams(cx);
      this.loadStreams(cx);
      this.loadNow(cx);
    });
  }

  /** Keeps `this.now` on the shown workstream's notes, watching its .context folder for edits. */
  followNotes(row, cx) {
    const st = row?.kind === "ws" ? row.stream : null;
    if ((st?.key ?? null) === (this.now?.key ?? null)) return;
    this.notesWatch?.cancel?.();
    this.notesWatch = null;
    this.now = st ? { key: st.key, home: st.home, text: "", at: 0 } : null;
    if (!st) return;
    this.loadNow(cx);
    const dir = `${st.home}/.context`;
    let current = watchFolder(dir);
    this.notesWatch = current;
    cx.spawn(async (cx) => {
      try {
        for (;;) {
          await current;
          if (this.notesWatch !== current) return;
          this.loadNow(cx);
          current = watchFolder(dir);
          this.notesWatch = current;
        }
      } catch {}
      if (this.notesWatch === current) this.notesWatch = null;
    });
  }

  loadNow(cx) {
    const now = this.now;
    if (!now) return;
    cx.spawn(async (cx) => {
      const f = `${now.home}/.context/notes.md`;
      let text = "", at = 0;
      try { text = nowOf(await readTextFile(f)); } catch {}
      try {
        const r = await exec("stat", ["-f", "%m", f]);
        if (r.code === 0) at = Number(r.stdout.trim()) * 1000;
      } catch {}
      if (this.now !== now) return;
      now.text = text;
      now.at = at;
      cx.notify();
    });
  }

  loadStreams(cx) {
    cx.spawn(async (cx) => {
      const dir = STREAMS();
      let files = [];
      try {
        const r = await exec("find", [dir, "-mindepth", "2", "-maxdepth", "2", "-name", "stream.json"]);
        if (r.code === 0) files = r.stdout.split("\n").filter(Boolean);
      } catch {}
      const out = [];
      for (const f of files) {
        try {
          const st = JSON.parse((await readTextFile(f)) ?? "null");
          if (st?.key) out.push({ ...st, worktrees: (st.worktrees ?? []).map((w) => ({ ...w, path: trim(w.path) })), home: f.slice(0, -"/stream.json".length) });
        } catch {}
      }
      out.sort((x, y) => String(x.created).localeCompare(String(y.created)) || x.key.localeCompare(y.key));
      this.streams = out;
      cx.notify();
    });
  }

  watchStreams(cx) {
    const dir = STREAMS();
    this.streamWatch = watchFolder(dir);
    cx.spawn(async (cx) => {
      let current = this.streamWatch;
      try {
        for (;;) {
          const paths = await current;
          if (this.streamWatch !== current) return;
          // A workstream's own stream.json, or a home made or archived; notes and AGENTS.md edits don't move the list.
          if (paths.some((p) => p === dir || p.endsWith("/stream.json") || !p.slice(dir.length + 1).includes("/"))) this.loadStreams(cx);
          current = watchFolder(dir);
          this.streamWatch = current;
        }
      } catch {}
      if (this.streamWatch === current) this.streamWatch = null;
    });
  }

  // Git upkeep, and the list's order of spaces kept in step with the list.
  tick(cx) {
    const sp = spaces(), ps = panes();
    const m = model(this.streams, this.git.info, sp, ps);
    const spaceOfTab = {};
    for (const s of sp) for (const t of s.tabs) spaceOfTab[t.id] = s.id;
    const busy = {}, finished = new Set();
    for (const p of ps) {
      if (!p.terminal || !spaceOfTab[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      const key = m.keyOf.get(spaceOfTab[p.tab]);
      if (this.busy[p.pane] && !busy[p.pane] && key) finished.add(key);
    }
    this.busy = busy;
    this.git.tick(this.wanted(m), finished, cx);
    if (this.detail) return this.followNotes(narrow() ? null : this.selectedRow(m), cx);
    this.trackTurns(sp);
    if (window()?.active && Date.now() - (this.scannedAt ?? 0) > SCAN) this.scanCleanup(cx);
    if (this.order(m, sp)) cx.notify();
  }

  /**
   * Keeps TURN: an agent's turn becomes yours when it stops working or needs you, and stays yours
   * after you look, until it works again or its tab is settled.
   */
  trackTurns(sp) {
    const tabs = new Map(sp.flatMap((s) => s.tabs.map((x) => [x.id, x])));
    const was = this.statusOf ?? {};
    const prev = shared(TURN) ?? {};
    const next = {}, now = {};
    for (const a of agents()) {
      now[a.address] = a.status;
      const tab = tabs.get(a.tab);
      if (a.status === "working" || tab?.settled) continue;
      const fresh = a.status === "blocked" || a.status === "done" || was[a.address] === "working";
      const since = prev[a.address] ?? (fresh ? (a.status === "done" && tab?.changed_at) || Date.now() : null);
      if (since) next[a.address] = since;
    }
    this.statusOf = now;
    if (JSON.stringify(next) !== JSON.stringify(prev)) setShared(TURN, next);
  }

  /** Looks through every worktree for ones whose branch is gone from the remote, into CLEANUP. */
  scanCleanup(cx) {
    if (this.detail || this.scanning || checking()) return;
    this.scanning = true;
    this.scannedAt = Date.now();
    cx.spawn(async () => {
      try {
        const paths = new Set(this.streams.flatMap((s) => s.worktrees.map((w) => w.path)));
        const r = await exec("find", [WORKTREES(), "-mindepth", "2", "-maxdepth", "2", "-type", "d"]).catch(() => null);
        if (r?.code === 0) for (const p of r.stdout.split("\n").filter(Boolean)) paths.add(trim(p));
        const found = [];
        for (const path of paths) {
          const it = await this.finished(path);
          if (it) found.push({ ...it, stream: this.streams.find((s) => s.worktrees.some((w) => w.path === path))?.key ?? null });
        }
        found.sort((x, y) => x.repo.localeCompare(y.repo) || x.branch.localeCompare(y.branch));
        if (JSON.stringify(found) !== JSON.stringify(shared(CLEANUP) ?? [])) setShared(CLEANUP, found);
      } finally {
        this.scanning = false;
      }
    });
  }

  /** A linked worktree whose branch's upstream is set but gone, or null. */
  async finished(path) {
    try {
      // No optional locks: a status here shouldn't rewrite the index and wake the git watches.
      const st = await exec("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=normal"], { cwd: path });
      if (st.code !== 0) return null;
      const lines = st.stdout.split("\n");
      const head = lines.find((l) => l.startsWith("# branch.head "))?.slice(14);
      const up = lines.find((l) => l.startsWith("# branch.upstream "))?.slice(18);
      // `branch.ab` is missing exactly when the upstream is set but its ref isn't there.
      if (!head || head === "(detached)" || !up || lines.some((l) => l.startsWith("# branch.ab "))) return null;
      const [common, list] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: path }),
        exec("git", ["worktree", "list", "--porcelain"], { cwd: path }),
      );
      const main = list.stdout.split("\n")[0]?.replace(/^worktree /, "");
      if (common.code !== 0 || !main || trim(main) === path) return null;
      return { path, branch: head, repo: repoName(common.stdout.trim()), main, dirty: lines.some((l) => l && !l.startsWith("#")) };
    } catch {
      return null;
    }
  }

  /**
   * Closes the worktree's spaces, takes it out of its workstream and runs `git worktree remove`,
   * which refuses a worktree with changes. The branch stays.
   */
  async removeWorktree(it) {
    const fail = (body) => notify({ title: `Couldn't remove ${it.repo} ${it.branch}`, body, level: "error" });
    const st = await exec("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: it.path }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
    if (st.code !== 0) return fail(st.stderr || "git status failed.");
    if (st.stdout.trim()) return fail("It has uncommitted or untracked files.");
    const ps = panes();
    for (const s of spaces()) {
      if (!s.machine && (inside(trim(s.folder), it.path) || inside(trim(place(s, ps)), it.path))) run("space.close", { id: s.id, confirmed: true });
    }
    if (it.stream && await this.stream(["detach", it.stream, "--path", it.path]) === null) return;
    const r = await exec("git", ["worktree", "remove", it.path], { cwd: it.main });
    if (r.code !== 0) return fail(r.stderr.trim() || "git worktree remove failed.");
    setShared(CLEANUP, (shared(CLEANUP) ?? []).filter((x) => x.path !== it.path));
    notify({ title: `Removed ${it.repo} ${it.branch}`, body: "The worktree is gone; the branch stays.", level: "success", timeout: 4000 });
  }


  /** Places whose git this copy shows: the list's checkouts and homes, or the detail's row. */
  wanted(m) {
    if (!this.detail) return [...m.homes, ...m.checkouts].map((r) => r.key);
    if (narrow()) return [];
    const row = this.selectedRow(m);
    if (!row) return [];
    return row.kind === "ws" ? row.stream.worktrees.map((w) => placeKey(null, w.path)) : [row.key];
  }

  /** The row in `shared`, else the shown space's. */
  selectedRow(m) {
    const sel = shared(SELECTED);
    let row = typeof sel === "string" && sel.startsWith("ws:") ? m.streams.find((r) => r.id === sel) : null;
    if (!row && typeof sel === "string" && sel.startsWith("sp:")) row = m.rowOf.get(sel.slice(3)) ?? null;
    const active = spaces().find((s) => s.active);
    return row ?? (active ? m.rowOf.get(active.id) ?? null : null);
  }

  /**
   * Moves spaces into the list's order, so space keys and next/previous follow it.
   * @returns Whether a move is still waiting to show
   */
  order(m, sp) {
    // Until git has answered for every loose space, one may still move between Home and Checkouts.
    if ([...m.homes, ...m.checkouts].some((r) => r.g === undefined)) return false;
    const target = [
      ...m.homes.map((r) => r.space.id),
      ...m.streams.flatMap((r) => [...r.spaces].sort((x, y) => Number(m.repoOf.get(y.id) === "home") - Number(m.repoOf.get(x.id) === "home")).map((s) => s.id)),
      ...m.checkouts.map((r) => r.space.id),
    ];
    const order = sp.filter((s) => !s.machine).map((s) => s.id);
    const ids = [...target.filter((id) => order.includes(id)), ...order.filter((id) => !target.includes(id))];
    if (order.every((id, i) => id === ids[i])) {
      this.ordering = null;
      return false;
    }
    const key = JSON.stringify([order, ids]);
    if (this.ordering?.key === key && Date.now() - this.ordering.at < 1000) return true;
    // Simulate the batch so later indexes include earlier moves.
    this.ordering = { key, at: Date.now() };
    for (let i = 0; i < ids.length; i++) {
      const from = order.indexOf(ids[i]);
      if (from === i) continue;
      run("space.move", { id: ids[i], index: i + 1 });
      order.splice(i, 0, order.splice(from, 1)[0]);
    }
    return true;
  }

  /** The space a workstream opens to: the last one shown, else its home's, else its first. */
  spaceFor(row) {
    if (!row.spaces.length) return null;
    return row.spaces.find((s) => s.id === this.last[row.stream.key])
      ?? row.spaces.find((s) => trim(s.folder) === row.stream.home)
      ?? row.spaces[0];
  }

  select(row) {
    setShared(SELECTED, row.id);
    const s = row.kind === "ws" ? (row.spaces.find((x) => x.active) ?? this.spaceFor(row)) : row.space;
    if (s && !s.active) run("space.select", { id: s.id });
  }

  renderList(t) {
    const sp = spaces(), ps = panes();
    const m = model(this.streams, this.git.info, sp, ps);
    this.keepColors(sp);
    // The selection follows the shown space, so keys and other lists move the detail too.
    const active = sp.find((s) => s.active);
    const activeRow = active && m.rowOf.get(active.id);
    if (activeRow?.kind === "ws" && this.last[activeRow.stream.key] !== active.id) {
      this.last[activeRow.stream.key] = active.id;
      localStorage.setItem("last", JSON.stringify(this.last));
    }
    if (active && active.id !== this.lastActive) {
      this.lastActive = active.id;
      if (activeRow && shared(SELECTED) !== activeRow.id) setShared(SELECTED, activeRow.id);
    }
    const selected = shared(SELECTED) ?? activeRow?.id;
    const all = [...m.homes, ...m.streams, ...m.checkouts];
    if (narrow()) {
      return v_flex().size_full().min_h(0).bg(t.chrome).pt(6)
        .child(v_flex().id("ws-rail").flex_1().min_h(0).gap(2).overflow_y_scrollbar().children(all.map((r, i) => this.cell(r, i, t, selected))));
    }
    if (!this.open) {
      try { this.open = JSON.parse(localStorage.getItem("open")) ?? {}; } catch { this.open = {}; }
    }
    /** A section: its header with a count and Show/Hide switch, then its rows while open. */
    const sec = (id, label, n, rows, { extra = null, start = true } = {}) => {
      const open = this.open[id] ?? start;
      const fold = this.fold(t, `${id}-fold`, n, open, () => {
        this.open[id] = !open;
        this.saveOpen();
      });
      return [
        h_flex().id(id).h(40).flex_none().pl(8).pr(2).pt(12).items_center().justify_between().text_size(16).text_color(t.dim)
          .child(label).child(extra ? h_flex().items_center().gap(2).child(fold).child(extra) : fold),
        ...(open ? rows : []),
      ];
    };
    const waitingRows = all.filter((r) => lane(r) === "turn").length;
    const rows = this.mode === "turn" ? this.laneRows(all, t, selected, sec) : this.treeRows(m, t, selected, sec);
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(this.modeSwitch(t, waitingRows))
      .child(v_flex().id("ws-list").flex_1().min_h(0).px(8).pb(14).overflow_y_scrollbar().mode("always").track_scroll(this.scroll).children(rows));
  }

  modeSwitch(t, waitingRows) {
    const opt = (key, label, count) => h_flex().id(`mode-${key}`).flex_1().h(22).gap(5).justify_center().items_center().rounded(5)
      .text_size(11.5).cursor_pointer()
      .when(this.mode === key, (el) => el.bg(t.raised).text_color(t.foreground))
      .when(this.mode !== key, (el) => el.text_color(t.dim).hover((s) => s.text_color(t.foreground)))
      .on_click((_e, cx) => {
        this.mode = key;
        try { localStorage.setItem("mode", key); } catch {}
        cx.notify();
      })
      .child(label)
      .when(count > 0, (el) => el.child(div().text_color(t.done).child(String(count))));
    return h_flex().flex_none().mx(16).mt(2).mb(2).p(2).rounded(7).bg(t.hover)
      .child(opt("tree", "Tree", 0))
      .child(opt("turn", "Your turn", waitingRows));
  }

  treeRows(m, t, selected, sec) {
    const plus = div().id("ws-new").size(24).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim)
      .tooltip("New workstream").hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(() => openOverlay({ mod: "workstreams", kind: "dialog", width: 440, height: 330, props: { newStream: true } }))
      .child(svg("mods/workspace-chrome/plus.svg").size(14));
    const clean = toClean();
    const on = selected === "cleanup";
    // Rows whose agents are all parked move to their own section.
    const isParked = (r) => lane(r) === "parked";
    const live = m.streams.filter((r) => !isParked(r));
    const homes = m.homes.filter((r) => !isParked(r));
    const checkouts = m.checkouts.filter((r) => !isParked(r));
    const parked = [
      ...m.streams.filter(isParked).map((r) => this.wsRow(r, t, selected, true)),
      ...[...m.homes, ...m.checkouts].filter(isParked).flatMap((r) => this.plainRow(r, t, selected, true)),
    ];
    return [
      ...(homes.length ? sec("sec-home", "Home", homes.length, homes.flatMap((r) => this.plainRow(r, t, selected, true))) : []),
      ...sec("sec-ws", "Workstreams", live.length, m.streams.length ? live.map((r) => this.wsRow(r, t, selected, true)) : [div().px(8).pb(6).text_size(12).text_color(t.dim).child("None yet. Start one with + or the workstreams skill.")], { extra: plus }),
      ...sec("sec-co", "Checkouts", checkouts.length, checkouts.flatMap((r) => this.plainRow(r, t, selected, true))),
      h_flex().id("ws-open-repo").w_full().h(30).flex_none().mt(4).mb(8).gap(6).items_center().justify_center().rounded(7)
        .border_1().border_color(t.border).bg(t.raised).text_size(12).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => cx.spawn(async () => {
          const folder = await pickFolder({ prompt: "Open" });
          if (folder) run("space.new", { folder });
        }))
        .child(svg("mods/workspace-chrome/plus.svg").size(12))
        .child("Open repo…"),
      ...(parked.length ? sec("sec-ws-parked", "Parked", parked.length, parked) : []),
      ...(clean.length ? sec("sec-clean", "Clean up", clean.length, [
        h_flex().id("row-cleanup").h(28).flex_none().px(8).gap(8).items_center().justify_between().rounded(7).cursor_pointer()
          .when(on, (el) => el.bg(t.selected))
          .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
          .on_click((_e, cx) => { setShared(SELECTED, "cleanup"); this.scanCleanup(cx); })
          .child(div().text_color(t.foreground).child("Finished worktrees"))
          .child(div().text_size(11.5).text_color(t.dim).child(String(clean.length))),
      ]) : []),
    ];
  }

  // Your turn view: rows by what they need from you, the longest waiting first. Idle rows start folded.
  laneRows(all, t, selected, sec) {
    const by = { turn: [], working: [], parked: [], idle: [] };
    for (const r of all) for (const [l, part] of laneParts(r)) by[l].push(part);
    by.turn.sort((x, y) => waitedSince(x) - waitedSince(y));
    const one = (r) => (r.kind === "ws" ? [this.wsRow(r, t, selected)] : this.plainRow(r, t, selected));
    const none = (text) => div().px(8).pb(6).text_size(12).text_color(t.dim).child(text);
    const group = (l, title, empty, start = true) =>
      (by[l].length || empty ? sec(`lane-${l}`, title, by[l].length, by[l].length ? by[l].flatMap(one) : [none(empty)], { start }) : []);
    return [
      ...group("turn", "Your turn", "Nothing waiting on you."),
      ...group("working", "Working", "Nothing running."),
      ...group("parked", "Parked"),
      ...group("idle", "Idle", null, false),
    ];
  }

  saveOpen() {
    try { localStorage.setItem("open", JSON.stringify(this.open)); } catch {}
  }

  /**
   * Folds or unfolds a Tree row, or one of a workstream's groups (`part`, "shells" or "agents").
   * Only folded ones are stored, so closed spaces leave nothing behind.
   */
  foldRow(row, folded, part = "") {
    const key = `row:${row.id}${part ? `:${part}` : ""}`;
    if (folded) this.open[key] = false;
    else delete this.open[key];
    this.saveOpen();
  }

  rowFolded(row, part = "") {
    return this.open?.[`row:${row.id}${part ? `:${part}` : ""}`] === false;
  }

  /** A Tree row's lines: its agents and tabs, or while folded one line counting them. */
  rowLines(row, t, on, withTabs) {
    if (!withTabs) return this.agentLines(row, t, on);
    if (this.rowFolded(row)) return [this.rowSummary(row, t, on)];
    if (row.kind === "ws") return this.wsLines(row, t, on);
    return [...this.agentLines(row, t, on), ...this.tabLines(row, t, on)];
  }

  /**
   * A workstream's lines: its lead with the home's views (issue, review) under it, then the home's
   * shells, then each repository's agents, views and shells.
   */
  wsLines(row, t, on) {
    const repoOf = (x) => this.wsRepo(row, x);
    const lead = row.agents.filter((a) => repoOf(a) === "home");
    const homeTabs = row.tabs.filter((x) => repoOf(x) === "home");
    const shells = homeTabs.filter((x) => !x.view);
    const out = [
      ...this.agentLines({ ...row, agents: lead }, t, on),
      ...this.tabLines({ ...row, tabs: homeTabs.filter((x) => x.view) }, t, on, lead.length ? 30 : 18),
    ];
    // A group after another gets a small heading so the groups read apart; folding it leaves the
    // heading with its counts. Repository groups always keep theirs, since it says where they run.
    const group = (part, title, lines, agents, tabs, always = false) => {
      if (!lines.length) return;
      if (!out.length && !always) return out.push(...lines);
      const folded = this.rowFolded(row, part);
      out.push(h_flex().id(`grp-${row.id}-${part}`).h(24).flex_none().pl(18).pr(8).pt(6).pb(2).gap(10).items_center()
        .text_size(10.5).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.foldRow(row, !folded, part); cx.notify(); })
        .child(div().flex_none().child(title))
        .when(folded, (el) => el.children(this.counts(t, agents, tabs)))
        .child(div().flex_1())
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(10).flex_none()));
      if (!folded) out.push(...lines);
    };
    group("shells", "Shells", this.tabLines({ ...row, tabs: shells }, t, on), [], shells);
    const elsewhere = [...row.agents, ...row.tabs].filter((x) => repoOf(x) !== "home");
    const repos = [...new Set(elsewhere.map(repoOf))].sort((x, y) => this.repoRank(row, x) - this.repoRank(row, y));
    for (const repo of repos) {
      const agents = row.agents.filter((a) => repoOf(a) === repo);
      // Views before shells, as under the lead.
      const tabs = row.tabs.filter((x) => repoOf(x) === repo).sort((x, y) => Number(y.view) - Number(x.view));
      group(`agents:${repo ?? ""}`, repo ?? "Other", [...this.agentLines({ ...row, agents }, t, on, false), ...this.tabLines({ ...row, tabs }, t, on)],
        agents, tabs, Boolean(repo));
    }
    return out;
  }

  /** The chevron that folds a Tree row; rows without lines get none. */
  rowFold(row, t, withTabs) {
    if (!withTabs || !(row.agents.length + row.tabs.length)) return null;
    const folded = this.rowFolded(row);
    return div().id(`fold-${row.id}`).flex_none().text_color(t.dim).hover((s) => s.text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.foldRow(row, !folded); cx.notify(); })
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(12));
  }

  /** A folded row's one line: how many of its agents are in each state, then its other tabs. */
  rowSummary(row, t, on) {
    return h_flex().id(`sum-${row.id}`).h(22).flex_none().pl(18).pr(8).gap(10).items_center().rounded(6).text_size(11.5).cursor_pointer()
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => { this.foldRow(row, false); cx.notify(); })
      .children(this.counts(t, row.agents, row.tabs));
  }

  /** How many agents are in each state, then how many tabs, each in its state's color. */
  counts(t, agents, tabs) {
    const n = (l) => agents.filter((a) => agentLane(a) === l).length;
    const blocked = agents.some((a) => a.status === "blocked");
    const dot = (c) => div().size(7).rounded(4).bg(c);
    return [
      [n("turn"), dot(blocked ? t.blocked : t.done), "waiting", blocked ? t.blocked : t.done],
      [n("working"), svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900), "working", t.working],
      [n("parked"), null, "parked", t.dim],
      [n("idle"), div().size(7).rounded(4).border(1.5).border_color(t.idle ?? t.dim), "idle", t.muted],
      [tabs.length, null, tabs.length === 1 ? "tab" : "tabs", t.dim],
    ].filter(([count]) => count > 0).map(([count, icon, text, color]) => h_flex().flex_none().gap(4).items_center().text_color(color)
      .when(Boolean(icon), (el) => el.child(icon))
      .child(`${count} ${text}`));
  }

  /** A section header's count and Show/Hide switch. */
  fold(t, id, n, open, toggle) {
    return h_flex().id(id).gap(6).pr(6).items_center().cursor_pointer().text_size(11.5).text_color(t.dim)
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { toggle(); cx.notify(); })
      .child(String(n)).child(open ? "Hide" : "Show");
  }

  // Avatars elsewhere (the space picker) still read a color per space.
  keepColors(sp) {
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const ids = new Set(sp.map((s) => s.id));
    const now = shared("space.colors") ?? {};
    const kept = Object.fromEntries(Object.entries(now).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(now).length;
    for (const s of sp) {
      if (kept[s.id] || s.name === "~") continue;
      const uses = (c) => Object.values(kept).filter((v) => v === c).length;
      kept[s.id] = palette.reduce((best, c) => (uses(c) < uses(best) ? c : best));
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
  }

  // A row and its agent lines share one highlight: separate rounded ones stacked into a lumpy shape.
  group(on, t, header, lines) {
    return v_flex().flex_none().rounded(7).when(on, (el) => el.bg(t.selected)).when(lines.length > 0, (el) => el.pb(3))
      .child(header).children(lines);
  }

  rowShell(id, on, t, row) {
    return h_flex().id(id).h(28).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer()
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => this.select(row))
      .on_mouse_down("right", () => {
        if (row.kind === "ws") return this.openMenu(row);
        if (row.space) this.openSpaceMenu(row);
      });
  }

  // Lines under a row for every agent open in it, idle included, so the list doesn't shift as turns
  // end. The focused agent reads brighter rather than taking a highlight of its own; on Your turn,
  // so do the ones waiting on you (Tree marks those with their dot only).
  // Outside the Tree's repository groups, a workstream agent carries its repository instead.
  agentLines(row, t, on, badge = row.kind === "ws") {
    const here = focused()?.tab;
    return row.agents.map((a) => {
      const repo = row.kind === "ws" ? this.wsRepo(row, a) : null;
      const who = repo === "home" ? "Lead" : (a.program?.name ?? "").split(" ")[0];
      return h_flex().id(`ag-${a.address}`).h(22).flex_none().pl(18).pr(8).gap(6).items_center().rounded(6).text_size(12).cursor_pointer()
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          this.popMenu({ agMenu: a.address, tab: a.tab, pane: a.pane, park: parkable(a) ? "park" : a.settled ? "back" : null });
        })
        .when(Boolean(who), (el) => el.child(div().flex_none().text_color(t.dim).child(who)))
        .child(div().flex_1().min_w(0).truncate().text_color((a.focused && a.tab === here) || (this.mode === "turn" && waiting(a)) ? t.foreground : t.muted).child(a.label))
        .when(badge && Boolean(repo) && repo !== "home", (el) => el.child(div().flex_none().max_w(110).truncate().text_size(11).text_color(t.dim).child(repo)))
        .child(mark(t, a, true));
    });
  }

  // Lines for the row's tabs without an agent (Tree view only), after its agents.
  tabLines(row, t, on, indent = 18) {
    // `tab.active` is only the tab its space shows; it stays set after you move to another space.
    const here = focused()?.tab;
    return row.tabs.map(({ tab, pane, label, who }) =>
      h_flex().id(`tab-${tab.id}`).h(22).flex_none().pl(indent).pr(8).gap(6).items_center().rounded(6).text_size(12).cursor_pointer()
        .when(tab.settled, (el) => el.opacity(0.6))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(() => (pane ? run("pane.focus", { pane }) : run("tab.select", { id: tab.id })))
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          this.popMenu({ agMenu: tab.id, tab: tab.id, pane, park: tab.settled ? "back" : null });
        })
        .when(Boolean(who), (el) => el.child(div().flex_none().text_color(t.dim).child(who)))
        .child(div().flex_1().min_w(0).truncate().text_color(tab.id === here ? t.foreground : t.muted).child(label)));
  }

  /** Repository groups follow the workstream's worktree order; anything with no known space goes last. */
  repoRank(row, repo) {
    const i = row.stream.worktrees.findIndex((w) => w.repo === repo);
    return i < 0 ? Infinity : i;
  }

  wsRepo(row, a) {
    const s = row.spaces.find((x) => x.id === a.space);
    if (!s) return null;
    const f = trim(s.folder);
    return row.stream.worktrees.find((w) => inside(f, w.path))?.repo ?? "home";
  }

  wsRow(row, t, selected, withTabs = false) {
    const st = row.stream;
    const open = row.spaces.length > 0;
    const on = selected === row.id;
    const fold = this.rowFold(row, t, withTabs);
    return v_flex().flex_none().py(3).border_b(1).border_color(t.border).when(lane(row) === "parked", (el) => el.opacity(0.6))
      .child(this.group(on, t, this.rowShell(`row-${row.id}${row.part ? `-${row.part}` : ""}`, on, t, row)
        .tooltip(`${st.issue ? `#${st.issue.number} ` : ""}${st.title}`)
        .when(Boolean(st.issue), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(String(st.issue.number))))
        .child(div().flex_1().min_w(0).truncate().text_color(open ? t.foreground : t.muted).child(st.title || st.key))
        .when(Boolean(fold), (el) => el.child(fold)),
      this.rowLines(row, t, on, withTabs)));
  }

  plainRow(row, t, selected, withTabs = false) {
    const s = row.space;
    const g = row.g;
    // A checkout reads "repo  branch"; a space someone named keeps its name. The branch goes
    // when the name already says it.
    const name = s.named || !g ? s.name : g.name;
    const branch = g && g.branch.toLowerCase() !== name.toLowerCase() ? g.branch : "";
    const on = selected === row.id;
    const fold = this.rowFold(row, t, withTabs);
    return [this.group(on, t, this.rowShell(`row-${row.id}${row.part ? `-${row.part}` : ""}`, on, t, row)
      .child(h_flex().flex_1().min_w(0).gap(7).items_center()
        .child(div().flex_none().max_w(160).truncate().text_color(t.foreground).child(name))
        .when(Boolean(branch), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(branch))))
      .when(Boolean(fold), (el) => el.child(fold)),
    this.rowLines(row, t, on, withTabs)).when(lane(row) === "parked", (el) => el.opacity(0.6))];
  }

  // A rail cell: a workstream's issue number, else the row's place in the list, and a dot when an agent needs you.
  cell(row, i, t, selected) {
    const st = row.stream;
    const text = st?.issue ? String(st.issue.number) : String(i + 1);
    const loud = row.agents.some(waiting);
    const color = row.agents.some((a) => a.status === "blocked") ? t.blocked : t.done;
    return h_flex().flex_none().justify_center().child(h_flex().id(`cell-${row.id}`).relative().w(RAIL_CELL + 8).h(24).rounded(6)
      .justify_center().items_center().text_size(10.5).cursor_pointer()
      .when(selected === row.id, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .tooltip(st ? `${st.issue ? `#${st.issue.number} ` : ""}${st.title}` : row.space.name)
      .on_click(() => this.select(row))
      .child(div().text_color(selected === row.id ? t.foreground : t.muted).child(text))
      .when(loud, (el) => el.child(div().absolute().top(3).right(2).size(5).rounded(3).bg(color))));
  }

  renderDetail(t) {
    // A wash of the theme's accent sets the detail apart from the list above it.
    const shell = (el) => v_flex().size_full().min_h(0).bg(mix(t.chrome, t.accent, 0.08))
      .border_t(2).border_color(mix(t.chrome, t.accent, 0.45)).text_size(12.5).child(el);
    // overflow_y_scrollbar() wraps its element, so the flex sizing never bounds it and it grows instead of scrolling.
    const scroller = (children) => div().flex_1().min_h(0).relative()
      .child(v_flex().id("ws-detail").absolute().inset_0().px(14).pt(10).pb(14).gap(8).overflow_y_scroll().children(children))
      .child(Scrollbar.vertical("ws-detail").absolute().inset_0());
    if (narrow()) {
      return shell(v_flex().flex_1().justify_end().items_center().pb(8)
        .child(div().id("collapse").text_size(13).text_color(t.dim).hover((s) => s.text_color(t.foreground)).on_click(toggleSidebar).child("»")));
    }
    if (shared(SELECTED) === "cleanup") {
      if (this.shownRow !== "cleanup") {
        this.shownRow = "cleanup";
        this.confirming = null;
      }
      return shell(scroller(this.cleanupDetail(t)));
    }
    const sp = spaces(), ps = panes();
    const m = model(this.streams, this.git.info, sp, ps);
    const row = this.selectedRow(m);
    if (row?.id !== this.shownRow) {
      this.shownRow = row?.id;
      this.confirming = null;
    }
    if (!row) return shell(div().p(14).text_color(t.dim).child("Pick a workstream or a space."));
    const body = row.kind === "ws" ? this.wsDetail(row, t) : this.spaceDetail(row, t);
    return shell(scroller(body));
  }

  cleanupDetail(t) {
    const items = toClean();
    const out = [
      this.kindLine(t, "clean up", div().text_size(11).text_color(t.dim).child("local git only")),
      div().flex_none().text_size(12).text_color(t.muted).child("Worktrees whose branch is gone from the remote, usually because it was merged."),
    ];
    if (!items.length) out.push(div().flex_none().text_size(12).text_color(t.dim).child("Nothing to clean up."));
    for (const it of items) {
      const id = `${it.path}|${it.branch}`;
      const asking = this.confirming === id;
      out.push(v_flex().flex_none().gap(5).pt(4)
        .child(h_flex().gap(6).items_center()
          .child(div().flex_none().text_color(t.foreground).child(it.repo))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(it.branch)))
        .child(div().truncate().text_size(11).text_color(t.dim).child(it.stream ? `${tilde(it.path)} · in ${it.stream}` : tilde(it.path)))
        .when(it.dirty, (el) => el.child(div().text_size(11.5).text_color(t.blocked).child("Has uncommitted or untracked files, so it can't be removed from here.")))
        .when(asking, (el) => el.child(v_flex().gap(8).p(10).rounded(8).bg(t.raised)
          .child(div().text_size(12).text_color(t.foreground).child("Remove this worktree? Its spaces close, ending their terminals. The branch stays."))
          .child(h_flex().gap(6)
            .child(button(t, "clean-yes", "Remove", (cx) => {
              this.confirming = null;
              cx.spawn(async () => this.removeWorktree(it));
            }, { danger: true }))
            .child(button(t, "clean-no", "Cancel", (cx) => { this.confirming = null; cx.notify(); })))))
        .when(!asking, (el) => el.child(h_flex().gap(6)
          .when(!it.dirty, (r) => r.child(button(t, `clean-rm-${id}`, "Remove…", (cx) => { this.confirming = id; cx.notify(); })))
          .child(button(t, `clean-keep-${id}`, "Keep", () => setShared(KEPT, { ...kept(), [id]: true }))))));
    }
    return out;
  }

  kindLine(t, label, right = null) {
    return h_flex().h(18).flex_none().items_center().justify_between().text_size(11).text_color(t.dim)
      .child(label).when(Boolean(right), (el) => el.child(right));
  }

  /** Where the workstream stands, from its notes' `## Now`, and how long ago the notes changed. */
  nowLine(key, t) {
    const now = this.now;
    if (now?.key !== key || !now.text) return [];
    const ago = Date.now() - now.at;
    return [v_flex().flex_none().gap(2)
      .child(div().text_size(12).text_color(t.foreground).child(now.text))
      .when(now.at > 0, (el) => el.child(div().text_size(11).text_color(t.dim)
        .child(ago < 60000 ? "Updated just now" : `Updated ${duration(ago)} ago`)))];
  }

  section(t, label) {
    return div().pt(6).flex_none().text_size(11).text_color(t.dim).child(label);
  }

  link(t, id, label, action) {
    return div().id(id).flex_none().text_size(12).text_color(t.accent).cursor_pointer().hover((s) => s.opacity(0.8))
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); }).child(label);
  }

  aheadBehind(t, g) {
    return h_flex().flex_none().gap(5).text_size(11.5)
      .when(g?.ahead > 0, (el) => el.child(div().text_color(t.ansi2).child(`↑${g.ahead}`)))
      .when(g?.behind > 0, (el) => el.child(div().text_color(t.ansi1).child(`↓${g.behind}`)));
  }

  agentList(row, t) {
    if (!row.agents.length) return [div().flex_none().text_size(12).text_color(t.dim).child("No agents")];
    // One block, so the detail body's gap doesn't spread the rows apart.
    return [v_flex().flex_none().mt(-4).children(row.agents.map((a) => {
      const where = row.kind === "ws" ? this.wsRepo(row, a) : null;
      return h_flex().id(`dag-${a.address}`).h(22).flex_none().mx(-6).px(6).gap(6).items_center().rounded(6).text_size(12).cursor_pointer()
        .when(a.focused, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .child(div().flex_none().text_color(t.dim).child(where === "home" ? "Lead" : (a.program?.name ?? "").split(" ")[0]))
        .child(div().flex_1().min_w(0).truncate().text_color(a.status === "idle" ? t.muted : t.foreground).child(a.label))
        .when(Boolean(where) && where !== "home", (el) => el.child(div().flex_none().max_w(110).truncate().text_size(11).text_color(t.dim).child(where)))
        .when(parkable(a), (el) => el.child(quiet(t, `park-${a.address}`, "Park", () => run("tab.settle", { id: a.tab })).text_size(11)
          .tooltip("Put its tab away until it needs you again")))
        .when(a.settled && !parkable(a),(el) => el.child(quiet(t, `back-${a.address}`, "Bring back", () => run("tab.unsettle", { id: a.tab })).text_size(11)))
        .child(mark(t, a, true));
    }))];
  }

  /** Upkeep under a hairline at the end of the detail. */
  footer(t, items) {
    return h_flex().flex_none().mt(4).pt(10).gap(14).items_center().flex_wrap().border_t(1).border_color(t.border).children(items);
  }

  // Runs herdr-stream; a failure shows as a notification with its message.
  async stream(args) {
    try {
      const r = await exec(SCRIPT(), args, { timeout: 120000 });
      if (r.code === 0) return r.stdout.trim();
      notify({ title: `herdr-stream ${args[0]} failed`, body: r.stderr.trim() || `exit ${r.code}`, level: "error" });
    } catch (e) {
      notify({ title: `herdr-stream ${args[0]} failed`, body: String(e?.message ?? e), level: "error" });
    }
    return null;
  }

  // A workstream row's right-click menu, styled like Herdr's own (the menu mod's) space menu.
  openMenu(row) {
    const st = row.stream;
    const p = {
      wsMenu: st.key,
      issue: st.issue ?? null,
      space: this.spaceFor(row)?.id ?? null,
      home: row.spaces.find((x) => trim(x.folder) === st.home)?.id ?? null,
    };
    this.popMenu(p);
  }

  // Herdr's space menu (the shipped menu mod's items) plus moving the shown tab to a workstream.
  openSpaceMenu(row) {
    const s = row.space;
    this.popMenu({ spMenu: s.id, git: row.g ? (row.g.linked ? "linked" : "main") : null, tab: s.tabs.find((x) => x.active)?.id ?? null });
  }

  popMenu(p) {
    const list = this.menuItems(p);
    const rules = list.filter((it) => it[3]?.rule).length;
    openOverlay({ mod: "workstreams", kind: "popup", width: p.wsMenu ? 200 : 220, height: 10 + list.length * 31 + rules * 9, props: p });
  }

  /** `[label, icon, action, opts]`; `opts.rule` draws a line above the item. */
  menuItems(p) {
    if (p.agMenu) {
      const id = p.tab;
      return [
        ["Focus", "terminal", () => (p.pane ? run("pane.focus", { pane: p.pane }) : run("tab.select", { id }))],
        ["Rename tab", "square-pen", () => run("tab.rename", { id })],
        ...(p.park === "park" ? [["Park", "pin", () => run("tab.settle", { id })]] : []),
        ...(p.park === "back" ? [["Bring back", "pin-off", () => run("tab.unsettle", { id })]] : []),
        ["Move tab to workstream…", "layers", () => moveTab(id), { rule: true }],
      ];
    }
    if (p.spMenu) {
      const id = p.spMenu;
      const worktree = (action, size) => () => openOverlay({ mod: "worktree", kind: "dialog", ...size, props: { space: id, action } });
      const small = { width: 440, height: 260 };
      return [
        ["Rename", "square-pen", () => run("space.rename", { id })],
        ...(p.git ? [["New worktree", "git-branch", worktree("new", small)], ["Open worktree", "git-branch", worktree("open", { width: 560, height: 480 })]] : []),
        ...(p.git === "linked" ? [["Remove worktree", "git-branch", worktree("remove", small)]] : []),
        ...(p.tab ? [["Move tab to workstream…", "layers", () => moveTab(p.tab)]] : []),
        ["Close", "x", () => run("space.close", { id }), { rule: true }],
      ];
    }
    const key = p.wsMenu;
    return [
      ["Rename…", "square-pen", () => renameStream(key)],
      ...(p.issue ? [["Open issue", "file-text", () => openItem({ kind: "issue", repo: p.issue.repo, number: p.issue.number, space: p.space })]] : []),
      ["Home space", "folder", () => {
        if (p.home) return run("space.select", { id: p.home });
        return this.stream(["space", key, "--home"]).then((id) => id && run("space.select", { id: id.split("\n").pop() }));
      }],
      ["Sync", "check", () => this.syncStream(key)],
      ["Archive…", "archive", () => {
        setShared(SELECTED, `ws:${key}`);
        setShared(ARCHIVING, key);
      }, { rule: true }],
    ];
  }

  initMenu(cx) {
    this.at = 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  // An item that runs the script keeps the menu open until it's done: closing ends this copy and its work.
  choose(i) {
    const it = this.menuItems(props())[i];
    if (!it || this.running) return;
    const done = it[2]();
    if (!done?.then) return closeOverlay(props().overlay);
    this.running = true;
    done.finally(() => closeOverlay(props().overlay));
  }

  renderMenu(t) {
    const list = this.menuItems(props());
    return v_flex().id("ws-menu").track_focus(this.handle).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(list.map(([label, icon, _action, opts = {}], i) => v_flex()
        .when(Boolean(opts.rule), (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
        .child(h_flex().id(`wsm-${i}`).h(31).px(8).gap(9).rounded(7).items_center().text_color(t.foreground)
          .when(i === this.at, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.choose(i))
          .child(svg(`mods/workspace-chrome/${icon}.svg`).size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().child(label)))));
  }

  initMove(cx) {
    this.streams = [];
    this.moving = null;
    this.error = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.loadStreams(cx);
  }

  renderMove(t) {
    const p = props();
    const tab = spaces().flatMap((s) => s.tabs).find((x) => x.id === p.moveTab);
    const from = spaceOfTab(p.moveTab);
    const targets = this.streams.filter((st) => !spaces().some((s) => s.id === from && trim(s.folder) === st.home));
    return v_flex().id("ws-move").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape" && !this.moving) { closeOverlay(p.overlay); cx.stop_propagation(); } })
      .size_full().min_h(0).p(18).gap(10).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_none().text_size(15).font_semibold().child("Move tab"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(tab ? `“${tab.name}”` : "This tab is gone"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().text_size(11.5).text_color(t.dim).child("To a workstream's home space. Its agents keep running; their folders and sessions stay where they are."))
      .child(v_flex().id("ws-move-list").flex_1().min_h(0).mx(-6).overflow_y_scrollbar().children(targets.length
        ? targets.map((st) => h_flex().id(`mv-${st.key}`).h(30).flex_none().px(6).gap(6).items_center().rounded(6).text_size(12.5)
          .when(!this.moving, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.move(p.moveTab, st, cx)))
          .when(this.moving === st.key, (el) => el.bg(t.selected))
          .when(Boolean(st.issue), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(String(st.issue?.number))))
          .child(div().flex_1().min_w(0).truncate().child(st.title || st.key)))
        : [div().px(6).text_size(12).text_color(t.dim).child("No workstreams yet.")]))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(this.error ? t.blocked : t.dim).child(this.error ?? (this.moving ? "Moving…" : "")))
        .child(button(t, "mv-cancel", "Cancel", () => { if (!this.moving) closeOverlay(p.overlay); })));
  }

  move(tabId, st, cx) {
    this.moving = st.key;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.moveTo(tabId, st);
        closeOverlay(props().overlay);
        return;
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.moving = null;
      cx.notify();
    });
  }

  /**
   * Moves a tab's terminals to the workstream's home space: each is parked (its pane goes, it keeps
   * running) and relabeled, and Herdr adopts it there as a tab. Splits come over as separate tabs.
   */
  async moveTo(tabId, st) {
    const tab = spaces().flatMap((s) => s.tabs).find((x) => x.id === tabId);
    const from = spaceOfTab(tabId);
    const terms = panes().filter((x) => x.tab === tabId && x.terminal).map((x) => x.terminal);
    if (!tab || !terms.length) throw new Error("That tab is gone or has no terminals.");
    const had = spaces().some((s) => !s.machine && trim(s.folder) === st.home);
    const out = await this.stream(["space", st.key, "--home"]);
    if (out === null) throw new Error("Couldn't make the workstream's home space.");
    const home = out.split("\n").pop();
    if (!(await until(() => spaces().some((s) => s.id === home)))) throw new Error("The home space didn't show up.");
    for (const term of terms) {
      run("terminal.park", { terminal: term });
      if (!(await until(async () => !(await labels(term))["herdr.space"]))) throw new Error(`${term} didn't park; it's still in its tab.`);
      const r = await exec("hc", ["label", term, `herdr.space=${home}`]);
      const there = r.code === 0 && await until(() => panes().some((x) => x.terminal === term && spaceOfTab(x.tab) === home));
      if (!there) {
        // Back where it came from, so a parked terminal isn't left without a pane.
        await exec("hc", ["label", term, `herdr.space=${from}`]).catch(() => {});
        throw new Error(`Couldn't move ${term}${r.code === 0 ? "" : `: ${r.stderr.trim()}`}`);
      }
    }
    const moved = new Set(terms);
    const homeTabs = spaces().find((s) => s.id === home)?.tabs ?? [];
    const tabOf = (term) => panes().find((x) => x.terminal === term)?.tab;
    if (tab.named) run("tab.rename", { id: tabOf(terms[0]), name: tab.name });
    // A home made just now came with a shell tab nobody asked for.
    if (!had) for (const x of homeTabs) if (!panes().some((pp) => pp.tab === x.id && moved.has(pp.terminal))) run("tab.close", { id: x.id, confirmed: true });
    setShared(SELECTED, `ws:${st.key}`);
    run("space.select", { id: home });
  }

  async syncStream(key) {
    if (await this.stream(["sync", key]) !== null) notify({ title: `Synced ${key}`, body: "AGENTS.md and Claude settings list its worktrees.", level: "success", timeout: 3000 });
  }

  // Shows the workstream's space for a worktree (or its home), making one when there's none.
  openSpace(row, which, cx) {
    const s = which === "home"
      ? row.spaces.find((x) => trim(x.folder) === row.stream.home)
      : row.spaces.find((x) => inside(trim(x.folder), which.path));
    if (s) return run("space.select", { id: s.id });
    cx.spawn(async () => {
      const id = await this.stream(["space", row.stream.key, ...(which === "home" ? ["--home"] : ["--repo", which.repo])]);
      if (id) run("space.select", { id: id.split("\n").pop() });
    });
  }

  wsDetail(row, t) {
    const st = row.stream;
    const key = st.key;
    const out = [
      this.kindLine(t, "workstream", div().text_size(11).text_color(t.dim).child(key)),
      h_flex().flex_none().gap(6).items_start()
        .when(Boolean(st.issue), (el) => el.child(div().flex_none().text_color(t.dim).font_semibold().child(`#${st.issue.number}`)))
        .child(div().flex_1().min_w(0).font_semibold().text_color(t.foreground).child(st.title || key)),
      ...this.nowLine(key, t),
      h_flex().flex_none().gap(12).items_center().flex_wrap()
        .when(Boolean(st.issue), (el) => el.child(this.link(t, "ws-issue", "Open issue", () => openItem({
          kind: "issue", repo: st.issue.repo, number: st.issue.number, space: this.spaceFor(row)?.id,
        }))))
        .child(this.link(t, "ws-home", "Home space", (cx) => this.openSpace(row, "home", cx)))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(tilde(st.home))),
    ];
    out.push(this.section(t, "Repos"));
    if (!st.worktrees.length) {
      out.push(div().flex_none().text_size(12).text_color(t.dim).child(`None yet. Ask the workstreams skill, or run herdr-stream add ${key} --repo <repo> --branch <branch>.`));
    }
    for (const w of st.worktrees) {
      const g = this.git.info[placeKey(null, w.path)];
      const hasSpace = row.spaces.some((x) => inside(trim(x.folder), w.path));
      out.push(v_flex().id(`repo-${w.path}`).flex_none().mx(-6).px(6).py(4).rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(hasSpace ? tilde(w.path) : `${tilde(w.path)}\nNo space yet: click to make one`)
        .on_click((_e, cx) => this.openSpace(row, w, cx))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_color(hasSpace ? t.foreground : t.muted).child(w.repo))
          .child(this.aheadBehind(t, g)))
        .child(div().truncate().text_size(11.5).text_color(g === null ? t.blocked : t.dim)
          .child(g === null ? "missing" : g ? (g.upstream ? g.branch : `${g.branch} · ${g.gone ? "gone from remote" : "not pushed"}`) : "…")));
    }
    out.push(this.section(t, "Agents"), ...this.agentList(row, t));
    if (shared(ARCHIVING) === key) {
      out.push(v_flex().flex_none().mt(4).gap(8).p(10).rounded(8).bg(t.raised)
        .child(div().text_size(12).text_color(t.foreground).child("Archive this workstream? Its home moves to .archive; worktrees, branches and spaces stay."))
        .child(h_flex().gap(6)
          .child(button(t, "ws-archive-yes", "Archive", (cx) => {
            setShared(ARCHIVING, null);
            cx.spawn(async () => { if (await this.stream(["archive", key]) !== null) setShared(SELECTED, null); });
          }, { danger: true }))
          .child(button(t, "ws-archive-no", "Cancel", () => setShared(ARCHIVING, null)))));
    } else {
      out.push(this.footer(t, [
        quiet(t, "ws-rename", "Rename…", () => renameStream(key)),
        quiet(t, "ws-sync", "Sync", (cx) => cx.spawn(async () => this.syncStream(key)))
          .tooltip("Rewrite AGENTS.md's worktree list and the Claude settings"),
        quiet(t, "ws-archive", "Archive…", () => setShared(ARCHIVING, key), { danger: true }),
      ]));
    }
    return out;
  }

  spaceDetail(row, t) {
    const s = row.space;
    const g = row.g;
    const isHome = row.kind === "home";
    const f = trim(s.folder);
    return [
      this.kindLine(t, isHome ? "home" : g?.linked ? "worktree" : "checkout"),
      h_flex().flex_none().gap(7).items_center()
        .child(div().flex_none().max_w(170).truncate().font_semibold().text_color(t.foreground).child(s.named || !g ? s.name : g.name))
        .when(Boolean(g), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(g.branch)))
        .child(this.aheadBehind(t, g)),
      div().flex_none().text_size(11).font_family(settings().font_family ?? "JetBrains Mono").text_color(t.dim).child(tilde(place(s, panes()))),
      ...(g ? [h_flex().flex_none().child(this.link(t, "sp-home", isHome ? "Move to Checkouts" : "Move to Home", () => {
        setShared(PLACES, { ...moved(), [f]: isHome ? "checkout" : "home" });
      }))] : []),
      this.section(t, "Agents"),
      ...this.agentList(row, t),
      this.footer(t, [
        ...this.spinOff(row, t),
        quiet(t, "sp-close", "Close space", () => run("space.close", { id: s.id }), { danger: true }),
      ]),
    ];
  }

  /**
   * Asks the space's agent to spin its work off with the workstreams skill: the focused one, else the
   * one waiting longest, else any not mid-turn. Nothing when every agent is working.
   */
  spinOff(row, t) {
    const free = row.agents.filter((a) => a.status !== "working");
    const a = free.find((x) => x.focused)
      ?? free.filter(waiting).sort((x, y) => (x.turn ?? x.changedAt ?? 0) - (y.turn ?? y.changedAt ?? 0))[0]
      ?? free[0];
    if (!a) return [];
    return [quiet(t, "sp-spin", "Spin off…", (cx) => cx.spawn(async () => {
      const r = await exec("hc", ["send", a.address, "Spin this work off into a new workstream with the workstreams skill."]).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (r.code !== 0) notify({ title: "Couldn't ask the agent to spin off", body: r.stderr.trim() || `hc send exited ${r.code}`, level: "error" });
      else run("pane.focus", { pane: a.pane });
    })).tooltip(`Ask ${a.label || "its agent"} to hand this work to a new workstream`)];
  }

  // The new-workstream dialog, or with `editStream` the one that changes a workstream's title and issue.
  initPrompt(cx) {
    this.editing = props().editStream ?? null;
    this.fields = {
      key: InputState.new({ value: this.editing ?? "" }),
      issue: InputState.new({ value: "" }),
      title: InputState.new({ value: "" }),
    };
    for (const f of Object.values(this.fields)) f.on("submit", (_e, cx) => this.submit(cx));
    this.fields.issue.on("change", (_e, cx) => { this.error = null; cx.notify(); });
    this.fields.key.on("change", (_e, cx) => { this.error = null; cx.notify(); });
    const first = this.editing ? this.fields.issue : this.fields.key;
    first.focus();
    cx.timer.after(600, () => first.focus());
    this.handle = cx.focus_handle();
    if (this.editing) {
      cx.spawn(async (cx) => {
        try {
          const st = JSON.parse((await readTextFile(`${STREAMS()}/${this.editing}/stream.json`)) ?? "null");
          this.hadIssue = Boolean(st?.issue);
          if (st?.issue) this.fields.issue.set_value(String(st.issue.number));
          if (st?.title) this.fields.title.set_value(st.title);
        } catch {}
        cx.notify();
      });
    }
  }

  submit(cx) {
    if (this.creating) return;
    const key = this.fields.key.value().trim();
    const issue = this.fields.issue.value().trim().replace(/^#/, "");
    const title = this.fields.title.value().trim();
    if (this.editing) {
      if (issue && !/^\d+$/.test(issue)) {
        this.error = "Issue: a popularlab/product issue number.";
        return cx.notify();
      }
      if (!title && !issue) {
        this.error = "Title: give one, or an issue to take it from.";
        return cx.notify();
      }
      return this.runPrompt(["set", this.editing, "--title", title, ...(issue ? ["--issue", issue] : this.hadIssue ? ["--no-issue"] : [])], this.editing, cx);
    }
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(key)) {
      this.error = "Key: lowercase letters, digits, '.', '_' and '-', such as 7376-stale-quotes.";
      return cx.notify();
    }
    if (issue && !/^\d+$/.test(issue)) {
      this.error = "Issue: a popularlab/product issue number.";
      return cx.notify();
    }
    this.runPrompt(["new", key, ...(issue ? ["--issue", issue] : []), ...(title ? ["--title", title] : [])], key, cx);
  }

  runPrompt(args, key, cx) {
    this.creating = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec(SCRIPT(), args, { timeout: 60000 });
        if (r.code === 0) {
          setShared(SELECTED, `ws:${key}`);
          closeOverlay(props().overlay);
          return;
        }
        this.error = r.stderr.trim().replace(/^herdr-stream: /, "") || `herdr-stream exited ${r.code}`;
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.creating = false;
      cx.notify();
    });
  }

  renderPrompt(t) {
    const p = props();
    // Hints sit by the label, not in the box: the input's placeholder can't be dimmed and reads as a value.
    const field = (label, hint, state) => v_flex().gap(6)
      .child(h_flex().gap(6).items_baseline().min_w(0)
        .child(div().flex_none().text_size(11.5).text_color(t.muted).child(label))
        .child(div().min_w(0).truncate().text_size(11).text_color(t.dim).opacity(0.75).child(hint)))
      .child(Input.new(state).h(34).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.8).text_color(t.foreground));
    const action = (id, text, primary, fn) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click((_e, cx) => fn(cx)).child(text);
    return v_flex().id("ws-prompt").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(p.overlay); cx.stop_propagation(); } })
      .size_full().min_h(0).p(18).gap(12).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_none().text_size(15).font_semibold().child(this.editing ? "Rename workstream" : "New workstream"))
        .when(Boolean(this.editing), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(this.editing)))
        .when(!this.editing, (el) => el.child(div().flex_1()))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")))
      .when(!this.editing, (el) => el.child(field("Key", "e.g. 7376-stale-quotes", this.fields.key)))
      .child(h_flex().gap(10)
        .child(div().w(120).flex_none().child(field("Issue", this.editing ? "empty: none" : "optional", this.fields.issue)))
        .child(div().flex_1().min_w(0).child(field("Title", "from the issue if empty", this.fields.title))))
      .child(div().text_size(11.5).text_color(this.error ? t.blocked : t.dim)
        .child(this.error ?? (this.editing
          ? "Updates AGENTS.md's heading and issue line and the spaces' names. The key and folder stay."
          : "Makes the home folder only. Add repos with the workstreams skill, which names branches the repo's way.")))
      .child(h_flex().gap(8).justify_end()
        .child(action("wsp-cancel", "Cancel", false, () => closeOverlay(p.overlay)))
        .child(action("wsp-make", this.creating ? (this.editing ? "Saving…" : "Making…") : this.editing ? "Save" : "Make", true, (cx) => this.submit(cx))));
  }

  render() {
    const t = theme();
    if (props()?.newStream || props()?.editStream) return this.renderPrompt(t);
    if (props()?.wsMenu || props()?.spMenu || props()?.agMenu) return this.renderMenu(t);
    if (props()?.moveTab) return this.renderMove(t);
    return this.detail ? this.renderDetail(t) : this.renderList(t);
  }
}
