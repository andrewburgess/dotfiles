// Finding the active space's folder and summarizing GitHub checks, shared by the PR panel and the tab bar.

import { spaces, panes, focused, exec, layout, window } from "herdr";

/**
 * Branch names treated as a repo's main line even when origin/HEAD says otherwise. A PR
 * lookup on these resolves stale PRs that once used them as a head branch.
 */
export const MAIN_BRANCHES = new Set(["main", "master", "dev", "stage", "develop", "development", "trunk"]);

/**
 * Whether a location is on its repo's main line: a conventional main branch name or origin's default branch.
 * Asks git for the branch when the terminal didn't report one.
 * @param loc A `location()` result
 * @returns True when the branch's own pull request shouldn't be looked up
 */
export async function onMainBranch(loc) {
  const opts = { cwd: loc.cwd, on: loc.on };
  const branch = loc.branch ?? (await exec("git", ["branch", "--show-current"], opts)).stdout?.trim();
  if (!branch) return false;
  if (MAIN_BRANCHES.has(branch)) return true;
  const r = await exec("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], opts);
  return r.code === 0 && r.stdout.trim().replace(/^origin\//, "") === branch;
}

/** Everything the PR panel and the tab bar read from `gh pr view`; they share one lookup. */
export const PR_FIELDS = [
  "number", "title", "url", "state", "isDraft", "author", "baseRefName", "headRefName",
  "headRefOid", "isCrossRepository", "reviewDecision", "mergeStateStatus", "statusCheckRollup", "latestReviews", "reviewRequests",
  "additions", "deletions", "changedFiles", "labels", "updatedAt", "body",
].join(",");

// Both mods' copies of this file run in one VM, so the cache under this symbol is shared.
const lookups = globalThis[Symbol.for("herdr.prLookup.v1")] ??= new Map();
const FORGET_MS = 10 * 60 * 1000;

/**
 * The pull request for a location's branch, asked once for the tab bar and the PR panel together.
 * @param loc A `location()` result
 * @param maxAge Reuse a lookup that is still running or started less than this many ms ago; 0 asks again
 * @returns `{ main: true }` on the repo's main line, else the `gh pr view --json PR_FIELDS` exec result
 */
export function lookupPr(loc, maxAge) {
  const now = Date.now();
  for (const [key, e] of lookups) if (!e.pending && now - e.at > FORGET_MS) lookups.delete(key);
  const hit = lookups.get(loc.key);
  if (hit && (hit.pending || now - hit.at < maxAge)) return hit.promise;
  const entry = { at: now, pending: true };
  entry.promise = (async () => {
    if (await onMainBranch(loc)) return { main: true };
    return exec("gh", ["pr", "view", "--json", PR_FIELDS], { cwd: loc.cwd, on: loc.on });
  })();
  entry.promise.then(
    () => { entry.pending = false; entry.at = Date.now(); },
    () => { if (lookups.get(loc.key) === entry) lookups.delete(loc.key); },
  );
  lookups.set(loc.key, entry);
  return entry.promise;
}

/**
 * Whether a mod's layout block is on screen: the window is visible, and neither the block nor a
 * parent is hidden or behind another child of a stack. A layout without the block counts as shown.
 * @param mod The mod's folder name
 */
export function blockShown(mod) {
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

/**
 * Where the active space is now: the focused terminal's folder, else its first terminal's.
 * @returns `{ space, name, on, cwd, branch, key }`, or null when the space has no folder
 */
export function location() {
  const space = spaces().find((s) => s.active);
  if (!space) return null;
  const tabs = new Set(space.tabs.map((t) => t.id));
  const own = panes().filter((p) => tabs.has(p.tab) && p.cwd);
  const f = focused();
  const pane = own.find((p) => p.pane === f?.pane) ?? own.find((p) => p.tab === f?.tab) ?? own[0];
  const cwd = pane?.cwd ?? space.folder;
  if (!cwd) return null;
  const branch = pane?.branch ?? space.branch;
  return { space: space.id, name: space.name, on: space.machine, cwd, branch, key: `${space.machine}|${cwd}|${branch}` };
}

/**
 * Collapses a GitHub check run or commit status into one shape.
 * @param c An entry of `statusCheckRollup` (CheckRun or StatusContext)
 * @returns `{ name, url, result }` where result is "pass" | "fail" | "pending"
 */
export function check(c) {
  if (c.__typename === "StatusContext") {
    const result = c.state === "SUCCESS" ? "pass" : c.state === "FAILURE" || c.state === "ERROR" ? "fail" : "pending";
    return { name: c.context, url: c.targetUrl, result };
  }
  const done = c.status === "COMPLETED";
  const ok = ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion);
  return { name: c.workflowName ? `${c.workflowName} / ${c.name}` : c.name, url: c.detailsUrl, result: !done ? "pending" : ok ? "pass" : "fail" };
}

/**
 * Keeps only the most recent run of each check, so a run superseded by a rerun (often
 * cancelled by a concurrency group) doesn't count. Matches `gh pr checks`.
 * @param rollup A PR's `statusCheckRollup`
 * @returns The newest entry per check, by start time
 */
export function latest(rollup) {
  const key = (c) => c.__typename === "StatusContext" ? `s|${c.context}` : `r|${c.workflowName}|${c.name}`;
  const newest = new Map();
  for (const c of rollup ?? []) {
    const prev = newest.get(key(c));
    if (!prev || (c.startedAt ?? "") > (prev.startedAt ?? "")) newest.set(key(c), c);
  }
  return [...newest.values()];
}

/**
 * The overall result of a PR's checks: any failure wins, then anything still running.
 * @param rollup A PR's `statusCheckRollup`
 * @returns "fail" | "pending" | "pass", or null when no checks reported
 */
export function overall(rollup) {
  const results = latest(rollup).map((c) => check(c).result);
  if (!results.length) return null;
  return results.includes("fail") ? "fail" : results.includes("pending") ? "pending" : "pass";
}

/**
 * Whether a PR can be merged now: open, not a draft, approved, every check passed, and GitHub reports no conflicts or block.
 * @param pr A PR with state, isDraft, reviewDecision, mergeStateStatus and statusCheckRollup
 * @returns True when it's ready to merge
 */
export function readyToMerge(pr) {
  return pr.state === "OPEN" && !pr.isDraft && pr.reviewDecision === "APPROVED"
    && overall(pr.statusCheckRollup) === "pass" && !["DIRTY", "BLOCKED"].includes(pr.mergeStateStatus);
}
