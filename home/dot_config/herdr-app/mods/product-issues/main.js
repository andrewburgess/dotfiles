// Open issues for one repository from its ZenHub board, limited to the pipelines
// before `until`. Props: { repo: "owner/name" (required), until: "On Dev" }.
// Uses the ZenHub token from the `zh` CLI config and `gh` for the repo id and login.
// Clicking an issue opens it in a main-view tab (mods/github-item).

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, props, theme, home, layout, window } from "herdr";
import { openItem } from "./open-item.js";

const DEFAULT_UNTIL = "On Dev";
const ZENHUB_API = "https://api.zenhub.com/public/graphql";
const REFRESH_MS = 5 * 60 * 1000;
/** How soon a panel shown again after REFRESH_MS catches up. */
const CHECK_MS = 15 * 1000;
const PAGE = 100;
const MAX_PAGES = 20;

const WORKSPACES = `query($ghIds: [Int!]!) {
  repositoriesByGhId(ghIds: $ghIds) {
    id
    workspacesConnection(first: 50) {
      nodes { id name pipelinesConnection { nodes { id name } } }
    }
  }
}`;

const PIPELINE_ISSUES = `query($pipelineId: ID!, $repoId: ID!, $after: String) {
  searchIssuesByPipeline(pipelineId: $pipelineId, filters: { repositoryIds: [$repoId] }, first: ${PAGE}, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      number title state htmlUrl updatedAt
      estimate { value }
      labels { nodes { name color } }
      assignees { nodes { login } }
    }
  }
}`;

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
 * Reads ZH_TOKEN and ZH_WORKSPACE from the `zh` CLI config, letting the environment win as `zh` does.
 * @returns The token and optional workspace name
 */
async function zenhubConfig() {
  const script = 't=$ZH_TOKEN w=$ZH_WORKSPACE; [ -f "$1" ] && . "$1" >/dev/null 2>&1; printf "%s\\n%s" "${t:-$ZH_TOKEN}" "${w:-$ZH_WORKSPACE}"';
  const r = await exec("sh", ["-c", script, "sh", `${home()}/.config/zh/config`]);
  const [token, workspace] = r.stdout.split("\n");
  if (!token) throw new Error("No ZenHub token: set ZH_TOKEN in ~/.config/zh/config");
  return { token, workspace: workspace || null };
}

/**
 * Whether a mod's layout block is on screen: the window is visible, and neither the block nor a
 * parent is hidden or behind another child of a stack. A layout without the block counts as shown.
 * Copied in mods/space-pr/detect.js and other panels: mods can't import across folders.
 * @param mod The mod's folder name
 */
function blockShown(mod) {
  if (window()?.visible === false) return false;
  const walk = (node) => {
    if (node?.content?.mod === mod) return [node];
    for (const child of node?.children ?? []) {
      const path = walk(child);
      if (path) return [node, ...path];
    }
    return null;
  };
  const path = walk(layout());
  const shown = (stack) => { const kids = (stack.children ?? []).filter((c) => !c.hidden); return kids.find((c) => c.id === stack.active) ?? kids[0]; };
  return !path || path.every((n, i) => !n.hidden && (n.type !== "stack" || shown(n) === path[i + 1]));
}

async function gh(args) {
  const r = await exec("gh", args);
  if (r.code !== 0) throw new Error(r.stderr.trim() || `gh ${args[0]} failed`);
  return r.stdout.trim();
}

