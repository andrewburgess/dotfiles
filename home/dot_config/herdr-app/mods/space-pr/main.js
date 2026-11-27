// The pull request for the active space's branch: status, checks, reviews and description.
// On the repo's main branch it lists every open pull request instead. A pull request opens
// in its own main-view tab (mods/github-item), which can check it out into a worktree space.
// Follows the focused terminal's folder (else the space's first terminal) and asks `gh` there.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextView, InputState, Input } from "gpui-base";
import { exec, theme, notify } from "herdr";
import { location, check, latest, overall, readyToMerge, lookupPr, blockShown } from "./detect.js";
import { openItem, parseItemUrl } from "./open-item.js";

const LIST_FIELDS = [
  "number", "title", "url", "isDraft", "author", "baseRefName", "headRefName",
  "headRefOid", "isCrossRepository", "reviewDecision", "statusCheckRollup", "updatedAt",
].join(",");
const WATCH_MS = 2000;
const REFRESH_MS = 60 * 1000;
/** A lookup the tab bar made this recently stands in for the panel's own periodic one. */
const REUSE_MS = REFRESH_MS - WATCH_MS;

const MERGE_STATE = {
  CLEAN: ["Ready to merge", "success"],
  HAS_HOOKS: ["Ready to merge", "success"],
  BLOCKED: ["Blocked", "blocked"],
  BEHIND: ["Behind base branch", "working"],
  DIRTY: ["Merge conflicts", "blocked"],
  UNSTABLE: ["Checks not passing", "blocked"],
  DRAFT: ["Draft", "unknown"],
  UNKNOWN: ["Checking mergeability…", "unknown"],
};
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

