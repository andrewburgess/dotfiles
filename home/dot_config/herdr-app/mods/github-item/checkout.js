// Checking a pull request out into its own worktree space.

import { exec, run, spaces, panes, home, notify } from "herdr";

/**
 * Turns a branch into a folder name, matching the shipped worktree mod's checkout paths.
 * @param branch Branch name
 * @returns Filesystem-safe name
 */
const slug = (branch) => branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");

/**
 * The space whose terminals are inside a folder.
 * @param path Checkout folder
 * @param on Machine name, null for this computer
 * @returns The space, or undefined
 */
function spaceAt(path, on) {
  const inside = (cwd) => cwd === path || cwd.startsWith(`${path}/`);
  return spaces().find((s) => (s.machine ?? null) === (on ?? null)
    && panes().some((p) => p.cwd && s.tabs.some((t) => t.id === p.tab) && inside(p.cwd)));
}

const result = (r, what) => {
  if (r.code !== 0) throw new Error((r.stderr ?? "").trim() || `${what} exited ${r.code}`);
  return r.stdout.trim();
};

/**
 * Puts a checkout on a PR's branch at the PR's head commit. `gh pr checkout` goes first
 * (fast-forward, fork remotes, upstream tracking). When it can't, such as a local branch
 * made from the base branch instead of the PR, the branch is moved to the PR's head only
 * if nothing would be lost: no uncommitted changes and no local commits missing from every
 * remote.
 * @param path Checkout folder
 * @param pr Pull request with number, headRefName, headRefOid and isCrossRepository
 * @param on Machine name, null for this computer
 * @returns null once the checkout is on the PR, else why it was left alone
 */
async function alignToPr(path, pr, on) {
  const git = (args) => exec("git", args, { cwd: path, on });
  const branch = pr.headRefName, head = pr.headRefOid;
  const onPr = async () => (await git(["branch", "--show-current"])).stdout.trim() === branch
    && (!head || (await git(["merge-base", "--is-ancestor", head, "HEAD"])).code === 0);
  if (await onPr()) return null;
  const co = await exec("gh", ["pr", "checkout", String(pr.number)], { cwd: path, on });
  if (co.code === 0 && await onPr()) return null;
  if (!head) return co.stderr.trim() || `gh pr checkout exited ${co.code}`;

  result(await git(["fetch", "origin", `refs/pull/${pr.number}/head`]), "git fetch");
  if ((await git(["status", "--porcelain"])).stdout.trim()) return "It has uncommitted changes.";
  if ((await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0
    && (await git(["rev-list", "--max-count=1", `refs/heads/${branch}`, "--not", "--remotes"])).stdout.trim()) {
    return `Local ${branch} has commits that aren't on any remote.`;
  }
  result(await git(["checkout", "-B", branch, head]), "git checkout");
  if (!pr.isCrossRepository && (await git(["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`])).code === 0) {
    await git(["branch", `--set-upstream-to=origin/${branch}`, branch]);
  }
  return null;
}

/**
 * Shows a PR's branch in its own worktree space: the worktree already on that branch, else
 * a new checkout under ~/.herdr/worktrees/<repo>/ (where the worktree mod puts them). Either
 * way the checkout is brought to the PR's head commit (see `alignToPr`).
 * @param pr Pull request with number, headRefName, headRefOid and isCrossRepository
 * @param loc `{ cwd, on }`: any folder in a checkout of the PR's repository
 * @returns `{ space, path }`: the space now shown and the checkout's folder
 */
export async function checkoutPr(pr, loc) {
  // `run` returns nothing; the CLI answers with the new space's id.
  const newSpace = async (folder) => {
    const r = await exec("herdr-app", ["do", "space.new", JSON.stringify({ folder, ...(loc.on ? { machine: loc.on } : {}) })]);
    let made = null;
    try { made = JSON.parse(r.stdout); } catch {}
    if (r.code !== 0 || !made?.space) throw new Error(made?.error ?? (r.stderr.trim() || `herdr-app exited ${r.code}`));
    return made.space;
  };
  const git = async (args, cwd) => result(await exec("git", args, { cwd, on: loc.on }), "git");
  const main = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], loc.cwd)).replace(/\/\.git$/, "");
  const existing = (await git(["worktree", "list", "--porcelain"], main)).split(/\n\n+/)
    .map((b) => ({ path: b.match(/^worktree (.+)$/m)?.[1], branch: b.match(/^branch refs\/heads\/(.+)$/m)?.[1] }))
    .find((w) => w.path && w.branch === pr.headRefName);
  if (existing) {
    const why = await alignToPr(existing.path, pr, loc.on).catch((e) => String(e?.message ?? e));
    if (why) notify({ title: `Left ${pr.headRefName} as it was`, body: `Not moved to #${pr.number}'s latest commit. ${why}`, level: "warning" });
    const s = spaceAt(existing.path, loc.on);
    if (!s) return { space: await newSpace(existing.path), path: existing.path };
    run("space.select", { id: s.id });
    return { space: s.id, path: existing.path };
  }
  const userHome = loc.on ? result(await exec("sh", ["-c", 'printf %s "$HOME"'], { on: loc.on }), "sh") : home();
  const path = `${userHome}/.herdr/worktrees/${main.split("/").pop()}/${slug(pr.headRefName)}`;
  await git(["worktree", "add", "--detach", path], main);
  const why = await alignToPr(path, pr, loc.on).catch((e) => String(e?.message ?? e));
  if (why) {
    await exec("git", ["worktree", "remove", "--force", path], { cwd: main, on: loc.on });
    throw new Error(why);
  }
  // Left unnamed so the space follows the checkout and nests under its repo.
  return { space: await newSpace(path), path };
}
