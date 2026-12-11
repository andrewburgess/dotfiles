// Starts a Claude tab that reviews a Taskwarrior item, after collecting optional extra context.
// Props: { uuid: string, id?: number, description?: string, space?: string, overlay }.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { run, props, closeOverlay, theme, focused, spaces } from "herdr";

export default class TaskReviewDialog extends View {
  init(_props, cx) {
    this.context = TextareaState.new({ placeholder: "Additional context (optional)…", rows: 6 });
    this.context.set_auto_grow(6, 14);
    this.context.on("submit", () => this.start());
    this.context.focus();
    // The overlay can mount before it takes the keyboard; focus again once it has settled.
    cx.timer.after(600, () => this.context.focus());
    this.handle = cx.focus_handle();
  }

  start() {
    const { uuid, id, overlay } = props();
    const prompt = [`review taskwarrior item ${uuid}`, this.context.value().trim()].filter(Boolean).join("\n\n");
    const space = props().space ?? focused()?.space ?? spaces().find((s) => s.active)?.id;
    closeOverlay(overlay);
    // Claude takes the prompt as an argument, so it arrives even before the agent is ready.
    run("tab.new", { name: id != null ? `task #${id}` : "task review", space, argv: ["claude", prompt] });
  }

  key(e, cx) {
    if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); }
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("task-review-dialog").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(15).font_semibold().child(`Review task #${p.id ?? "?"}`))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .when(Boolean(p.description), (el) => el.child(div().pt(4).text_size(12.5).text_color(t.muted).child(p.description)))
      .child(div().pt(16).pb(7).text_size(11.5).text_color(t.dim).child("Additional context (optional)"))
      .child(Textarea.new(this.context).w_full().px(9).py(6).rounded(9).border_1().border_color(t.input)
        .bg(t.background).text_size(13).text_color(t.foreground))
      .child(div().pt(6).text_size(11.5).text_color(t.dim).child("Opens Claude in a new tab in the current space."))
      .child(h_flex().pt(20).gap(8).justify_end()
        .child(button("trd-cancel", "Cancel", false, () => closeOverlay(p.overlay)))
        .child(button("trd-start", "Start session", true, () => this.start())));
  }
}
