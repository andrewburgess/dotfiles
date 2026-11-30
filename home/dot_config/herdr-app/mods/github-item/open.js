// Opens a GitHub issue or pull request in its own main-view tab (mods/github-item).
// Mods can't import from another mod's folder, so product-issues, space-pr and tabs-issues
// keep copies of this file as open-item.js; keep them in step.

import { spaces, shared, setShared, exec, run, notify } from "herdr";

/** Shared map of tab id to the `{ kind, repo, number }` it shows; tabs-issues reads it for icons. */
export const TABS = "github-item.tabs";

const opening = new Set();

/**
 * Shows an issue or pull request in a space (the active one unless `space` names another):
 * selects the tab there already showing it, else opens a new one.
 * @param item `{ kind: "pr" | "issue", repo: "owner/name", number, cwd?, on?, space?, title? }`;
 *   `cwd` and `on` name a checkout of the repo, which the tab needs for Checkout
 */
export async function openItem(item) {
  const space = spaces().find((s) => (item.space ? s.id === item.space : s.active));
  if (!space) return;
  if (!space.active) run("space.select", { id: space.id });
  const live = new Set(spaces().flatMap((s) => s.tabs.map((t) => t.id)));
  const tabs = Object.fromEntries(Object.entries(shared(TABS) ?? {}).filter(([id]) => live.has(id)));
  const mine = new Set(space.tabs.map((t) => t.id));
  const found = Object.entries(tabs).find(([id, v]) => mine.has(id) && v.kind === item.kind && v.repo === item.repo && v.number === item.number);
  if (found) return run("tab.select", { id: found[0] });
  const key = `${space.id}|${item.kind}|${item.repo}|${item.number}`;
  if (opening.has(key)) return;
  opening.add(key);
  try {
    const props = { kind: item.kind, repo: item.repo, number: item.number, cwd: item.cwd ?? null, on: item.on ?? null };
    const args = { name: `${item.kind === "pr" ? "PR" : "Issue"} #${item.number}`, space: space.id, mod: "github-item", props };
    // `run` returns nothing; the CLI answers with the new tab's id.
    const r = await exec("herdr-app", ["do", "tab.new", JSON.stringify(args)]);
    let made = null;
    try { made = JSON.parse(r.stdout); } catch {}
    if (r.code !== 0 || !made?.tab) throw new Error(made?.error ?? (r.stderr.trim() || `herdr-app exited ${r.code}`));
    const now = Object.fromEntries(Object.entries(shared(TABS) ?? {}).filter(([id]) => live.has(id)));
    setShared(TABS, { ...now, [made.tab]: { kind: item.kind, repo: item.repo, number: item.number } });
  } catch (e) {
    notify({ title: `Couldn't open #${item.number}`, body: String(e?.message ?? e), level: "error" });
  } finally {
    opening.delete(key);
  }
}

/**
 * The repository and number in a GitHub issue or pull request URL.
 * @param url Any URL
 * @returns `{ kind, repo, number }`, or null for other links
 */
export function parseItemUrl(url) {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)\/?(?:[#?].*)?$/.exec(url ?? "");
  return m ? { kind: m[2] === "pull" ? "pr" : "issue", repo: m[1], number: Number(m[3]) } : null;
}
