// Adapted from herdr-reviewer by Vytas Gavelis, MIT License (LICENSE-herdr-reviewer).
// The send dialog: this mod opened as a dialog overlay with props
// { dialog: true, title, context, sent, agent, repo, remote, drafts }. The note and context go to the
// chosen agent, in any space, as one message with `hc send`, only while that agent is idle; or
// start Claude in the shown space. Draft comments (`drafts`) start picked and replace the context;
// PR comments (`remote`) are added only when the person opts in.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, Popover } from "gpui-base";
import { agents, spaces, focused, hc, run, notify, props, closeOverlay, theme, settings, setShared } from "herdr";
import { pickAgent, rememberTarget } from "./ask.js";
import { PENDING, composeReview } from "./store.js";

/** Rows a pick list shows before it scrolls; two open lists still fit the dialog with the preview at its minimum. */
const LIST_ROWS = 5;

/** A list the person picks from: `src` is `{ label, items: [{ id, label, text, on }] }`. */
const pickList = (src, on) => src?.items?.length ? { src, on, open: false, picked: new Set(src.items.filter((i) => i.on).map((i) => i.id)) } : null;

const busy = (a) => a?.status === "working" || a?.status === "blocked";
/** The picker choice that starts Claude in the shown space. */
const START = "start";

export class Dialog {
  init(_props, cx) {
    const p = props() ?? {};
    this.context = String(p.context ?? ""); this.title = p.title ?? "";
    this.note = ""; this.pick = p.agent ?? START; this.explicit = false; this.error = null; this.sending = false; this.choosing = false; this.copied = false;
    this.lists = { drafts: pickList(p.drafts, true), remote: pickList(p.remote, false) };
    const general = p.general && !this.lists.drafts, short = Boolean(this.context) && !general;
    this.input = TextareaState.new({ placeholder: general ? "Your feedback for the agent…" : this.context ? "Your note to the agent (optional)…" : "What do you want to ask?", rows: short ? 2 : 3 });
    this.input.set_auto_grow(short ? 2 : 3, short ? 4 : 6);
    this.input.on("change", (_e, cx) => { this.note = this.input.value(); this.error = null; cx.notify(); });
    this.input.on("submit", (e, cx) => { if (!e?.shift) this.send(cx); });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  close() { closeOverlay(props().overlay); }

  /** Every agent, grouped by space: the shown space first, then the sidebar's order. */
  groups() {
    const here = focused()?.space, order = spaces().map((s) => s.id), list = agents(), out = new Map();
    const rank = (id) => id === here ? -1 : order.indexOf(id);
    for (const a of [...list].sort((a, b) => rank(a.space) - rank(b.space))) {
      if (!out.has(a.space)) out.set(a.space, { space: a.space, name: a.space_name, here: a.space === here, agents: [] });
      out.get(a.space).agents.push(a);
    }
    return [...out.values()];
  }

  /** The chosen agent; null starts Claude. A chosen agent that is gone falls back to the shown space's. */
  target() {
    if (this.pick === START) return null;
    return agents().find((a) => a.address === this.pick) ?? pickAgent();
  }

  choose(pick, cx) { this.pick = pick; this.explicit = true; this.error = null; this.choosing = false; cx.notify(); }

  /** The picked items of a list, or none when the person left it out. */
  pickedOf(name) {
    const l = this.lists[name];
    return l?.on ? l.src.items.filter((i) => l.picked.has(i.id)) : [];
  }

  /** The picked draft comments as a review message, or null when none are picked. */
  review() {
    const l = this.lists.drafts;
    return this.pickedOf("drafts").length ? composeReview(l.src, l.picked) : null;
  }

  /** The picked PR comments as one block, or "" when the person hasn't opted in. */
  remoteText() {
    const items = this.pickedOf("remote"), r = this.lists.remote?.src;
    if (!items.length) return "";
    return `Existing comments on ${r.label} (${r.url}), for context; some may already be addressed:\n\n${items.map((i) => i.text).join("\n\n")}`;
  }

  shownTitle() { return this.review()?.title ?? this.title; }

  /** Everything sent after the note. */
  full() { return [(this.review()?.context ?? this.context).trim(), this.remoteText()].filter(Boolean).join("\n\n"); }

  text() { return [this.note.trim(), this.full()].filter(Boolean).join("\n\n"); }

  /** Include a list's comments, and the list to pick which ones. */
  chooser(t, name) {
    const l = this.lists[name], items = l.src.items, n = items.filter((i) => l.picked.has(i.id)).length;
    const box = (on) => div().size(14).flex_none().flex().items_center().justify_center().rounded(4).border_1()
      .border_color(on ? t.accent : t.input).bg(on ? t.accent : "#00000000")
      .when(on, (e) => e.child(svg("mods/review/check.svg").size(10).text_color(t.background)));
    const toggle = (id) => (_e, cx) => {
      if (l.picked.has(id)) l.picked.delete(id); else { l.picked.add(id); l.on = true; }
      this.error = null; cx.notify();
    };
    return v_flex().flex_none().gap(4)
      .child(h_flex().gap(6).items_center()
        .child(h_flex().id(`${name}-include`).h(26).px(6).gap(8).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { l.on = !l.on; this.error = null; cx.notify(); })
          .child(box(l.on)).child(div().text_size(13).child(`Include ${l.src.label} comments`)))
        .child(div().text_size(12).text_color(t.dim).child(`${n} of ${items.length} picked`))
        .child(div().flex_1())
        .child(div().id(`${name}-choose`).h(24).px(6).flex().items_center().rounded(5).text_size(12).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { l.open = !l.open; cx.notify(); })
          .child(l.open ? "Hide list" : "Choose…")))
      // The row sizes to its content, so the list needs a height of its own to scroll in.
      .when(l.open, (e) => e.child(v_flex().id(`${name}-items`).flex_none().h(Math.min(items.length, LIST_ROWS) * 26 + 10).overflow_y_scrollbar().p(4).rounded(8).border_1().border_color(t.border).bg(t.background)
        .children(items.map((it) => h_flex().id(`${name}-item-${it.id}`).h(26).flex_none().px(6).gap(8).items_center().rounded(5).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click(toggle(it.id))
          .child(box(l.picked.has(it.id))).child(div().flex_1().min_w(0).truncate().text_size(13).child(it.label))))));
  }

  /**
   * Reports the send: the picked drafts become the pending review, so they move to the history
   * and the unpicked ones stay drafts for another send.
   */
  markSent(review) {
    if (review) setShared(PENDING, { key: this.lists.drafts.src.key, at: Date.now(), round: review.round });
    if (props()?.sent) setShared(props().sent, Date.now());
  }

  send(cx) {
    const text = this.text(), agent = this.target();
    if (this.sending) return;
    if (!text || (props()?.general && !this.review() && !this.note.trim() && !this.remoteText())) {
      this.error = this.lists.drafts || this.lists.remote ? "Type a note or pick comments to include" : "Type a note first"; cx.notify(); return;
    }
    if (!agent) { this.start(cx); return; }
    // Pasting into a busy agent's input can interleave with what it is doing; wait for idle.
    if (busy(agent)) { this.error = `${this.name(agent)} is ${agent.status}. Wait until it is idle, or pick another agent.`; cx.notify(); return; }
    const review = this.review(), title = this.shownTitle();
    this.sending = true; this.error = null; cx.notify();
    cx.spawn(async (cx) => {
      const r = await hc(["send", agent.address, text]).catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
      this.sending = false;
      if (r.code === 0) {
        this.close();
        notify({ title: `Sent to ${this.name(agent)}`, body: title || this.note.trim().slice(0, 80), level: "success" });
        this.markSent(review);
        if (this.explicit) rememberTarget(props()?.repo, agent.address);
        run("pane.focus", { terminal: agent.address });
      } else { this.error = (r.stderr || r.stdout).trim().slice(0, 300) || "hc send failed"; cx.notify(); }
    });
  }

  /** Starts Claude in a new tab of the shown space with the text as its first message. */
  start(cx) {
    const f = focused(), text = this.text(), review = this.review();
    if (!f?.space) { this.error = "No space is shown"; cx.notify(); return; }
    this.close();
    if (this.explicit) rememberTarget(props()?.repo, null);
    run("tab.new", { space: f.space, argv: ["claude"], task: text });
    this.markSent(review);
    notify({ title: "Started Claude with your review", level: "success" });
  }

  name(a) { return a.program?.name ?? a.app ?? a.address; }

  render(cx) {
    const t = theme(), groups = this.groups(), agent = this.target(), blocked = busy(agent), here = focused()?.space;
    const button = (id, text, primary, action, disabled) => h_flex().id(id).h(34).px(14).items_center().rounded(8).border_1()
      .border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground).text_size(14).font_medium()
      .when(disabled, (e) => e.opacity(0.5)).when(!disabled, (e) => e.cursor_pointer().hover((s) => s.opacity(0.88)).on_click(action)).child(text);
    const full = this.full(), lines = full.split("\n"), shown = lines.slice(0, 600);
    const width = Math.max(...shown.map((l) => l.length)) * 7.8 + 24;
    const dot = (a) => div().size(8).rounded(4).bg(t[a.status] ?? t.unknown);
    const startLabel = "Start Claude in this space";
    const agentBox = (a) => h_flex().id("to-box").h(30).px(10).gap(8).items_center().rounded(7).border_1().border_color(this.choosing ? t.accent : t.input).bg(t.raised)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .when(Boolean(a), (e) => e.child(dot(a)).child(div().text_size(14).child(`${this.name(a)} · ${a.tab_name}`))
        .child(div().text_size(12).text_color(a.space === here ? t.dim : t.accent).child(a.space === here ? a.status : `${a.status} · ${a.space_name}`)))
      .when(!a, (e) => e.child(div().text_size(14).child(startLabel)))
      .child(svg("mods/review/chevron-down.svg").size(12).text_color(t.dim));
    const check = (on) => on ? svg("mods/review/check.svg").size(12).text_color(t.accent) : div().w(12);
    const option = (id, on, action, ...children) => h_flex().id(id).h(30).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click(action).children(children).child(check(on));
    const menu = v_flex().id("to-list").mt(4).min_w(320).max_h(340).overflow_y_scrollbar().p(4).rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md()
      .children(groups.flatMap((g) => [
        div().h(24).flex_none().px(8).flex().items_center().text_size(12).text_color(t.dim).child(g.here ? `${g.name} · this space` : g.name),
        ...g.agents.map((a) => option(`to-${a.address}`, a.address === agent?.address, (_e, cx) => this.choose(a.address, cx),
          dot(a), div().flex_1().min_w(0).truncate().text_size(14).child(`${this.name(a)} · ${a.tab_name}`), div().text_size(12).text_color(t.dim).child(a.status))),
      ]))
      .child(div().h(1).flex_none().my(4).bg(t.border))
      .child(option("to-start", !agent, (_e, cx) => this.choose(START, cx), div().w(8), div().flex_1().text_size(14).child(startLabel)));
    return v_flex().id("ask-agent").track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") { this.close(); cx.stop_propagation(); }
        else if (e.key === "enter" && (e.modifiers?.platform || e.modifiers?.control)) { this.send(cx); cx.stop_propagation(); }
      })
      .size_full().min_h(0).p(18).gap(10).bg(t.popover).text_color(t.foreground).text_size(14)
      .child(h_flex().items_center().gap(8)
        .child(div().text_size(16).font_semibold().child("Send to agent"))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.dim).child(this.shownTitle()))
        .child(div().text_size(12).text_color(t.dim).child("Esc")))
      .child(!groups.length
        ? div().text_size(13).text_color(t.muted).child("No agent is running. Send starts Claude in a new tab of this space with this text.")
        : h_flex().gap(8).items_center()
          .child(div().text_size(13).text_color(t.dim).child("To"))
          .child(Popover.new("to").open(this.choosing).on_open_change((open, cx) => { this.choosing = open; cx.notify(); })
            .trigger(agentBox(agent)).content(menu)))
      .child(Textarea.new(this.input).w_full().px(10).py(8).rounded(9).border_1().border_color(t.input).bg(t.background).text_size(14).text_color(t.foreground))
      .when(Boolean(this.lists.drafts), (el) => el.child(this.chooser(t, "drafts")))
      .when(Boolean(this.lists.remote), (el) => el.child(this.chooser(t, "remote")))
      .when(Boolean(full), (el) => el.child(v_flex().flex_1().min_h(100).gap(4)
        .child(h_flex().items_center().gap(6)
          .child(div().text_size(13).text_color(t.dim).child(`Sent after your note · ${lines.length} lines`))
          .child(div().flex_1())
          .child(h_flex().id("context-copy").h(22).px(6).gap(4).items_center().rounded(4).text_size(13).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground).bg(t.hover))
            .on_click((_e, cx) => { try { cx.write_to_clipboard(this.full()); this.copied = true; } catch (e) { this.error = `Copy failed: ${e}`; } cx.notify(); })
            .child(svg(`mods/review/${this.copied ? "check" : "copy"}.svg`).size(12)).child(this.copied ? "Copied" : "Copy")))
        .child(div().id("ask-context-x").flex_1().min_h(0).rounded(8).border_1().border_color(t.border).bg(t.background).overflow_x_scrollbar()
          .child(v_flex().id("ask-context").h_full().min_w(width).overflow_y_scrollbar().p(8)
            .font_family(settings().font_family ?? "JetBrains Mono").text_size(13).text_color(t.muted).whitespace_nowrap()
            .children(shown.map((l) => div().h(19).flex_none().child(l || " ")))
            .when(lines.length > shown.length, (el) => el.child(div().text_color(t.dim).child(`… ${lines.length - shown.length} more lines are sent too`)))))))
      .when(full.length > 8000, (el) => el.child(div().text_size(13).text_color(t.blocked).whitespace_normal().child(`This is ${(full.length / 1024).toFixed(0)} KB pasted into the agent's terminal; some agents are slow or cut it short at this size.`)))
      .when(Boolean(this.error), (el) => el.child(div().text_size(13).text_color(t.ansi1).whitespace_normal().child(this.error)))
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(blocked ? t.blocked : t.dim)
          .child(blocked ? `${this.name(agent)} is ${agent.status}; sending waits for idle`
            : agent ? `cmd-enter sends · goes to ${this.name(agent)}${agent.space === here ? "" : ` in ${agent.space_name}`} as one message` : "cmd-enter sends · starts Claude in this space"))
        .child(button("ask-cancel", "Cancel", false, () => this.close()))
        .child(button("ask-send", this.sending ? "Sending…" : agent ? "Send" : "Start Claude", true, (_e, cx) => this.send(cx), this.sending || blocked)));
  }
}
