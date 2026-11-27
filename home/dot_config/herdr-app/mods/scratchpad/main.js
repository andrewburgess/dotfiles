// Markdown notes kept as plain files in one folder, with search, an editor and a rendered preview.
// Props: { dir: "<folder>" } (optional; default `<app home>/scratchpad`).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, EditorState, Editor, TextView } from "gpui-base";
import { exec, props, theme, settings, appHome, home, notify, checking, readTextFile, writeTextFile, watchFolder, window } from "herdr";

const ICON = "mods/scratchpad/scratchpad.svg";
/** Autosave runs once typing has paused this long. */
const SAVE_IDLE_MS = 700;
const SAVE_POLL_MS = 400;
const CLOCK_MS = 60 * 1000;
const SNIPPET_CHARS = 90;

// Prints "<mtime seconds>\t<file name>" per note; BSD stat first (macOS), GNU stat as the fallback.
const LIST_SCRIPT = `cd "$1" 2>/dev/null || exit 0
for f in *.md; do
  [ -f "$f" ] || continue
  m=$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f")
  printf '%s\\t%s\\n' "$m" "$f"
done`;

const TRASH_SCRIPT = `mkdir -p "$1/.trash" && mv -f "$1/$2" "$1/.trash/$2"`;

/**
 * Syntax colors for the Markdown editor, taken from the theme's ANSI palette.
 * @param t Current theme
 */
const syntax = (t) => ({ keyword: t.ansi5, string: t.ansi2, "string.escape": t.ansi3, comment: t.dim, function: t.ansi4,
  type: t.ansi3, number: t.ansi1, constant: t.ansi6, variable: t.ansi6, operator: t.ansi5, punctuation: t.muted, boolean: t.ansi1 });

/**
 * Strips leading Markdown markers (headings, list bullets, task boxes, quotes) from a line.
 * @param line One line of a note
 * @returns The line's readable text
 */
