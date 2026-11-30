// Open pull requests for the active space's repository, with the one the main view is on (its PR
// tab, else the space's branch) pinned on top. A pull request opens in its own main-view tab
// (mods/github-item). Follows the focused terminal's folder (else the space's first terminal).

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, theme, notify, spaces, panes, focused, shared } from "herdr";
import { location, overall, blockShown } from "./detect.js";
import { openItem, parseItemUrl, TABS } from "./open-item.js";

const LIST_FIELDS = [
  "number", "title", "url", "isDraft", "author", "baseRefName", "headRefName",
  "isCrossRepository", "reviewDecision", "statusCheckRollup", "updatedAt",
].join(",");
const WATCH_MS = 2000;
const REFRESH_MS = 60 * 1000;

const REVIEW = {
  APPROVED: ["Approved", "success"],
  CHANGES_REQUESTED: ["Changes requested", "blocked"],
  REVIEW_REQUIRED: ["Review required", "working"],
};

/**
 * Formats an ISO timestamp as a short relative age ("3d", "5h").
 * @param iso ISO 8601 timestamp
 * @returns Compact age string
 */
function age(iso) {
  const mins = Math.max(0, (Date.now() - Date.parse(iso)) / 60000);
  if (mins < 60) return `${Math.floor(mins)}m`;
  if (mins < 60 * 24) return `${Math.floor(mins / 60)}h`;
  if (mins < 60 * 24 * 30) return `${Math.floor(mins / 1440)}d`;
  return `${Math.floor(mins / 43200)}mo`;
}

/**
 * The space whose terminals are inside a folder (same as github-item/checkout.js).
 * @param path Checkout folder
 * @param on Machine name, null for this computer
 * @returns The space, or undefined
 */
function spaceAt(path, on) {
  const inside = (cwd) => cwd === path || cwd.startsWith(`${path}/`);
  return spaces().find((s) => (s.machine ?? null) === (on ?? null)
    && panes().some((p) => p.cwd && s.tabs.some((t) => t.id === p.tab) && inside(p.cwd)));
}

