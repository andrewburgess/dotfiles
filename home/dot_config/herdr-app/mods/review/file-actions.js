// A changed file's actions. The right-click menu is the Files mod's (`mods/my-files`), opened as
// a popup: mods can't import each other's code, but they can open each other.
import { exec, notify, openOverlay } from "herdr";

/**
 * A changed file, in the Files mod's menu target shape.
 * @typedef {{ root: string, path: string, dir: false, on: string | null, top: string, status: string, agent: string | null }} FileTarget
 * `root` (and `top`) is the repository, `path` is relative to it, `on` is the machine (null here),
 * `status` is the change letter (A, M, D, R, U) and `agent` the session's preferred agent address.
 */

/**
 * The target for a file in a review session.
 * @param {{ root: string, on?: string | null, agent?: string | null }} session The shared review session
 * @param {{ path: string, status: string }} file One of the session's files
 * @returns {FileTarget}
 */
export const fileTarget = (session, file) => ({ root: session.root, path: file.path, dir: false, on: session.on ?? null, top: session.root, status: file.status, agent: session.agent ?? null });

/**
 * Opens the file in VS Code, through the `code` command or else the app itself.
 * @param {FileTarget} target
 */
export async function openInCode(target) {
  const abs = `${target.root}/${target.path}`;
  const r = await exec("code", [abs]).catch(() => null);
  if (r?.code === 0) return;
  const fallback = await exec("open", ["-a", "Visual Studio Code", abs]).catch(() => null);
  if (fallback?.code !== 0) notify({ title: "Couldn't open VS Code", body: (fallback?.stderr || r?.stderr || "").trim().slice(0, 200), level: "error" });
}

/**
 * Opens the Files mod's action menu for the file as a popup at the pointer; the menu sets its own
 * height from its items.
 * @param {FileTarget} target
 */
export function openFileMenu(target) {
  openOverlay({ mod: "my-files", kind: "popup", at: "pointer", width: 250, props: { menu: target } });
}