export default class ProductIssues extends View {
  init(_props, cx) {
    this.repo = props()?.repo || "";
    this.until = props()?.until || DEFAULT_UNTIL;
    this.groups = [];
    this.board = null;
    this.mineOnly = true;
    this.pipeline = null;
    this.filter = "";
    this.loading = false;
    this.error = null;
    this.input = InputState.new({ placeholder: "Filter by title, #number, label, or assignee…" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); cx.notify(); });
    this.refresh(cx);
    cx.timer.every(CHECK_MS, (cx) => {
      if (Date.now() - this.triedAt >= REFRESH_MS && blockShown("product-issues")) this.refresh(cx);
    });
  }

  async graphql(query, variables) {
    const res = await fetch(ZENHUB_API, {
      method: "POST",
      headers: { "Authorization": `Bearer ${this.board.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const body = await res.json();
    if (!res.ok || body.errors) throw new Error(body.errors?.[0]?.message ?? `ZenHub responded ${res.status}`);
    return body.data;
  }

  /** Resolves the token, login, ZenHub repo id and the pipelines to show; cached after the first success. */
  async loadBoard() {
    if (!this.repo) throw new Error("Set props.repo (owner/name) on this block");
    const { token, workspace } = await zenhubConfig();
    const [me, ghId] = await Promise.all([gh(["api", "user", "--jq", ".login"]), gh(["api", `repos/${this.repo}`, "--jq", ".id"])]);
    this.board = { token };
    const repo = (await this.graphql(WORKSPACES, { ghIds: [Number(ghId)] })).repositoriesByGhId[0];
    if (!repo) throw new Error(`${this.repo} isn't connected to ZenHub`);
    const spaces = repo.workspacesConnection.nodes;
    const ws = spaces.find((w) => workspace && w.name.toLowerCase() === workspace.toLowerCase()) ?? spaces[0];
    if (!ws) throw new Error(`No ZenHub workspace contains ${this.repo}`);
    const all = ws.pipelinesConnection.nodes;
    const cut = all.findIndex((p) => p.name.toLowerCase() === this.until.toLowerCase());
    this.board = { token, me, repoId: repo.id, workspace: ws.name, pipelines: cut >= 0 ? all.slice(0, cut) : all };
  }

  async pipelineIssues(pipeline) {
    const out = [];
    let after = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const conn = (await this.graphql(PIPELINE_ISSUES, { pipelineId: pipeline.id, repoId: this.board.repoId, after })).searchIssuesByPipeline;
      out.push(...conn.nodes.filter((i) => i && i.state === "OPEN"));
      if (!conn.pageInfo.hasNextPage || !conn.pageInfo.endCursor || conn.pageInfo.endCursor === after) break;
      after = conn.pageInfo.endCursor;
    }
    return out;
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    this.triedAt = Date.now();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (!this.board?.pipelines) await this.loadBoard();
        const lists = await Promise.all(this.board.pipelines.map((p) => this.pipelineIssues(p)));
        this.groups = this.board.pipelines.map((p, i) => ({ name: p.name, issues: lists[i] }));
        this.error = null;
        this.loadedAt = Date.now();
      } catch (e) {
        if (!this.board?.pipelines) this.board = null;
        this.error = String(e?.message ?? e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  matches(issue) {
    const logins = issue.assignees.nodes.map((a) => a.login);
    if (this.mineOnly && logins.length && !logins.includes(this.board?.me)) return false;
    const f = this.filter.trim().toLowerCase().replace(/^#/, "");
    if (!f) return true;
    return String(issue.number).startsWith(f)
      || issue.title.toLowerCase().includes(f)
      || issue.labels.nodes.some((l) => l.name.toLowerCase().includes(f))
      || logins.some((l) => l.toLowerCase().includes(f));
  }

  chip(t, id, label, on, action) {
    return div().id(id).px(9).h(26).flex().flex_none().items_center().rounded(7)
      .text_size(13).text_color(on ? t.accent_foreground : t.muted).bg(on ? t.accent : t.raised)
      .hover((s) => s.bg(on ? t.accent : t.hover))
      .on_click((_e, cx) => { action(); cx.notify(); })
      .child(label);
  }

  renderIssue(t, issue) {
    const logins = issue.assignees.nodes.map((a) => a.login);
    const points = issue.estimate?.value;
    return v_flex().id(`issue-${issue.number}`).px(8).py(6).gap(4).rounded(7).flex_none()
      .hover((s) => s.bg(t.hover))
      .on_click(() => openItem({ kind: "issue", repo: this.repo, number: issue.number }))
      .child(h_flex().gap(8).items_start()
        .child(div().flex_none().w(56).whitespace_nowrap().text_color(t.dim).child(`#${issue.number}`))
        .child(div().flex_1().min_w(0).text_color(t.foreground).child(issue.title))
        .child(div().flex_none().text_size(13).text_color(t.dim).child(age(issue.updatedAt))))
      .child(h_flex().pl(64).gap(10).flex_wrap().text_size(13).text_color(t.muted)
        .child(div().text_color(logins.length ? t.muted : t.accent).child(logins.length ? "@" + logins.join(", @") : "unassigned"))
        .when(points != null, (row) => row.child(div().text_color(t.dim).child(`${points} pts`)))
        .children(issue.labels.nodes.map((l) => h_flex().gap(4).items_center()
          .child(div().size(7).rounded(4).bg(`#${l.color}`))
          .child(l.name))));
  }

  render(cx) {
    const t = theme();
    const groups = this.groups
      .filter((g) => !this.pipeline || g.name === this.pipeline)
      .map((g) => ({ name: g.name, issues: g.issues.filter((i) => this.matches(i)) }));
    const shown = groups.reduce((n, g) => n + g.issues.length, 0);
    const status = this.error ? this.error
      : !this.loadedAt ? "Loading from ZenHub…"
      : `${shown} issues${this.mineOnly ? " assigned to you or unassigned" : ""} · updated ${age(new Date(this.loadedAt).toISOString())} ago`;
    return v_flex().id("root").size_full().min_h(0).bg(t.surface).text_size(15)
      .child(v_flex().p(10).gap(8).flex_none().border_b(1).border_color(t.border)
        .child(h_flex().items_center().justify_between()
          .child(h_flex().gap(6).items_center()
            .child(div().font_semibold().text_color(t.foreground).child("Issues"))
            .child(div().text_size(13).text_color(t.dim).child(this.repo)))
          .child(div().id("refresh").px(8).h(24).flex().items_center().rounded(6).text_size(13)
            .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.refresh(cx))
            .child(this.loading ? "Refreshing…" : "Refresh")))
        .child(h_flex().gap(5)
          .child(this.chip(t, "scope-mine", "Mine + unassigned", this.mineOnly, () => { this.mineOnly = true; }))
          .child(this.chip(t, "scope-all", "Everyone", !this.mineOnly, () => { this.mineOnly = false; })))
        .child(h_flex().gap(5).flex_wrap()
          .child(this.chip(t, "pipe-all", "All pipelines", !this.pipeline, () => { this.pipeline = null; }))
          .children(this.groups.map((g, i) => this.chip(t, `pipe-${i}`, g.name, this.pipeline === g.name,
            () => { this.pipeline = this.pipeline === g.name ? null : g.name; }))))
        .child(Input.new(this.input).h(32).flex_none().px(10).rounded(8).border_1().border_color(t.input)
          .bg(t.background).text_size(14).text_color(t.foreground))
        .child(div().text_size(13).text_color(this.error ? t.blocked : t.dim).child(status)))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().px(6).py(6).gap(2)
        .children(groups.filter((g) => g.issues.length > 0).map((g) => v_flex().flex_none().gap(1)
          .child(h_flex().px(8).pt(6).pb(2).gap(6).items_center()
            .child(div().text_size(13).font_semibold().text_color(t.muted).child(g.name))
            .child(div().text_size(13).text_color(t.dim).child(String(g.issues.length))))
          .children(g.issues.map((i) => this.renderIssue(t, i)))))
        .when(Boolean(this.loadedAt) && !this.error && shown === 0,
          (el) => el.child(div().p(10).text_size(13).text_color(t.dim).child("No matching issues"))));
  }
}