export default class SpacePr extends View {
  init(_props, cx) {
    this.cache = new Map();
    this.loc = null;
    this.loading = false;
    this.showPassed = false;
    this.filter = "";
    this.input = InputState.new({ placeholder: "Filter pull requests" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); cx.notify(); });
    this.watch(cx);
    cx.timer.every(WATCH_MS, (cx) => this.watch(cx));
  }

  /** Follows the active space and keeps its entry fresh, only while the panel is on screen. */
  watch(cx) {
    if (!blockShown("space-pr")) return;
    const loc = location();
    if (loc?.key !== this.loc?.key) {
      this.loc = loc;
      this.showPassed = false;
      return this.refresh(cx, REUSE_MS);
    }
    if (loc && !this.loading && Date.now() - (this.cache.get(loc.key)?.at ?? 0) >= REFRESH_MS) this.refresh(cx, REUSE_MS);
  }

  async fetchSpace(loc, maxAge) {
    const r = await lookupPr(loc, maxAge);
    if (r.main) {
      const list = await exec("gh", ["pr", "list", "--state", "open", "--limit", "100", "--json", LIST_FIELDS], { cwd: loc.cwd, on: loc.on });
      if (list.code === 0) return { list: JSON.parse(list.stdout) };
      return { error: list.stderr.trim() || `gh exited ${list.code}` };
    }
    if (r.code === 0) return { pr: JSON.parse(r.stdout) };
    if (/no (pull requests|open pull requests) found|not a git repository|no git remotes/i.test(r.stderr)) return { none: r.stderr.trim() };
    return { error: r.stderr.trim() || `gh exited ${r.code}` };
  }

  /**
   * Loads the active space's PR or PR list.
   * @param maxAge Reuse a shared PR lookup this recent, in ms; 0 (the refresh button) asks GitHub again
   */
  refresh(cx, maxAge = 0) {
    const loc = this.loc;
    if (!loc || this.loading) return cx.notify();
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      let entry;
      try {
        entry = await this.fetchSpace(loc, maxAge);
      } catch (e) {
        entry = { error: String(e?.message ?? e) };
      }
      entry.at = Date.now();
      this.cache.set(loc.key, entry);
      this.loading = false;
      cx.notify();
      if (this.loc && !this.cache.get(this.loc.key)) this.refresh(cx, REUSE_MS);
    });
  }

  /** Opens a pull request in its main-view tab, which checks out from this space's folder. */
  show(pr) {
    const target = parseItemUrl(pr.url);
    if (target) openItem({ ...target, cwd: this.loc?.cwd ?? null, on: this.loc?.on ?? null });
    else this.open(pr.url);
  }

  open(url) {
    if (url) exec("open", [url]).catch((e) => notify({ title: "Couldn't open link", body: String(e), level: "error" }));
  }

  pill(t, text, tone) {
    return div().px(7).h(22).flex().flex_none().items_center().rounded(10).text_size(13)
      .border(1).border_color(t[tone] ?? t.border).text_color(t[tone] ?? t.muted).child(text);
  }

  section(t, title, extra) {
    return h_flex().pt(10).pb(4).gap(6).items_center()
      .child(div().text_size(13).font_semibold().text_color(t.muted).child(title))
      .when(Boolean(extra), (el) => el.child(div().text_size(13).text_color(t.dim).child(extra)));
  }

  renderChecks(t, pr) {
    const checks = latest(pr.statusCheckRollup).map(check);
    if (!checks.length) return [this.section(t, "Checks"), div().text_color(t.dim).text_size(13).child("No checks reported")];
    const by = (r) => checks.filter((c) => c.result === r);
    const failed = by("fail"), pending = by("pending"), passed = by("pass");
    const summary = [failed.length && `${failed.length} failed`, pending.length && `${pending.length} running`, passed.length && `${passed.length} passed`].filter(Boolean).join(" · ");
    const row = (c, i, tone, mark) => h_flex().id(`check-${tone}-${i}`).px(6).py(3).gap(8).rounded(6).items_center()
      .hover((s) => s.bg(t.hover)).on_click(() => this.open(c.url))
      .child(div().w(12).flex_none().text_color(t[tone]).child(mark))
      .child(div().flex_1().min_w(0).truncate().text_size(14).text_color(t.foreground).child(c.name));
    return [
      this.section(t, "Checks", summary),
      ...failed.map((c, i) => row(c, i, "blocked", "✕")),
      ...pending.map((c, i) => row(c, i, "working", "•")),
      ...(this.showPassed ? passed.map((c, i) => row(c, i, "success", "✓")) : []),
      ...(passed.length ? [div().id("toggle-passed").px(6).py(3).text_size(13).text_color(t.dim).hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.showPassed = !this.showPassed; cx.notify(); })
        .child(this.showPassed ? "Hide passed checks" : `Show ${passed.length} passed checks`)] : []),
    ];
  }

  renderReviewers(t, pr) {
    const tone = { APPROVED: ["success", "approved"], CHANGES_REQUESTED: ["blocked", "changes requested"], COMMENTED: ["muted", "commented"], DISMISSED: ["dim", "dismissed"] };
    const reviews = (pr.latestReviews ?? []).map((r) => {
      const [c, word] = tone[r.state] ?? ["muted", r.state.toLowerCase()];
      return h_flex().gap(6).text_size(14).child(div().text_color(t.foreground).child(`@${r.author.login}`)).child(div().text_color(t[c] ?? t.muted).child(word));
    });
    const requested = (pr.reviewRequests ?? []).map((r) => h_flex().gap(6).text_size(14)
      .child(div().text_color(t.foreground).child(r.login ? `@${r.login}` : r.name ?? r.slug ?? "team"))
      .child(div().text_color(t.dim).child("requested")));
    const rows = [...reviews, ...requested];
    return [this.section(t, "Reviewers"), rows.length ? v_flex().px(6).gap(3).children(rows) : div().text_size(13).text_color(t.dim).child("No reviewers yet")];
  }

  renderPr(t, pr) {
    const state = pr.state === "MERGED" ? ["Merged", "accent"] : pr.state === "CLOSED" ? ["Closed", "blocked"] : pr.isDraft ? ["Draft", "unknown"] : ["Open", "success"];
    const ready = readyToMerge(pr);
    const merge = pr.state === "OPEN" && !ready ? MERGE_STATE[pr.mergeStateStatus] : null;
    const review = pr.state === "OPEN" ? REVIEW[pr.reviewDecision] : null;
    return v_flex().gap(2)
      .when(ready, (el) => el.child(h_flex().mb(10).px(10).py(8).gap(8).items_center().rounded(8)
        .border(1).border_color(t.success).text_color(t.success).text_size(14)
        .child(div().font_semibold().child("✓ Ready to merge"))
        .child(div().text_color(t.muted).child("Approved and all checks passed"))))
      .child(h_flex().id("title").gap(8).items_start().cursor_pointer().hover((s) => s.opacity(0.85)).on_click(() => this.show(pr))
        .child(div().flex_none().text_color(t.dim).child(`#${pr.number}`))
        .child(div().flex_1().min_w(0).font_semibold().text_color(t.foreground).child(pr.title)))
      .child(div().pt(4).text_size(13).text_color(t.dim).child(`${pr.headRefName} → ${pr.baseRefName} · @${pr.author.login} · updated ${age(pr.updatedAt)} ago`))
      .child(h_flex().pt(2).gap(8).text_size(13)
        .child(div().text_color(t.success).child(`+${pr.additions}`))
        .child(div().text_color(t.blocked).child(`−${pr.deletions}`))
        .child(div().text_color(t.dim).child(`${pr.changedFiles} files`)))
      .child(h_flex().pt(8).gap(5).flex_wrap()
        .child(this.pill(t, state[0], state[1]))
        .when(Boolean(review), (el) => el.child(this.pill(t, review[0], review[1])))
        .when(Boolean(merge), (el) => el.child(this.pill(t, merge[0], merge[1]))))
      .children(this.renderChecks(t, pr))
      .children(this.renderReviewers(t, pr))
      .when(pr.labels.length > 0, (el) => el.child(this.section(t, "Labels")).child(h_flex().px(6).gap(10).flex_wrap().text_size(13).text_color(t.muted)
        .children(pr.labels.map((l) => h_flex().gap(4).items_center().child(div().size(7).rounded(4).bg(`#${l.color}`)).child(l.name)))))
      .child(this.section(t, "Description"))
      .child(pr.body?.trim()
        ? div().px(14).py(12).rounded(8).border(1).border_color(t.border).bg(t.background)
          .text_size(16).line_height("25px").text_color(t.foreground)
          .child(TextView.markdown(`body-${pr.number}`, pr.body).selectable(true).on_link_click((url) => this.open(url)))
        : div().px(6).text_size(13).text_color(t.dim).child("No description"));
  }

  renderList(t, list) {
    const f = this.filter.trim().toLowerCase();
    const rows = list.filter((p) => !f || `#${p.number} ${p.title} ${p.headRefName} ${p.author.login}`.toLowerCase().includes(f));
    const row = (p) => {
      const checks = overall(p.statusCheckRollup);
      const dot = { fail: t.blocked, pending: t.working, pass: t.success }[checks];
      const review = REVIEW[p.reviewDecision];
      return v_flex().id(`pr-${p.number}`).px(8).py(6).gap(2).rounded(6).cursor_pointer()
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
    };
    return v_flex().gap(2)
      .child(h_flex().pb(8).gap(8).items_center()
        .child(Input.new(this.input).flex_1().h(30).px(8).items_center().rounded(6).border(1).border_color(t.input).bg(t.background).text_color(t.foreground).text_size(14))
        .child(div().flex_none().text_size(13).text_color(t.dim).child(rows.length === list.length ? `${list.length} open` : `${rows.length}/${list.length}`)))
      .children(rows.map(row))
      .when(rows.length === 0, (el) => el.child(div().px(8).text_size(13).text_color(t.dim).child(list.length ? "No matching pull requests" : "No open pull requests")));
  }

  render(cx) {
    // `idle` is the agent-idle status color (often gray), not a success color.
    const t = { ...theme(), success: theme().ansi2 };
    const loc = this.loc;
    const entry = loc && this.cache.get(loc.key);
    const listing = Boolean(entry?.list);
    const body = !loc ? div().text_size(13).text_color(t.dim).child("No folder for this space")
      : !entry ? div().text_size(13).text_color(t.dim).child("Looking for a pull request…")
      : entry.error ? div().text_color(t.blocked).text_size(13).child(entry.error)
      : listing ? this.renderList(t, entry.list)
      : entry.none ? v_flex().gap(4).child(div().text_size(13).text_color(t.muted).child(`No pull request for ${loc.branch ?? "this branch"}`))
          .child(div().text_size(13).text_color(t.dim).child(loc.cwd))
      : this.renderPr(t, entry.pr);
    return v_flex().id("root").size_full().min_h(0).bg(t.surface).text_size(15)
      .child(h_flex().p(10).flex_none().items_center().justify_between().border_b(1).border_color(t.border)
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().font_semibold().text_color(t.foreground).child(listing ? "Pull requests" : "Pull request"))
          .child(div().truncate().text_size(13).text_color(t.dim).child(loc ? `${loc.name}${loc.branch ? ` · ${loc.branch}` : ""}` : "")))
        .child(div().id("refresh").px(8).h(24).flex().flex_none().items_center().rounded(6).text_size(13)
          .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.refresh(cx))
          .child(this.loading ? "Refreshing…" : "Refresh")))
      .child(v_flex().id("scroll").flex_1().min_h(0).overflow_y_scrollbar().p(12).child(body));
  }
}
