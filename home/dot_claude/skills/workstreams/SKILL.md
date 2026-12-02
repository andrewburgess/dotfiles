---
name: workstreams
description: >-
  Create and manage Herdr workstreams: a home folder at ~/.herdr/streams/<key> that groups one unit of work's worktrees
  across repositories, with an AGENTS.md and notes. Use when asked to start or create a workstream, add a repository or
  worktree to one, attach an existing checkout, find a workstream's home or space, or list or archive workstreams.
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
  (`hugo-cli`).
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
