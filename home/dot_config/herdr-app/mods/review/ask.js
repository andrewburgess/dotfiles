// Adapted from herdr-reviewer by Vytas Gavelis, MIT License (LICENSE-herdr-reviewer).
import { agents, focused, openOverlay, notify, shared, setShared } from "herdr";
import { MOD, SENT, SEND_TO, reviewDraft, remoteItems, generalMessage } from "./store.js";

/**
 * The agent a review goes to by default: the preferred address when it is in the space,
 * else the focused agent, else an idle one, else the first one in the space.
 * @param preferred Agent address to favor, such as the one last focused in the space
 * @returns The agent, or null when the space runs none
 */
export function pickAgent(preferred = null) {
  const space = focused()?.space, list = agents().filter((a) => a.space === space);
  return list.find((a) => a.address === preferred) ?? list.find((a) => a.focused) ?? list.find((a) => a.status === "idle") ?? list[0] ?? null;
}

/**
 * The agent a repo's review goes to by default: the one last picked for this repo when it still
 * runs (in any space), else `pickAgent` in the shown space.
 * @param repo The review's `repoKey`
 * @returns The agent, or null to start Claude in the shown space
 */
export function sendTarget(repo, preferred = null) {
  const remembered = repo ? (shared(SEND_TO) ?? {})[repo] : null;
  return (remembered && agents().find((a) => a.address === remembered)) || pickAgent(preferred);
}

/** Remembers the agent a repo's reviews go to; null forgets it. */
export function rememberTarget(repo, address) {
  if (!repo) return;
  const all = { ...(shared(SEND_TO) ?? {}) };
  if (address) all[repo] = address; else delete all[repo];
  setShared(SEND_TO, all);
}

/**
 * Opens the send dialog (this mod as a dialog overlay) with text for the agent.
 * @param options.title Short label shown in the dialog
 * @param options.context The formatted text the agent receives after the person's note
 * @param options.sent Shared key the dialog sets to the send time once the text went out
 * @param options.agent Preferred agent address in the shown space
 * @param options.repo The review's `repoKey`, for the agent last picked for it
 * @param options.remote PR comments the person may add, from `remoteItems`; they go only when the person opts in
 * @param options.general The context only says what the review is about, so a note or PR comments must go with it
 * @param options.drafts Draft comments the person picks from, from `reviewDraft`; the picked ones replace `context`
 * @returns "dialog" when the dialog opened, "none" otherwise
 */
export function ask({ title, context, sent = null, agent, repo = null, remote = null, general = false, drafts = null }) {
  try {
    const height = 600 + (remote ? 60 : 0) + (drafts ? 40 : 0);
    openOverlay({ mod: MOD, kind: "dialog", width: 720, height, props: { dialog: true, title, context, sent, agent: sendTarget(repo, agent)?.address ?? null, repo, remote, general, drafts } });
    return "dialog";
  } catch (e) {
    notify({ title: "Couldn't open the send dialog", body: String(e), level: "error" });
    return "none";
  }
}

/**
 * Sends a session's draft comments as one review; the person picks which go. The sent ones move
 * to the session's history once the dialog reports the send (see `settlePending`); the rest stay
 * drafts. With none picked, the dialog sends general feedback: the person's note and any PR
 * comments they pick.
 */
export function submitReview(session, comments) {
  const base = { ...generalMessage(session), agent: session.agent, repo: session.repo, remote: remoteItems(session.remote), general: true };
  ask(comments.length ? { ...base, sent: SENT, drafts: reviewDraft(session, comments) } : base);
}
