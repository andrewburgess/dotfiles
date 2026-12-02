---
name: workstreams
description: >-
  Create and manage Herdr workstreams: a home folder under ~/.herdr/streams that groups one unit of work's worktrees
  across repositories, with an AGENTS.md and notes. Use when asked to start or create a workstream, spin work off into
  one ("spin this off", "cut a worktree for the fix"), add a repository or worktree to one, attach an existing checkout,
  find a workstream's home or space, or list or archive workstreams.
---

# Workstreams

A workstream is one unit of work, usually a popularlab/product issue or an epic, that can span repositories. Its home
folder holds `AGENTS.md` (plus a `CLAUDE.md` that imports it), `.context/notes.md` (a short `## Now` status the Herdr
sidebar shows, then the running log), and
`stream.json`, which lists its worktrees. The `workstreams` Herdr mod reads the same files.

Run everything through the script; don't edit `stream.json` by hand:

```sh
~/.claude/skills/workstreams/bin/herdr-stream --help
```

## Rules

- Keys are lowercase: the issue number plus a short slug (`7258-growthbook`), or a name for work without an issue
  (`hugo-cli`). A key never changes; `set` gives a workstream its issue or a new title later.
- The sidebar shows the title. When the issue's title runs past about 40 characters, pass a shorter `--title` in
  sentence case ("Admin middleware rejections", not "Admin async middleware rejections kill API workers").
- Name branches by the repository's conventions (the `hugo:create-branch` skill), then pass them with `--branch`. The
  script never invents a branch name. Repositories in one workstream usually share a branch name.
- `--base` defaults to the remote's HEAD branch (`dev` in the app repositories). Use `stage` for something that must
  ship with the next deployment and `master` for a production hotfix.
- Worktrees go where the Herdr worktree mod puts them (`~/.herdr/worktrees/<repo>/<branch slug>`), so either tool finds
  the other's.
- A stack normally uses one worktree per repository that moves between its branches. Add a second worktree for a layer
  only when layers are worked on at the same time.
- The script makes spaces without focusing them. Start agents in a space the way the global Herdr rules say
  (`hc run --bg --outlive-parent --label herdr.space=<id>`, from this session's terminal); `herdr-stream space <key>
  --repo <r>` or `--home` prints the id.
- Nothing here deletes work: `detach` and `archive` leave worktrees, branches and spaces alone. Removing a worktree is
  a separate, confirmed step.
- `AGENTS.md` belongs to the user except the block between the `herdr-stream:worktrees` markers, which `sync` rewrites.
  In `.claude/settings.local.json` the script owns only `permissions.additionalDirectories` and the
  `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD` env entry, which lets Claude load each worktree's own instructions.

## Spin off

Spinning off hands work found in this session (usually an investigation in a shared checkout) to a fresh agent in its
own workstream. This session, its space and its agent stay where they are.

1. Settle the key, the repositories, the branch and the base. Ask only for what the conversation doesn't already answer.
2. Make the workstream with its worktrees: `herdr-stream new <key> [--issue N] --repo <r> --branch '<b>' --base <base>`,
   plus `add` for each further repository.
3. Write `.context/handoff-<YYYY-MM-DD>.md` in the home for a reader who has none of this conversation: the goal, what's
   confirmed (with the IDs, links, commands and output that matter), the suspected cause, what was ruled out, and the
   next step. Rewrite `## Now` in `.context/notes.md` to match.
4. Start the agent where the changes happen, since Herdr's Review panel and git tools follow its folder. Launch with
   `hc run --bg --outlive-parent --label herdr.space=<id> --cwd <dir> --name <key, up to 32 characters>`:
   - One repository: `<id>` from `herdr-stream space <key> --repo <r>`, `<dir>` the worktree, and the command
     `claude "Read <home>/AGENTS.md and <home>/.context/handoff-<date>.md, then continue from the handoff's next step." --add-dir <home>`.
     Keep the prompt before `--add-dir`, which takes every argument after it.
   - Several repositories: a lead in the home, which starts workers in the worktrees. `<id>` from
     `herdr-stream space <key> --home`, `<dir>` the home, and the command
     `claude "Read .context/handoff-<date>.md, then continue from its next step."`

   Close the space's first shell tab and name the agent's tab, as the global Herdr rules say.
5. Tell the user the workstream's key and the agent's name.