export default class SpacePr extends View {
  init(_props, cx) {
    /** `machine|folder` → repository key (machine and git common dir), or null outside a repository. */
    this.repoOf = new Map();
    /** Repository key → `{ list } | { error }` and when it was asked. */
    this.cache = new Map();
    this.loading = new Set();
    this.loc = null;
    this.tab = null;
    this.filter = "";
    this.input = InputState.new({ placeholder: "Filter pull requests" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); cx.notify(); });
    this.watch(cx);
    cx.timer.every(WATCH_MS, (cx) => this.watch(cx));
  }

  dir() {
    return this.loc && `${this.loc.on}|${this.loc.cwd}`;
  }

  /** The active location's repository key; undefined until it's known. */
  repo() {
    return this.loc ? this.repoOf.get(this.dir()) : undefined;
  }

  /** Follows the active space and focused tab, and keeps the repository's list fresh, only while the panel is on screen. */
  watch(cx) {
    if (!blockShown("space-pr")) return;
    const loc = location(), tab = focused()?.tab ?? null;
    if (loc?.key !== this.loc?.key || tab !== this.tab) {
      this.loc = loc;
      this.tab = tab;
      cx.notify();
    }
    if (!loc) return;
    if (!this.repoOf.has(this.dir())) return this.resolve(cx);
    const repo = this.repo();
    if (repo && Date.now() - (this.cache.get(repo)?.at ?? 0) >= REFRESH_MS) this.refresh(cx);
  }

  /** Finds which repository the active location belongs to, so its worktrees share one list. */
  resolve(cx) {
    const loc = this.loc, dir = this.dir();
    if (this.loading.has(dir)) return;
    this.loading.add(dir);
    cx.spawn(async (cx) => {
      const r = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: loc.cwd, on: loc.on }).catch(() => null);
      this.repoOf.set(dir, r?.code === 0 ? `${loc.on ?? ""}|${r.stdout.trim()}` : null);
      this.loading.delete(dir);
      cx.notify();
      this.watch(cx);
    });
  }

  /** Asks GitHub for the active repository's open pull requests. */
  refresh(cx) {
    const loc = this.loc, repo = this.repo();
    if (!loc || !repo || this.loading.has(repo)) return;
    this.loading.add(repo);
    cx.notify();
    cx.spawn(async (cx) => {
      let entry;
      try {
        const r = await exec("gh", ["pr", "list", "--state", "open", "--limit", "100", "--json", LIST_FIELDS], { cwd: loc.cwd, on: loc.on });
        entry = r.code === 0 ? { list: JSON.parse(r.stdout) } : { error: r.stderr.trim() || `gh exited ${r.code}` };
      } catch (e) {
        entry = { error: String(e?.message ?? e) };
      }
      this.cache.set(repo, { ...entry, at: Date.now() });
      this.loading.delete(repo);
      cx.notify();
    });
  }

  reload(cx) {
    if (this.repo() === null) {
      this.repoOf.delete(this.dir());
      return this.resolve(cx);
    }
    this.refresh(cx);
  }

  /**
   * The pull request the main view is on: the focused PR tab's, else the one for the space's branch.
   * @param list Open pull requests
   */
  current(list) {
    const shown = (shared(TABS) ?? {})[this.tab];
    const tabbed = shown?.kind === "pr" && list.find((p) => p.number === shown.number && parseItemUrl(p.url)?.repo === shown.repo);
    if (tabbed) return tabbed;
    const branch = this.loc?.branch;
    return branch ? list.find((p) => p.headRefName === branch && !p.isCrossRepository) : undefined;
  }

  /**
   * Shows a pull request's tab: the one already open in any space, else a new one in the space
   * checked out on its branch, else in the active space.
   */
  async show(pr) {
    const target = parseItemUrl(pr.url);
    if (!target) return this.open(pr.url);
    const spaceOf = new Map(spaces().flatMap((s) => s.tabs.map((t) => [t.id, s.id])));
    const [tab] = Object.entries(shared(TABS) ?? {})
      .find(([id, v]) => spaceOf.has(id) && v.kind === "pr" && v.repo === target.repo && v.number === target.number) ?? [];
    if (tab) return openItem({ ...target, space: spaceOf.get(tab) });
    const loc = this.loc;
    if (!loc) return openItem(target);
    const r = await exec("git", ["worktree", "list", "--porcelain"], { cwd: loc.cwd, on: loc.on }).catch(() => null);
    const path = r?.code === 0
      ? r.stdout.split(/\n\n+/).find((b) => b.match(/^branch refs\/heads\/(.+)$/m)?.[1] === pr.headRefName)?.match(/^worktree (.+)$/m)?.[1]
      : undefined;
    const space = path && spaceAt(path, loc.on);
    openItem({ ...target, cwd: space ? path : loc.cwd, on: loc.on, space: space?.id });
  }

  open(url) {
    if (url) exec("open", [url]).catch((e) => notify({ title: "Couldn't open link", body: String(e), level: "error" }));
  }

  section(t, title) {
    return div().pt(10).pb(4).px(2).text_size(13).font_semibold().text_color(t.muted).child(title);
  }

  row(t, p, current = false) {
    const checks = overall(p.statusCheckRollup);
    const dot = { fail: t.blocked, pending: t.working, pass: t.success }[checks];
    const review = REVIEW[p.reviewDecision];
    return v_flex().id(`${current ? "current" : "pr"}-${p.number}`).px(8).py(6).gap(2).rounded(6).cursor_pointer()
      .when(current, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover)).on_click(() => this.show(p))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_none().text_color(t.dim).child(`#${p.number}`))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(p.title))
        .when(Boolean(dot), (el) => el.child(div().size(7).flex_none().rounded(4).bg(dot)
          .when(checks === "pending", (d) => d.loop("opacity", { from: 0.35, to: 1, period: 1200 })))))
      .child(h_flex().gap(8).text_size(13).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().child(`${p.headRefName} → ${p.baseRefName} · @${p.author.login} · ${age(p.updatedAt)}`))
        .when(p.isDraft, (el) => el.child(div().flex_none().text_color(t.unknown).child("Draft")))
        .when(!p.isDraft && Boolean(review), (el) => el.child(div().flex_none().text_color(t[review[1]]).child(review[0]))));
  }

  renderList(t, list) {
    const cur = this.current(list);
    const f = this.filter.trim().toLowerCase();
    const matching = list.filter((p) => !f || `#${p.number} ${p.title} ${p.headRefName} ${p.author.login}`.toLowerCase().includes(f));
    const rest = matching.filter((p) => p !== cur);
    const empty = !list.length ? "No open pull requests" : !matching.length ? "No matching pull requests" : null;
    return v_flex().gap(2)
      .child(h_flex().pb(4).gap(8).items_center()
        .child(Input.new(this.input).flex_1().h(30).px(8).items_center().rounded(6).border(1).border_color(t.input).bg(t.background).text_color(t.foreground).text_size(14))
        .child(div().flex_none().text_size(13).text_color(t.dim).child(matching.length === list.length ? `${list.length} open` : `${matching.length}/${list.length}`)))
      .when(Boolean(cur), (el) => el.child(this.section(t, "Current")).child(this.row(t, cur, true)).when(rest.length > 0, (el) => el.child(this.section(t, "Open"))))
      .children(rest.map((p) => this.row(t, p)))
      .when(Boolean(empty) && !cur, (el) => el.child(div().px(8).pt(6).text_size(13).text_color(t.dim).child(empty)));
  }

  render(cx) {
    // `idle` is the agent-idle status color (often gray), not a success color.
    const t = { ...theme(), success: theme().ansi2 };
    const loc = this.loc, repo = this.repo();
    const entry = repo && this.cache.get(repo);
    const name = (entry?.list?.[0] && parseItemUrl(entry.list[0].url)?.repo) || loc?.name || "";
    const note = (text) => div().text_size(13).text_color(t.dim).child(text);
    const body = !loc ? note("No folder for this space")
      : repo === undefined ? note("Finding the repository…")
      : repo === null ? note(`Not a git repository: ${loc.cwd}`)
      : !entry ? note("Loading pull requests…")
      : entry.error ? div().text_color(t.blocked).text_size(13).child(entry.error)
      : this.renderList(t, entry.list);
    return v_flex().id("root").size_full().min_h(0).bg(t.surface).text_size(15)
      .child(h_flex().p(10).flex_none().items_center().justify_between().border_b(1).border_color(t.border)
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().font_semibold().text_color(t.foreground).child("Pull requests"))
          .child(div().truncate().text_size(13).text_color(t.dim).child(name)))
        .child(div().id("refresh").px(8).h(24).flex().flex_none().items_center().rounded(6).text_size(13)
          .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.reload(cx))
          .child(repo && this.loading.has(repo) ? "Refreshing…" : "Refresh")))
      .child(v_flex().id("scroll").flex_1().min_h(0).overflow_y_scrollbar().p(12).child(body));
  }
}