function plain(line) {
  return line.replace(/^\s*(#+|>|[-*+]\s+\[[ xX]\]|[-*+]|\d+[.)])\s*/, "").trim();
}

/**
 * @param text Note contents
 * @returns The first non-empty line without Markdown markers, or "Untitled"
 */
function titleOf(text) {
  const line = text.split("\n").find((l) => plain(l));
  return line ? plain(line) : "Untitled";
}

/**
 * @param text Note contents
 * @returns The second non-empty line without Markdown markers, or ""
 */
function subtitleOf(text) {
  return text.split("\n").map(plain).filter(Boolean)[1] ?? "";
}

/**
 * Formats a span of milliseconds compactly ("now", "45m", "3h", "12d", "4mo", "2y").
 * @param ms Duration; the sign is ignored
 */
function span(ms) {
  const mins = Math.abs(ms) / 60000;
  if (mins < 1) return "now";
  if (mins < 60) return `${Math.floor(mins)}m`;
  if (mins < 1440) return `${Math.floor(mins / 60)}h`;
  if (mins < 43200) return `${Math.floor(mins / 1440)}d`;
  if (mins < 525600) return `${Math.floor(mins / 43200)}mo`;
  return `${Math.floor(mins / 525600)}y`;
}

/**
 * @param query Search box text
 * @returns Lowercased, whitespace-separated terms; every term must appear for a note to match
 */
function termsOf(query) {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Finds the line around the first match of the first term, for a result's second line.
 * @param text Note contents
 * @param term Lowercased search term
 * @returns A trimmed excerpt centered on the match
 */
function snippet(text, term) {
  const lower = text.toLowerCase();
  const at = lower.indexOf(term);
  if (at < 0) return "";
  const start = lower.lastIndexOf("\n", at) + 1;
  const endNl = lower.indexOf("\n", at);
  const line = text.slice(start, endNl < 0 ? text.length : endNl);
  const col = at - start;
  if (line.length <= SNIPPET_CHARS) return line.trim();
  const from = Math.max(0, Math.min(col - SNIPPET_CHARS / 3, line.length - SNIPPET_CHARS));
  return `${from > 0 ? "…" : ""}${line.slice(from, from + SNIPPET_CHARS).trim()}…`;
}

/** @returns A sortable, filesystem-safe name for a new note, e.g. `2026-11-18-142530.md` */
function newName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.md`;
}

/**
 * A note in the folder, or a new one not written yet.
 * @typedef {{ name: string, text: string, disk: string | null, mtime: number }} Note
 * `disk` is the file's contents as last read or written (null before the first save);
 * `mtime` is epoch milliseconds.
 */

export default class Scratchpad extends View {
  init(_props, cx) {
    const dir = props()?.dir;
    this.dir = (dir ? dir.replace(/^~(?=\/|$)/, home()) : `${appHome()}/scratchpad`).replace(/\/+$/, "");
    /** @type {Note[]} */
    this.notes = [];
    /** @type {Note | null} */
    this.current = null;
    this.editor = null;
    this.mode = "edit";
    this.query = "";
    this.loaded = false;
    this.loading = false;
    this.saving = false;
    this.changedAt = 0;
    this.confirmDelete = false;
    this.error = null;
    this.search = InputState.new({ placeholder: "Search, or type a title and press Enter…" });
    this.search.on("change", (_e, cx) => { this.query = this.search.value(); cx.notify(); });
    this.search.on("submit", (_e, cx) => this.submitSearch(cx));
    if (checking()) return;
    cx.timer.every(SAVE_POLL_MS, (cx) => {
      if (this.dirty() && Date.now() - this.changedAt >= SAVE_IDLE_MS) this.save(cx);
    });
    cx.timer.every(CLOCK_MS, (cx) => { if (window()?.visible !== false) cx.notify(); });
    cx.spawn(async (cx) => {
      await exec("mkdir", ["-p", this.dir]).catch(() => {});
      await this.load(cx);
      this.reopenLast(cx);
      this.watchNotes(cx);
    });
  }

  /** @param {Note} note */
  path(note) {
    return `${this.dir}/${note.name}`;
  }

  /** Reloads on any change in the folder (including edits made outside Herdr). */
  watchNotes(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        this.watch = watchFolder(this.dir);
        try {
          await this.watch;
        } catch {
          return;
        }
        if (this.closed) return;
        await this.load(cx);
      }
    });
  }

  /**
   * Reads the folder: unchanged files keep their cached text, changed ones are re-read. The open
   * note picks up outside edits only while it has no unsaved typing of its own.
   */
  async load(cx) {
    if (this.loading) return;
    this.loading = true;
    try {
      const r = await exec("sh", ["-c", LIST_SCRIPT, "sh", this.dir]);
      if (r.code !== 0) throw new Error(r.stderr.trim() || `listing notes exited ${r.code}`);
      const known = new Map(this.notes.map((n) => [n.name, n]));
      const next = [];
      for (const row of r.stdout.split("\n")) {
        const tab = row.indexOf("\t");
        if (tab < 0) continue;
        const name = row.slice(tab + 1), mtime = Number(row.slice(0, tab)) * 1000;
        const note = known.get(name);
        known.delete(name);
        if (note && note.mtime === mtime) { next.push(note); continue; }
        const text = await readTextFile(`${this.dir}/${name}`);
        if (text === null) continue;
        if (!note) { next.push({ name, text, disk: text, mtime }); continue; }
        note.mtime = mtime;
        if (text !== note.disk) {
          const editing = note === this.current && this.dirty();
          note.disk = text;
          if (!editing) {
            note.text = text;
            if (note === this.current) this.editor?.set_value(text);
          }
        }
        next.push(note);
      }
      // Unsaved new notes aren't on disk yet. An open note deleted elsewhere stays only if it has
      // unsaved typing, which the next autosave writes back.
      let gone = false;
      for (const note of known.values()) {
        if (note.disk === null) next.push(note);
        else if (note === this.current && note.text !== note.disk) { note.disk = null; next.push(note); }
        else if (note === this.current) gone = true;
      }
      this.notes = next;
      if (gone) this.leave(cx);
      this.error = null;
    } catch (e) {
      this.error = String(e?.message ?? e);
    } finally {
      this.loading = false;
      this.loaded = true;
      cx.notify();
    }
  }

  /** @returns Notes matching the search, most recently changed first */
  shown() {
    const terms = termsOf(this.query);
    return this.notes
      .filter((n) => n.disk !== null || n.text.trim())
      .filter((n) => { const lower = n.text.toLowerCase(); return terms.every((t) => lower.includes(t)); })
      .sort((a, b) => b.mtime - a.mtime);
  }

  /** @returns True when the open note has typing that isn't on disk yet */
  dirty() {
    const n = this.current;
    if (!n) return false;
    return n.disk === null ? n.text.trim() !== "" : n.text !== n.disk;
  }

  /**
   * Writes the open note. A file changed underneath (another editor) is overwritten with what's
   * in the scratchpad, with a warning, rather than leaving the typing unsaved.
   */
  save(cx) {
    if (this.saving || !this.dirty()) return;
    const note = this.current, text = note.text;
    this.saving = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.write(note, text);
        this.error = null;
      } catch (e) {
        this.error = `Couldn't save: ${e?.message ?? e}`;
      } finally {
        this.saving = false;
        cx.notify();
      }
    });
  }

  /**
   * @param {Note} note
   * @param text Contents to write
   */
  async write(note, text) {
    try {
      await writeTextFile(this.path(note), text, note.disk);
    } catch {
      const disk = await readTextFile(this.path(note));
      await writeTextFile(this.path(note), text, disk);
      if (disk !== null) notify({ title: "Scratchpad note changed elsewhere", body: `${titleOf(text)}: kept the scratchpad's version`, level: "warning", timeout: 6000 });
    }
    note.disk = text;
    note.mtime = Date.now();
  }

  edited(cx) {
    const note = this.current;
    const value = this.editor?.value();
    if (!note || value == null || value === note.text) return;
    const wasDirty = this.dirty(), oldTitle = titleOf(note.text);
    note.text = value;
    this.changedAt = Date.now();
    if (!wasDirty || titleOf(value) !== oldTitle) cx.notify();
  }

  /**
   * @param {Note} note
   * @param select Text range to select once open (a search match), if any
   * @param focus Whether to move the keyboard into the editor
   */
  open(cx, note, select = null, focus = true) {
    this.leave(cx);
    const s = settings();
    this.current = note;
    this.mode = "edit";
    this.confirmDelete = false;
    this.editor = EditorState.new({
      language: "markdown", value: note.text, line_numbers: false, folding: false, soft_wrap: true,
      font_family: s.font_family ?? s.font, font_size: 14, syntax: syntax(theme()),
    });
    this.editor.on("change", (_e, cx) => this.edited(cx));
    if (select) this.editor.set_selected_range(select);
    if (focus) this.editor.focus();
    try { localStorage.setItem("open", note.name); } catch {}
    cx.notify();
  }

  /** Saves and closes the open note; a new note left empty is dropped. */
  leave(cx) {
    const note = this.current;
    if (!note) return;
    if (this.dirty()) {
      const text = note.text;
      cx.spawn(async (cx) => {
        try { await this.write(note, text); } catch (e) { this.error = `Couldn't save: ${e?.message ?? e}`; }
        cx.notify();
      });
    }
    if (note.disk === null && !note.text.trim()) this.notes = this.notes.filter((n) => n !== note);
    this.editor?.release();
    this.editor = null;
    this.current = null;
    this.confirmDelete = false;
    try { localStorage.removeItem("open"); } catch {}
    cx.notify();
  }

  reopenLast(cx) {
    let name = null;
    try { name = localStorage.getItem("open"); } catch {}
    const note = name && this.notes.find((n) => n.name === name);
    if (note) this.open(cx, note, null, false);
  }

  /**
   * @param initial Starting text
   */
  create(cx, initial = "") {
    let name = newName(), i = 2;
    while (this.notes.some((n) => n.name === name)) name = newName().replace(/\.md$/, `-${i++}.md`);
    const note = { name, text: initial, disk: null, mtime: Date.now() };
    this.notes.push(note);
    this.open(cx, note);
    this.editor.set_selected_range({ start: initial.length, end: initial.length });
    if (initial) this.changedAt = Date.now();
  }

  /** Enter in the search box opens the top match, or starts a note titled with the search text. */
  submitSearch(cx) {
    const q = this.query.trim();
    const first = this.shown()[0];
    if (first && q) {
      const term = termsOf(q)[0];
      const at = first.text.toLowerCase().indexOf(term);
      this.open(cx, first, at >= 0 ? { start: at, end: at + term.length } : null);
    } else if (q) {
      this.search.set_value("");
      this.query = "";
      this.create(cx, `# ${q}\n\n`);
    }
  }

  remove(cx) {
    const note = this.current;
    if (!note) return;
    const onDisk = note.disk !== null;
    this.notes = this.notes.filter((n) => n !== note);
    note.text = "";
    note.disk = null;
    this.leave(cx);
    if (!onDisk) return;
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", TRASH_SCRIPT, "sh", this.dir, note.name]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) notify({ title: "Couldn't delete note", body: r.stderr.trim(), level: "error" });
      else notify({ title: "Note moved to trash", body: `${this.dir.replace(home(), "~")}/.trash/${note.name}`, level: "info", timeout: 5000 });
      await this.load(cx);
    });
  }

  async close(_cx) {
    this.closed = true;
    this.watch?.cancel();
    if (this.dirty()) await writeTextFile(this.path(this.current), this.current.text, this.current.disk).catch(() => {});
  }

  button(t, id, label, action, { color = t.muted, danger = false } = {}) {
    return div().id(id).px(8).h(24).flex().flex_none().items_center().rounded(6).text_size(13)
      .bg(danger ? t.blocked : t.surface).text_color(danger ? t.background : color)
      .hover((s) => (danger ? s.opacity(0.88) : s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); cx.notify(); })
      .child(label);
  }

  noteRow(t, note, terms) {
    const sub = terms.length ? snippet(note.text, terms[0]) || subtitleOf(note.text) : subtitleOf(note.text);
    return v_flex().id(`note-${note.name}`).px(10).py(7).gap(2).rounded(7).flex_none()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        const at = terms.length ? note.text.toLowerCase().indexOf(terms[0]) : -1;
        this.open(cx, note, at >= 0 ? { start: at, end: at + terms[0].length } : null);
      })
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(titleOf(note.text)))
        .child(div().flex_none().text_size(12).text_color(t.dim).child(span(Date.now() - note.mtime))))
      .when(Boolean(sub), (el) => el.child(div().truncate().text_size(13).text_color(terms.length ? t.muted : t.dim).child(sub)));
  }

  listView(t) {
    const terms = termsOf(this.query);
    const shown = this.shown();
    const total = this.notes.filter((n) => n.disk !== null).length;
    const status = this.error ?? (!this.loaded ? "Loading notes…"
      : terms.length ? `${shown.length} of ${total} note${total === 1 ? "" : "s"}`
      : `${total} note${total === 1 ? "" : "s"}`);
    return v_flex().size_full().min_h(0)
      .child(v_flex().p(10).gap(8).flex_none().border_b(1).border_color(t.border)
        .child(h_flex().items_center().justify_between()
          .child(h_flex().gap(6).items_center().text_color(t.foreground)
            .child(svg(ICON).size(14))
            .child(div().font_semibold().child("Scratchpad")))
          .child(h_flex().gap(2)
            .child(this.button(t, "folder", "Folder", () => exec("open", [this.dir]).catch(() => {})))
            .child(this.button(t, "new", "New", (cx) => this.create(cx), { color: t.accent }))))
        .child(Input.new(this.search).h(32).flex_none().px(10).rounded(8).border_1().border_color(t.input)
          .bg(t.background).text_size(14).text_color(t.foreground))
        .child(div().text_size(12).text_color(this.error ? t.blocked : t.dim).child(status)))
      .child(v_flex().id("note-list").flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(1)
        .children(shown.map((n) => this.noteRow(t, n, terms)))
        .when(this.loaded && shown.length === 0, (el) => el.child(div().p(10).text_size(13).text_color(t.dim)
          .child(terms.length ? "No matches. Press Enter to start a note with this title." : "No notes yet. Click New to start one."))));
  }

  noteView(t) {
    const note = this.current;
    const state = this.saving ? "Saving…" : this.dirty() ? "Edited" : note.disk === null ? "Empty" : "Saved";
    const preview = this.mode === "preview";
    return v_flex().size_full().min_h(0)
      .child(v_flex().px(6).py(6).gap(2).flex_none().border_b(1).border_color(t.border)
        .child(h_flex().gap(2).items_center()
          .child(this.button(t, "back", "‹ Notes", (cx) => this.leave(cx)))
          .child(div().flex_1())
          .when(!this.confirmDelete, (el) => el
            .child(this.button(t, "mode", preview ? "Edit" : "Preview", (cx) => {
              this.mode = preview ? "edit" : "preview";
              if (!preview) this.save(cx); else this.editor?.focus();
            }))
            .child(this.button(t, "delete", "Delete", () => { this.confirmDelete = true; })))
          .when(this.confirmDelete, (el) => el
            .child(this.button(t, "delete-keep", "Keep", () => { this.confirmDelete = false; }))
            .child(this.button(t, "delete-confirm", "Delete note", (cx) => this.remove(cx), { danger: true }))))
        .child(h_flex().px(4).gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(titleOf(note.text)))
          .child(div().flex_none().text_size(12).text_color(this.error ? t.blocked : t.dim).child(this.error ?? state))))
      .child(preview
        ? div().id("preview").flex_1().min_h(0).overflow_y_scrollbar().px(14).py(12).text_size(14).line_height("22px")
          .text_color(t.foreground)
          .child(note.text.trim() ? TextView.markdown(`md-${note.name}`, note.text).selectable(true)
            : div().text_color(t.dim).child("Nothing here yet."))
        : div().flex_1().min_h(0).px(6).py(6).bg(t.background).child(Editor.new(this.editor).size_full()));
  }

  render(_cx) {
    const t = theme();
    return v_flex().id("root").size_full().min_h(0).bg(t.surface).text_size(15)
      .child(this.current && this.editor ? this.noteView(t) : this.listView(t));
  }
}
