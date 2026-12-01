// One GitHub issue or pull request in a main-view tab, laid out like VS Code's GitHub view:
// a header, the description and timeline, the checks, and a sidebar of reviewers, assignees
// and labels. Props: { kind: "pr" | "issue", repo: "owner/name", number, cwd?, on? };
// `cwd` and `on` name a checkout of the repository, which Checkout needs.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, TextView, Avatar, AvatarImage, AvatarFallback } from "gpui-base";
import { exec, props, theme, settings, window, notify, openOverlay, appHome, focused, shared, run, spaces } from "herdr";
import { openItem, parseItemUrl, TABS } from "./open.js";
import { checkoutPr } from "./checkout.js";

// GitHub's GraphQL budget is 5,000 points an hour and this query costs a few, so a handful
// of open tabs refreshing this often stays far below it.
const REFRESH_MS = 2 * 60 * 1000;
const AVATARS = "data/github-item-avatars";
// Avatars change rarely; a week-old copy is fetched again.
const AVATAR_DAYS = 7;
const IMAGES = "data/github-item-images";
// Cached images unused this long are deleted; attachments never change, so one needed again is
// just downloaded again.
const IMAGE_DAYS = 7;
// Widest an embedded image shows (logical px) when its Markdown gives no width.
const IMAGE_MAX = 720;
/** `<img … src="…">` (match 1) or `![alt](url)` (match 2) in a comment body. */
const IMAGE_RE = /<img\b[^>]*?\bsrc=["']([^"']+)["'][^>]*>|!\[[^\]]*\]\(\s*<?(https?:\/\/[^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/gi;
// Below this width (logical px) the sidebar goes under the timeline.
const NARROW = 860;
// Widest the content gets (logical px): leaves the timeline about 900 px, roughly 110
// characters of body text, beside the 280 px sidebar; wider lines get hard to follow.
const MAX_WIDTH = 1220;
// Repositories whose issues can be handed to the wrangle dialog.
const WRANGLE_REPOS = new Set(["popularlab/product"]);

const EVENTS = `fragment Events on Node {
  __typename
  ... on IssueComment { ...Common url }
  ... on PullRequestCommit { commit { abbreviatedOid messageHeadline committedDate url authors(first: 1) { nodes { user { ...Who } name } } signature { isValid } statusCheckRollup { state } } }
  ... on PullRequestReview { ...Common url state comments { totalCount } }
  ... on ReviewRequestedEvent { actor { ...Who } createdAt requestedReviewer { __typename ... on User { login } ... on Team { name } } }
  ... on AssignedEvent { actor { ...Who } createdAt assignee { __typename ... on User { login } } }
  ... on UnassignedEvent { actor { ...Who } createdAt assignee { __typename ... on User { login } } }
  ... on LabeledEvent { actor { ...Who } createdAt label { name color } }
  ... on UnlabeledEvent { actor { ...Who } createdAt label { name color } }
  ... on MergedEvent { actor { ...Who } createdAt commit { abbreviatedOid } mergeRefName }
  ... on ClosedEvent { actor { ...Who } createdAt stateReason }
  ... on ReopenedEvent { actor { ...Who } createdAt }
  ... on HeadRefForcePushedEvent { actor { ...Who } createdAt beforeCommit { abbreviatedOid } afterCommit { abbreviatedOid } }
  ... on ReadyForReviewEvent { actor { ...Who } createdAt }
  ... on ConvertToDraftEvent { actor { ...Who } createdAt }
  ... on CrossReferencedEvent { actor { ...Who } createdAt source { __typename ... on Issue { number title url repository { nameWithOwner } } ... on PullRequest { number title url repository { nameWithOwner } } } }
  ... on RenamedTitleEvent { actor { ...Who } createdAt previousTitle currentTitle }
}`;

const QUERY = `fragment Who on Actor { login avatarUrl(size: 64) }
fragment Common on Comment { author { ...Who } body createdAt }
${EVENTS}
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue {
        number title url state stateReason createdAt updatedAt ...Common
        assignees(first: 20) { nodes { ...Who } }
        labels(first: 30) { nodes { name color } }
        milestone { title }
        timelineItems(first: 100, itemTypes: [ISSUE_COMMENT, ASSIGNED_EVENT, UNASSIGNED_EVENT, LABELED_EVENT, UNLABELED_EVENT, CLOSED_EVENT, REOPENED_EVENT, CROSS_REFERENCED_EVENT, RENAMED_TITLE_EVENT]) {
          pageInfo { hasNextPage } nodes { ...Events }
        }
      }
      ... on PullRequest {
        number title url state isDraft createdAt updatedAt ...Common
        baseRefName headRefName headRefOid isCrossRepository headRepositoryOwner { login }
        reviewDecision mergeStateStatus additions deletions changedFiles
        assignees(first: 20) { nodes { ...Who } }
        labels(first: 30) { nodes { name color } }
        milestone { title }
        reviewRequests(first: 30) { nodes { requestedReviewer { __typename ... on User { login avatarUrl(size: 64) } ... on Team { name slug avatarUrl(size: 64) } } } }
        latestOpinionatedReviews(first: 30) { nodes { state author { ...Who } } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { nodes {
          __typename
          ... on CheckRun { name status conclusion detailsUrl startedAt checkSuite { workflowRun { workflow { name } } } }
          ... on StatusContext { context state targetUrl createdAt }
        } } } } } }
        timelineItems(first: 100, itemTypes: [PULL_REQUEST_COMMIT, ISSUE_COMMENT, PULL_REQUEST_REVIEW, REVIEW_REQUESTED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT, LABELED_EVENT, UNLABELED_EVENT, MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, CROSS_REFERENCED_EVENT, RENAMED_TITLE_EVENT]) {
          pageInfo { hasNextPage } nodes { ...Events }
        }
      }
    }
  }
}`;

// Downloads missing or stale avatars; prints the cache's file names when done.
const FETCH_AVATARS = `dir="$1"; days="$2"; shift 2; mkdir -p "$dir"
while [ $# -ge 2 ]; do
  key="$1" url="$2"; shift 2
  [ -n "$(find "$dir" -name "$key.*" -mtime -"$days" 2>/dev/null | head -1)" ] && continue
  tmp="$dir/.$key.tmp"
  if curl -sfL --max-time 10 "$url" -o "$tmp"; then
    case "$(file -b --mime-type "$tmp")" in image/png) ext=png ;; image/jpeg) ext=jpg ;; image/gif) ext=gif ;; *) ext= ;; esac
    if [ -n "$ext" ]; then rm -f "$dir/$key".*; mv "$tmp" "$dir/$key.$ext"; fi
  fi
  rm -f "$tmp"
done
ls "$dir"`;

// Prunes images unused for $2 days (when given), then downloads embedded images not cached yet,
// touching cached ones so pruning keeps them; prints the cache's file names when done. Private
// repositories' attachments need the gh token, so github.com gets it; curl drops the header on
// the redirect to GitHub's storage host.
const FETCH_IMAGES = `dir="$1" days="$2"; shift 2; mkdir -p "$dir"; tok=""
[ -n "$days" ] && find "$dir" -type f -mtime +"$days" -delete
while [ $# -ge 2 ]; do
  key="$1" url="$2"; shift 2
  hit=$(ls "$dir/$key".* 2>/dev/null | head -1)
  if [ -n "$hit" ]; then touch "$hit"; continue; fi
  tmp="$dir/.$key.tmp"
  case "$url" in
    https://github.com/*)
      [ -n "$tok" ] || tok=$(gh auth token 2>/dev/null)
      curl -sfL --max-time 30 -H "Authorization: token $tok" "$url" -o "$tmp" ;;
    *) curl -sfL --max-time 30 "$url" -o "$tmp" ;;
  esac
  if [ $? -eq 0 ]; then
    case "$(file -b --mime-type "$tmp")" in image/png) ext=png ;; image/jpeg) ext=jpg ;; image/gif) ext=gif ;; image/webp) ext=webp ;; *) ext= ;; esac
    [ -n "$ext" ] && mv "$tmp" "$dir/$key.$ext"
  fi
  rm -f "$tmp"
done
ls "$dir"`;

const MERGE_STATE = {
  BLOCKED: "Merging is blocked",
  BEHIND: "This branch is behind its base branch",
  DIRTY: "This branch has conflicts that must be resolved",
  UNSTABLE: "Some checks are not passing",
  UNKNOWN: "Checking mergeability…",
};
const REVIEW = {
  APPROVED: "Changes approved",
  CHANGES_REQUESTED: "Changes requested",
  REVIEW_REQUIRED: "Review required",
};

// Avatar cache key to its path under the app folder; module-wide, so every tab shares it.
const avatarFiles = new Map();
// Embedded image cache key to its path under the app folder, the keys already fetched (or
// failed) this session, so a broken image isn't retried on every refresh, and those in flight.
const imageFiles = new Map();
const imageTried = new Set();
const imagePending = new Set();
// The cache is pruned on the first fetch after the module loads, before anything is read from it.
let imagesPruned = false;

/**
 * Cache file name for an image URL: two 32-bit FNV-1a hashes, hex.
 * @param url Image URL from a comment body
 */
function imageKey(url) {
  const fnv = (seed) => {
    let h = seed;
    for (let i = 0; i < url.length; i++) h = Math.imul(h ^ url.charCodeAt(i), 16777619);
    return (h >>> 0).toString(16).padStart(8, "0");
  };
  return fnv(2166136261) + fnv(0x811c9dc5 ^ 0x5bd1e995);
}

/** Every image URL embedded in a Markdown body. */
const imageUrls = (text) => [...String(text ?? "").matchAll(IMAGE_RE)].map((m) => m[1] ?? m[2]).filter((u) => /^https?:\/\//.test(u));

/**
 * How long ago an ISO timestamp was, in GitHub's words ("3 hours ago").
 * @param iso ISO 8601 timestamp
 */
function ago(iso) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  for (const [size, unit] of [[31536000, "year"], [2592000, "month"], [604800, "week"], [86400, "day"], [3600, "hour"], [60, "minute"]]) {
    if (s >= size) { const n = Math.floor(s / size); return `${n} ${unit}${n === 1 ? "" : "s"} ago`; }
  }
  return "just now";
}

/** Escapes text placed into Markdown. */
const md = (s) => String(s ?? "").replace(/[\\`*_[\]<>#|~]/g, "\\$&");

/** "a", "a and b", "a, b, and c". */
function joined(items) {
  if (items.length < 3) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

const avatarKey = (who) => who?.login ?? (who?.slug ? `team-${who.slug}` : null);

/**
 * Collapses a check run or commit status into one shape. A rerun's superseded runs are dropped
 * by `latest` first, as `gh pr checks` does.
 * @returns `{ name, url, result: "pass" | "fail" | "pending", skipped }`
 */
function check(c) {
  if (c.__typename === "StatusContext") {
    const result = c.state === "SUCCESS" ? "pass" : c.state === "FAILURE" || c.state === "ERROR" ? "fail" : "pending";
    return { name: c.context, url: c.targetUrl, result, skipped: false };
  }
  const done = c.status === "COMPLETED";
  const ok = ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion);
  const workflow = c.checkSuite?.workflowRun?.workflow?.name;
  return { name: workflow ? `${workflow} / ${c.name}` : c.name, url: c.detailsUrl, result: !done ? "pending" : ok ? "pass" : "fail", skipped: c.conclusion === "SKIPPED" };
}

function latest(contexts) {
  const key = (c) => c.__typename === "StatusContext" ? `s|${c.context}` : `r|${c.checkSuite?.workflowRun?.workflow?.name}|${c.name}`;
  const at = (c) => c.startedAt ?? c.createdAt ?? "";
  const newest = new Map();
  for (const c of contexts ?? []) {
    const prev = newest.get(key(c));
    if (!prev || at(c) > at(prev)) newest.set(key(c), c);
  }
  return [...newest.values()];
}

/**
 * Turns timeline nodes into rows, merging runs of the same person's review requests,
 * label changes and assignments made together, as GitHub does.
 */
function timelineRows(nodes) {
  const rows = [];
  const MERGE_MS = 2 * 60 * 1000;
  for (const n of nodes ?? []) {
    if (!n?.__typename) continue;
    const prev = rows.at(-1);
    const near = prev && prev.actor?.login === n.actor?.login && Math.abs(Date.parse(n.createdAt) - Date.parse(prev.at)) < MERGE_MS;
    const add = (type, value) => {
      if (near && prev.type === type) { prev.values.push(value); return; }
      rows.push({ type, actor: n.actor, at: n.createdAt, values: [value] });
    };
    switch (n.__typename) {
      case "ReviewRequestedEvent": add("requested", n.requestedReviewer?.login ?? n.requestedReviewer?.name ?? "someone"); break;
      case "LabeledEvent": add("labeled", n.label); break;
      case "UnlabeledEvent": add("unlabeled", n.label); break;
      case "AssignedEvent": add("assigned", n.assignee?.login ?? "someone"); break;
      case "UnassignedEvent": add("unassigned", n.assignee?.login ?? "someone"); break;
      case "PullRequestCommit": rows.push({ type: "commit", commit: n.commit, at: n.commit.committedDate }); break;
      case "IssueComment": rows.push({ type: "comment", node: n, at: n.createdAt }); break;
      case "PullRequestReview": rows.push({ type: "review", node: n, at: n.createdAt }); break;
      default: rows.push({ type: n.__typename, node: n, actor: n.actor, at: n.createdAt });
    }
  }
  return rows;
}

export default class GithubItem extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.item = { kind: p.kind === "issue" ? "issue" : "pr", repo: p.repo ?? "", number: Number(p.number), cwd: p.cwd ?? null, on: p.on ?? null };
    this.data = null;
    this.error = null;
    this.loading = false;
    this.showChecks = false;
    this.checkingOut = false;
    this.width = null;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => { if (window()?.active !== false) this.refresh(cx); });
  }

  refresh(cx) {
    if (this.loading) return;
    const [owner, name] = this.item.repo.split("/");
    if (!owner || !name || !this.item.number) { this.error = "This tab doesn't name an issue or pull request"; return; }
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("gh", ["api", "graphql", "-f", `query=${QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${this.item.number}`], { timeout: 30000 });
        const body = r.stdout.trim() ? JSON.parse(r.stdout) : null;
        if (r.code !== 0 || body?.errors) throw new Error(body?.errors?.[0]?.message ?? (r.stderr.trim() || `gh exited ${r.code}`));
        const data = body?.data?.repository?.issueOrPullRequest;
        if (!data) throw new Error(`#${this.item.number} wasn't found in ${this.item.repo}`);
        this.data = data;
        this.error = null;
        this.loadAvatars(data, cx);
        this.loadImages(data, cx);
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  /** Fetches the avatars this item shows into the app folder, where `AvatarImage` can read them. */
  loadAvatars(data, cx) {
    const wanted = new Map();
    const want = (who) => { const k = avatarKey(who); if (k && who.avatarUrl && /^[A-Za-z0-9_.-]+$/.test(k)) wanted.set(k, who.avatarUrl); };
    want(data.author);
    for (const a of data.assignees?.nodes ?? []) want(a);
    for (const r of data.reviewRequests?.nodes ?? []) want(r.requestedReviewer);
    for (const r of data.latestOpinionatedReviews?.nodes ?? []) want(r.author);
    for (const n of data.timelineItems?.nodes ?? []) { want(n.actor); want(n.author); want(n.commit?.authors?.nodes?.[0]?.user); }
    const missing = [...wanted].filter(([k]) => !avatarFiles.has(k));
    if (!missing.length) return;
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", FETCH_AVATARS, "avatars", `${appHome()}/${AVATARS}`, String(AVATAR_DAYS), ...missing.flat()], { timeout: 60000 }).catch(() => null);
      for (const file of r?.stdout.split("\n") ?? []) {
        const m = /^([^.][^/]*)\.(png|jpg|gif)$/.exec(file.trim());
        if (m) avatarFiles.set(m[1], `${AVATARS}/${file.trim()}`);
      }
      cx.notify();
    });
  }

  /** Fetches images embedded in the description and comments into the app folder, where `image()` can read them. */
  loadImages(data, cx) {
    const urls = [data.body, ...(data.timelineItems?.nodes ?? []).map((n) => n?.body)].flatMap(imageUrls);
    const missing = [...new Map(urls.map((u) => [imageKey(u), u]))].filter(([k]) => !imageFiles.has(k) && !imageTried.has(k));
    if (!missing.length && imagesPruned) return;
    const prune = imagesPruned ? "" : String(IMAGE_DAYS);
    imagesPruned = true;
    for (const [k] of missing) { imageTried.add(k); imagePending.add(k); }
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", FETCH_IMAGES, "images", `${appHome()}/${IMAGES}`, prune, ...missing.flat()], { timeout: 120000 }).catch(() => null);
      for (const file of r?.stdout.split("\n") ?? []) {
        const m = /^([0-9a-f]{16})\.(png|jpg|gif|webp)$/.exec(file.trim());
        if (m) imageFiles.set(m[1], `${IMAGES}/${file.trim()}`);
      }
      for (const [k] of missing) imagePending.delete(k);
      cx.notify();
    });
  }

  /** Opens other issues and PRs in their own tab; this item's own links go to the browser. */
  link(url) {
    const target = parseItemUrl(url);
    const self = target && target.kind === this.item.kind && target.number === this.item.number
      && target.repo.toLowerCase() === this.item.repo.toLowerCase();
    if (target && !self) openItem(target);
    else if (url) exec("open", [url]).catch((e) => notify({ title: "Couldn't open link", body: String(e), level: "error" }));
  }

  /** Checks the PR out into its worktree space, then moves this tab there when it was in another space. */
  checkout(cx) {
    const pr = this.data;
    if (!pr || this.checkingOut || !this.item.cwd) return;
    // Mods can't ask which tab they're in; the click focused this one, which TABS confirms.
    const f = focused(), mine = (shared(TABS) ?? {})[f?.tab];
    const here = mine?.kind === this.item.kind && mine.repo === this.item.repo && mine.number === this.item.number ? f : null;
    this.checkingOut = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const to = await checkoutPr(pr, { cwd: this.item.cwd, on: this.item.on });
        if (here && to.space !== here.space) {
          await openItem({ ...this.item, cwd: to.path, space: to.space });
          // openItem reports its own failures; keep this tab unless the item now shows elsewhere.
          const left = new Set(spaces().find((s) => s.id === here.space)?.tabs.map((t) => t.id) ?? [here.tab]);
          const moved = Object.entries(shared(TABS) ?? {}).some(([id, v]) => !left.has(id)
            && v.kind === this.item.kind && v.repo === this.item.repo && v.number === this.item.number);
          // Closing this tab ends this view, so nothing may follow it.
          if (moved) return run("tab.close", { id: here.tab });
        }
      } catch (e) {
        notify({ title: `Couldn't check out #${pr.number}`, body: String(e?.message ?? e), level: "error" });
      }
      this.checkingOut = false;
      cx.notify();
    });
  }

  // #region Pieces

  colors() {
    const t = theme();
    return { ...t, green: t.ansi2, red: t.ansi1, purple: t.ansi5, amber: t.ansi3, blue: t.ansi4, mono: settings().font_family ?? "JetBrains Mono" };
  }

  avatar(t, who, size = 20) {
    const key = avatarKey(who), path = key && avatarFiles.get(key);
    const letter = (who?.login ?? who?.name ?? "?")[0]?.toUpperCase() ?? "?";
    return Avatar.new().size(size).flex_none().rounded_full().overflow_hidden().bg(t.raised)
      .when(Boolean(path), (el) => el.image(AvatarImage.new(path).size_full().rounded_full()))
      .fallback(AvatarFallback.new().size_full().flex().items_center().justify_center()
        .text_size(Math.round(size * 0.5)).font_semibold().text_color(t.muted).child(letter));
  }

  markdown(t, id, text, size = 14) {
    return div().w_full().min_w(0).text_size(size).line_height(`${Math.round(size * 1.6)}px`).text_color(t.foreground)
      .child(TextView.markdown(id, text).selectable(true).on_link_click((url) => this.link(url)));
  }

  /** A comment body: Markdown with its images drawn natively, since TextView doesn't render images. */
  body(t, id, text) {
    const matches = [...text.matchAll(IMAGE_RE)];
    if (!matches.length) return this.markdown(t, id, text);
    const parts = [];
    let at = 0;
    matches.forEach((m, n) => {
      const before = text.slice(at, m.index);
      if (before.trim()) parts.push(this.markdown(t, `${id}-${n}`, before));
      at = m.index + m[0].length;
      const url = m[1] ?? m[2];
      const width = Number(/\bwidth=["']?(\d+)/i.exec(m[0])?.[1]) || IMAGE_MAX;
      const key = imageKey(url), path = imageFiles.get(key);
      const failed = !path && imageTried.has(key) && !imagePending.has(key);
      parts.push(path
        ? div().id(`${id}-img${n}`).flex_none().cursor_pointer().on_click(() => exec("open", [`${appHome()}/${path}`]))
          .child(image(path).max_w(width))
        : div().id(`${id}-img${n}`).flex_none().text_size(13).text_color(t.dim)
          .when(failed, (el) => el.cursor_pointer().text_color(t.blue).on_click(() => this.link(url)))
          .child(failed ? "Image couldn't load · open in browser" : "Loading image…"));
    });
    const rest = text.slice(at);
    if (rest.trim()) parts.push(this.markdown(t, `${id}-end`, rest));
    return v_flex().w_full().min_w(0).gap(8).children(parts);
  }

  button(t, id, label, action, { primary = false, icon = null, disabled = false } = {}) {
    return h_flex().id(id).h(32).px(14).gap(7).flex_none().items_center().rounded(6).text_size(13.5).font_medium()
      .border(1).border_color(primary ? t.blue : t.border).bg(primary ? t.blue : t.background)
      .text_color(primary ? "#ffffff" : t.foreground)
      .when(disabled, (el) => el.opacity(0.6))
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => action(cx)))
      .when(Boolean(icon), (el) => el.child(svg(`mods/github-item/${icon}.svg`).size(14)))
      .child(label);
  }

  iconButton(t, id, icon, tip, action) {
    return div().id(id).size(28).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => action(cx)).child(svg(`mods/github-item/${icon}.svg`).size(16));
  }

  chip(t, text) {
    return div().px(7).h(24).flex().flex_none().items_center().rounded(6).bg(t.raised).border(1).border_color(t.border)
      .font_family(t.mono).text_size(12.5).text_color(t.muted).child(text);
  }

  statePill(t, d) {
    const pr = d.__typename === "PullRequest";
    const [label, color, icon] = pr
      ? d.state === "MERGED" ? ["Merged", t.purple, "merged"] : d.state === "CLOSED" ? ["Closed", t.red, "pr-closed"] : d.isDraft ? ["Draft", t.dim, "draft"] : ["Open", t.green, "pr"]
      : d.state === "OPEN" ? ["Open", t.green, "issue"] : d.stateReason === "NOT_PLANNED" ? ["Closed", t.dim, "x"] : ["Closed", t.purple, "check"];
    return h_flex().h(32).px(14).gap(6).flex_none().items_center().rounded_full().bg(color).text_color("#ffffff").font_semibold().text_size(14)
      .child(svg(`mods/github-item/${icon}.svg`).size(16)).child(label);
  }

  /** A card with a person's header line ("x commented 3 hours ago") over Markdown. */
  card(t, id, who, verb, at, body, { url = null, mark = null } = {}) {
    return v_flex().flex_none().rounded(8).border(1).border_color(t.border).overflow_hidden()
      .child(h_flex().px(14).h(42).gap(8).items_center().bg(t.raised).when(Boolean(body?.trim()), (el) => el.border_b(1).border_color(t.border))
        .child(this.avatar(t, who, 22))
        .child(div().font_semibold().text_color(t.foreground).child(who?.login ?? "ghost"))
        .when(Boolean(mark), (el) => el.child(mark))
        .child(div().text_color(t.muted).child(verb))
        .child(div().id(`${id}-at`).text_color(t.dim).when(Boolean(url), (el) => el.cursor_pointer().hover((s) => s.text_color(t.blue)).on_click(() => this.link(url))).child(ago(at))))
      .when(Boolean(body?.trim()), (el) => el.child(div().px(16).py(12).child(this.body(t, `${id}-body`, body))));
  }

  /** A one-line timeline entry: avatar, a Markdown sentence, and when. */
  eventRow(t, id, who, sentence, at, icon = null) {
    return h_flex().id(id).flex_none().px(14).py(6).gap(10).items_center()
      .when(Boolean(icon), (el) => el.child(svg(`mods/github-item/${icon}.svg`).size(14).flex_none().text_color(t.dim)))
      .child(this.avatar(t, who, 20))
      .child(div().flex_1().min_w(0).child(this.markdown(t, `${id}-text`, sentence, 13.5)))
      .child(div().flex_none().text_size(13).text_color(t.dim).child(ago(at)));
  }

  // #endregion

  // #region Timeline

  commitRow(t, i, c) {
    const author = c.authors?.nodes?.[0];
    const state = c.statusCheckRollup?.state;
    const mark = state === "SUCCESS" ? ["check", t.green] : state === "FAILURE" || state === "ERROR" ? ["x", t.red] : state ? ["circle-dot", t.amber] : null;
    return h_flex().id(`commit-${i}`).flex_none().px(14).py(6).gap(10).items_center()
      .child(svg("mods/github-item/commit.svg").size(14).flex_none().text_color(t.dim))
      .child(this.avatar(t, author?.user ?? { login: author?.name }, 20))
      .child(div().id(`commit-${i}-msg`).flex_1().min_w(0).truncate().text_color(t.blue).cursor_pointer().hover((s) => s.opacity(0.8))
        .on_click(() => this.link(c.url)).child(c.messageHeadline))
      .when(Boolean(mark), (el) => el.child(svg(`mods/github-item/${mark[0]}.svg`).size(15).flex_none().text_color(mark[1])))
      .when(Boolean(c.signature?.isValid), (el) => el.child(div().px(7).h(20).flex().flex_none().items_center().rounded_full()
        .border(1).border_color(t.green).text_size(12).text_color(t.green).child("Verified")))
      .child(div().flex_none().font_family(t.mono).text_size(12.5).text_color(t.blue).child(c.abbreviatedOid))
      .child(div().flex_none().w(96).text_right().text_size(13).text_color(t.dim).child(ago(c.committedDate)));
  }

  timeline(t, d) {
    const who = (a) => `**${md(a?.login ?? "ghost")}**`;
    const names = (values) => joined(values.map((v) => `**${md(v)}**`));
    const labels = (values) => joined(values.map((l) => `\`${String(l?.name ?? "").replaceAll("`", "'")}\``));
    return timelineRows(d.timelineItems?.nodes).map((row, i) => {
      const id = `tl-${i}`, n = row.node;
      switch (row.type) {
        case "commit": return this.commitRow(t, i, row.commit);
        case "comment": return this.card(t, id, n.author, "commented", n.createdAt, n.body, { url: n.url });
        case "review": {
          const [verb, mark] = n.state === "APPROVED" ? ["approved these changes", ["check", t.green]]
            : n.state === "CHANGES_REQUESTED" ? ["requested changes", ["file-diff", t.red]]
            : n.state === "DISMISSED" ? ["reviewed (dismissed)", null]
            : ["reviewed", ["eye", t.dim]];
          const extra = n.comments?.totalCount ? `${n.body?.trim() ? `${n.body}\n\n` : ""}_${n.comments.totalCount} review comment${n.comments.totalCount === 1 ? "" : "s"} on GitHub_` : n.body;
          return this.card(t, id, n.author, verb, n.createdAt, extra, { url: n.url, mark: mark && svg(`mods/github-item/${mark[0]}.svg`).size(15).text_color(mark[1]) });
        }
        case "requested": return this.eventRow(t, id, row.actor, `${who(row.actor)} requested review${row.values.length === 1 ? "" : "s"} from ${names(row.values)}`, row.at, "eye");
        case "labeled": return this.eventRow(t, id, row.actor, `${who(row.actor)} added ${labels(row.values)}`, row.at);
        case "unlabeled": return this.eventRow(t, id, row.actor, `${who(row.actor)} removed ${labels(row.values)}`, row.at);
        case "assigned": return this.eventRow(t, id, row.actor, row.values.length === 1 && row.values[0] === row.actor?.login
          ? `${who(row.actor)} self-assigned this` : `${who(row.actor)} assigned ${names(row.values)}`, row.at);
        case "unassigned": return this.eventRow(t, id, row.actor, `${who(row.actor)} unassigned ${names(row.values)}`, row.at);
        case "MergedEvent": return this.eventRow(t, id, row.actor, `${who(row.actor)} merged commit \`${n.commit?.abbreviatedOid ?? ""}\` into \`${md(n.mergeRefName)}\``, row.at, "merged");
        case "ClosedEvent": return this.eventRow(t, id, row.actor, `${who(row.actor)} closed this${n.stateReason === "COMPLETED" ? " as completed" : n.stateReason === "NOT_PLANNED" ? " as not planned" : ""}`, row.at, "x");
        case "ReopenedEvent": return this.eventRow(t, id, row.actor, `${who(row.actor)} reopened this`, row.at);
        case "HeadRefForcePushedEvent": return this.eventRow(t, id, row.actor, `${who(row.actor)} force-pushed from \`${n.beforeCommit?.abbreviatedOid ?? "?"}\` to \`${n.afterCommit?.abbreviatedOid ?? "?"}\``, row.at, "git-branch");
        case "ReadyForReviewEvent": return this.eventRow(t, id, row.actor, `${who(row.actor)} marked this ready for review`, row.at, "eye");
        case "ConvertToDraftEvent": return this.eventRow(t, id, row.actor, `${who(row.actor)} converted this to a draft`, row.at, "draft");
        case "RenamedTitleEvent": return this.eventRow(t, id, row.actor, `${who(row.actor)} changed the title ~~${md(n.previousTitle)}~~ ${md(n.currentTitle)}`, row.at);
        case "CrossReferencedEvent": {
          const s = n.source ?? {}, same = s.repository?.nameWithOwner === this.item.repo;
          const ref = `[${same ? "" : md(s.repository?.nameWithOwner ?? "")}#${s.number}](${s.url})`;
          return this.eventRow(t, id, row.actor, `${who(row.actor)} mentioned this in ${ref} ${md(s.title ?? "")}`, row.at, s.__typename === "PullRequest" ? "pr" : "issue");
        }
        default: return div();
      }
    });
  }

  checks(t, d) {
    const runs = latest(d.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes).map(check);
    const count = (f) => runs.filter(f).length;
    const failed = count((c) => c.result === "fail"), pending = count((c) => c.result === "pending");
    const skipped = count((c) => c.skipped), passed = count((c) => c.result === "pass") - skipped;
    const plural = (n, word) => `${n} ${word} check${n === 1 ? "" : "s"}`;
    const summary = runs.length
      ? joined([failed && plural(failed, "failing"), pending && plural(pending, "pending"), passed && plural(passed, "successful"), skipped && plural(skipped, "skipped")].filter(Boolean))
      : "No checks reported";
    const [icon, color] = failed ? ["x", t.red] : pending ? ["circle-dot", t.amber] : ["check", t.green];
    const order = { fail: 0, pending: 1, pass: 2 };
    const sorted = [...runs].sort((a, b) => order[a.result] - order[b.result] || a.name.localeCompare(b.name));
    const ready = d.state === "OPEN" && !d.isDraft && d.reviewDecision === "APPROVED" && !failed && !pending && !["DIRTY", "BLOCKED"].includes(d.mergeStateStatus);
    const mergeNote = d.state !== "OPEN" ? null
      : ready ? ["check", t.green, "Approved and ready to merge"]
      : d.isDraft ? ["draft", t.dim, "This pull request is still a draft"]
      : MERGE_STATE[d.mergeStateStatus] && d.mergeStateStatus !== "BLOCKED" ? ["x", d.mergeStateStatus === "UNKNOWN" ? t.dim : t.red, MERGE_STATE[d.mergeStateStatus]]
      : REVIEW[d.reviewDecision] ? [d.reviewDecision === "CHANGES_REQUESTED" ? "file-diff" : "eye", d.reviewDecision === "CHANGES_REQUESTED" ? t.red : t.amber, REVIEW[d.reviewDecision]]
      : null;
    return v_flex().flex_none().rounded(8).border(1).border_color(t.border).overflow_hidden()
      .child(h_flex().id("checks-head").px(14).h(46).gap(10).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.showChecks = !this.showChecks; cx.notify(); })
        .child(svg(`mods/github-item/${icon}.svg`).size(17).flex_none().text_color(runs.length ? color : t.dim))
        .child(div().flex_1().min_w(0).truncate().child(summary))
        .when(runs.length > 0, (el) => el.child(svg(`mods/github-item/chevron-${this.showChecks ? "down" : "right"}.svg`).size(15).flex_none().text_color(t.dim))))
      .when(this.showChecks, (el) => el.child(v_flex().py(4).border_t(1).border_color(t.border).children(sorted.map((c, i) => {
        const [ic, col] = c.result === "fail" ? ["x", t.red] : c.result === "pending" ? ["circle-dot", t.amber] : c.skipped ? ["chevron-right", t.dim] : ["check", t.green];
        return h_flex().id(`check-${i}`).px(14).h(30).gap(10).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(() => this.link(c.url))
          .child(svg(`mods/github-item/${ic}.svg`).size(14).flex_none().text_color(col))
          .child(div().flex_1().min_w(0).truncate().text_size(13.5).text_color(c.skipped ? t.dim : t.foreground).child(c.name))
          .when(c.skipped, (row) => row.child(div().flex_none().text_size(12).text_color(t.dim).child("skipped")));
      }))))
      .when(Boolean(mergeNote), (el) => el.child(h_flex().px(14).h(46).gap(10).items_center().border_t(1).border_color(t.border)
        .child(svg(`mods/github-item/${mergeNote[0]}.svg`).size(17).flex_none().text_color(mergeNote[1]))
        .child(div().flex_1().min_w(0).truncate().child(mergeNote[2]))));
  }

  // #endregion

  // #region Sidebar

  section(t, title, rows, empty) {
    return v_flex().flex_none().gap(10).pb(18).mb(18).border_b(1).border_color(t.border)
      .child(div().font_semibold().text_color(t.foreground).child(title))
      .children(rows.length ? rows : [div().text_color(t.dim).child(empty)]);
  }

  person(t, id, who, name, mark = null) {
    return h_flex().id(id).gap(9).items_center()
      .child(this.avatar(t, who, 22))
      .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.foreground).child(name))
      .when(Boolean(mark), (el) => el.child(mark));
  }

  sidebar(t, d) {
    const pr = d.__typename === "PullRequest";
    const out = [];
    if (pr) {
      const reviewed = new Set();
      const rows = (d.latestOpinionatedReviews?.nodes ?? []).map((r, i) => {
        reviewed.add(r.author?.login);
        const [icon, color] = r.state === "APPROVED" ? ["check", t.green] : r.state === "CHANGES_REQUESTED" ? ["file-diff", t.red] : ["comment", t.dim];
        return this.person(t, `rv-${i}`, r.author, r.author?.login ?? "ghost", svg(`mods/github-item/${icon}.svg`).size(16).flex_none().text_color(color));
      });
      for (const [i, r] of (d.reviewRequests?.nodes ?? []).entries()) {
        const who = r.requestedReviewer;
        if (!who || reviewed.has(who.login)) continue;
        rows.push(this.person(t, `rq-${i}`, who, who.login ?? who.name ?? "team", div().size(9).mr(3).flex_none().rounded_full().bg(t.amber).tooltip("Awaiting review")));
      }
      out.push(this.section(t, "Reviewers", rows, "No reviewers"));
    }
    out.push(this.section(t, "Assignees", (d.assignees?.nodes ?? []).map((a, i) => this.person(t, `as-${i}`, a, a.login)), "No one assigned"));
    out.push(this.section(t, "Labels", d.labels?.nodes?.length ? [h_flex().gap(6).flex_wrap().children(d.labels.nodes.map((l) =>
      div().px(9).h(24).flex().items_center().rounded_full().bg(`#${l.color}33`).border(1).border_color(`#${l.color}`)
        .text_size(12.5).font_medium().text_color(t.foreground).child(l.name)))] : [], "None yet"));
    out.push(this.section(t, "Milestone", d.milestone ? [div().text_color(t.foreground).child(d.milestone.title)] : [], "No milestone"));
    if (pr) out.push(v_flex().gap(4).text_size(13).text_color(t.dim)
      .child(h_flex().gap(8).child(div().text_color(t.green).child(`+${d.additions}`)).child(div().text_color(t.red).child(`−${d.deletions}`))
        .child(div().child(`${d.changedFiles} file${d.changedFiles === 1 ? "" : "s"} changed`))));
    return out;
  }

  // #endregion

  header(t, d) {
    const pr = d.__typename === "PullRequest";
    const base = `${this.item.repo.split("/")[1]}:${d.baseRefName}`;
    const head = `${d.isCrossRepository ? d.headRepositoryOwner?.login ?? "fork" : this.item.repo.split("/")[1]}:${d.headRefName}`;
    const comments = (d.timelineItems?.nodes ?? []).filter((n) => n.__typename === "IssueComment").length;
    const actions = [];
    if (pr && d.state === "OPEN" && this.item.cwd) actions.push(this.button(t, "checkout", this.checkingOut ? "Checking out…" : "Checkout", (cx) => this.checkout(cx), { primary: true, icon: "git-branch", disabled: this.checkingOut }));
    if (!pr && d.state === "OPEN" && WRANGLE_REPOS.has(this.item.repo)) actions.push(this.button(t, "wrangle", "Wrangle", () =>
      openOverlay({ mod: "wrangle-dialog", kind: "dialog", width: 480, props: { issue: d.number, title: d.title } }), { primary: true }));
    actions.push(this.button(t, "refresh", this.loading ? "Refreshing…" : "Refresh", (cx) => this.refresh(cx), { icon: "refresh", disabled: this.loading }));
    return v_flex().flex_none().gap(14).pb(22).mb(22).border_b(1).border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(div().flex_initial().min_w(0).text_size(26).font_semibold().text_color(t.foreground).child(d.title))
        .child(div().id("number").flex_none().text_size(26).text_color(t.blue).cursor_pointer().hover((s) => s.underline())
          .tooltip("Open on GitHub").on_click(() => this.link(d.url)).child(`#${d.number}`))
        .child(this.iconButton(t, "copy-link", "copy", "Copy link", (cx) => { cx.write_to_clipboard(d.url); notify({ title: "Link copied", level: "success" }); }))
        .child(this.iconButton(t, "open-github", "external-link", "Open on GitHub", () => this.link(d.url))))
      .child(h_flex().gap(8).items_center().flex_wrap()
        .child(this.statePill(t, d))
        .child(this.avatar(t, d.author, 24))
        .child(div().font_semibold().text_color(t.foreground).child(d.author?.login ?? "ghost"))
        .when(pr, (el) => el
          .child(div().text_color(t.muted).child(d.state === "MERGED" ? "merged changes into" : "wants to merge changes into"))
          .child(this.chip(t, base)).child(div().text_color(t.muted).child("from")).child(this.chip(t, head)))
        .when(!pr, (el) => el.child(div().text_color(t.muted)
          .child(`opened this issue ${ago(d.createdAt)} · ${comments} comment${comments === 1 ? "" : "s"}`))))
      .child(h_flex().gap(8).items_center().children(actions));
  }

  render() {
    const t = this.colors();
    const d = this.data;
    const narrow = this.width !== null && this.width < NARROW;
    const root = v_flex().id("root").size_full().min_h(0).bg(t.background).text_size(14).text_color(t.foreground)
      .on_size_change((size, cx) => {
        const width = size.width / (settings().zoom || 1);
        if (this.width === null || (width < NARROW) !== (this.width < NARROW)) { this.width = width; cx.notify(); }
        else this.width = width;
      });
    if (!d) {
      return root.child(v_flex().flex_1().items_center().justify_center().gap(12).text_color(this.error ? t.red : t.dim)
        .child(this.error ?? `Loading ${this.item.repo}#${this.item.number}…`)
        .when(Boolean(this.error), (el) => el.child(this.button(t, "retry", "Try again", (cx) => this.refresh(cx)))));
    }
    const pr = d.__typename === "PullRequest";
    const more = Boolean(d.timelineItems?.pageInfo?.hasNextPage);
    const main = v_flex().flex_1().min_w(0).gap(14)
      .child(this.card(t, "description", d.author, "commented", d.createdAt, d.body?.trim() ? d.body : "_No description provided._"))
      .children(this.timeline(t, d))
      .when(more, (el) => el.child(div().id("more").px(14).text_color(t.blue).cursor_pointer().on_click(() => this.link(d.url))
        .child("Later timeline items are on GitHub")))
      .when(pr, (el) => el.child(this.checks(t, d)));
    const side = v_flex().flex_none().when(!narrow, (el) => el.w(280)).children(this.sidebar(t, d));
    return root
      .when(Boolean(this.error), (el) => el.child(div().px(32).py(6).flex_none().bg(t.raised).text_size(13).text_color(t.red).child(`Couldn't refresh: ${this.error}`)))
      .child(v_flex().id("scroll").flex_1().min_h(0).overflow_y_scrollbar().px(32).py(24)
        .child(v_flex().w_full().max_w(MAX_WIDTH).mx_auto()
          .child(this.header(t, d))
          .child(narrow
            ? v_flex().gap(28).child(side).child(main)
            : h_flex().items_start().gap(36).child(main).child(side))));
  }
}
