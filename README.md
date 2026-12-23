# pi-git-safeguard

A [pi](https://pi.dev/) extension that gates git
and GitHub CLI **write operations** behind explicit user approval — so the agent
can't autonomously `git commit`, `git push`, open or merge PRs, force-delete
branches, or rewrite history without you saying so.

Read-only commands (`git status`, `git diff`, `git log`, `gh pr view`, ...) are
never blocked.

## What gets blocked

**git:**
`commit` · `push` · `rebase` · `reset --hard/--keep/--merge` · `revert` ·
`cherry-pick` · `merge` · `am` · `apply` · `tag -d` ·
`branch -d/-D/-m/-M` · `stash drop/clear` · `update-ref` ·
`symbolic-ref --delete`

**GitHub CLI (`gh`):**
`pr create/merge/edit/close/ready` · `pr review --approve/--request-changes` ·
`issue create/edit/close` · `repo delete`

## Behavior

- **Interactive (TUI/RPC):** when the agent calls `bash` with a blocked command,
  a dialog asks you to **Allow once**, **Allow for this session**,
  **Always allow in this folder**, or **Block**. If the dialog times out
  after 30s, the command is blocked (fail-safe).
- **Non-interactive (`pi -p`):** matched commands are **hard-blocked** — unless a
  persisted folder approval covers the operation (see below).
- **Allow-once:** approving a command permits that exact command for a brief
  follow-up window (some git operations retry), then the guard re-arms.

## Approvals

The dialog offers four choices, from narrowest to widest scope:

| Choice                       | Scope                                                                     |
| ---------------------------- | ------------------------------------------------------------------------- |
| **Allow once**               | This exact command, for a 2-minute follow-up window, then the guard re-arms |
| **Allow for this session**   | This operation category (e.g. all `git push` variants) for the rest of the running pi session — in-memory, gone when pi exits |
| **Always allow in this folder** | This operation category permanently in the folder the session runs in — persisted, applies to future sessions including `pi -p` runs |
| **Block**                    | Deny the command                                                          |

Folder approvals are stored in
`~/.pi/agent/git-safeguard-allowlist.json` (override the location with
`PI_GIT_SAFEGUARD_ALLOWLIST_FILE`), keyed by absolute folder path:

```json
{
  "/Volumes/dev/my-project": ["git push", "git commit"]
}
```

### Reviewing and revoking approvals

```
/git-safeguard              # list session + folder approvals
/git-safeguard revoke session     # clear all session approvals
/git-safeguard revoke folder      # remove this folder's persisted approvals
/git-safeguard revoke git push    # revoke a label from both scopes
```

Or edit/delete the allowlist file directly. The file is plain user-owned
config — anyone (or anything) with write access to it can grant themselves
permissions, so don't let agents write to it.

## Configuration

| Env var                            | Effect                                       |
| ---------------------------------- | -------------------------------------------- |
| _(unset)_                          | Guard active — block mode (default)          |
| `PI_GIT_SAFEGUARD=warn`            | Only notify instead of blocking (audit mode) |
| `PI_GIT_SAFEGUARD=off`             | Disable the guard entirely                   |
| `PI_GIT_SAFEGUARD_ALLOWLIST_FILE`  | Override the folder-approval allowlist path  |

Example:

```bash
PI_GIT_GUARD=off pi -p "ship it"
```

## Per-call approval timeout

Two modes, chosen per command by prefixing it with an env assignment — the
guard reads the value from the command string:

- **Opportunistic** (default, 30s): the dialog waits 30s for approval; if you're
  not there it blocks and the command can be re-run later.
- **Blocking** (`0`): the command needs approval now — the dialog waits
  indefinitely instead of timing out.

A custom value (e.g. `60000`) widens the opportunistic window.

```bash
PI_GIT_SAFEGUARD_APPROVAL_TIMEOUT_MS=0 git push        # blocking — wait for approval
PI_GIT_SAFEGUARD_APPROVAL_TIMEOUT_MS=60000 git push   # opportunistic, 60s window
```

## Install

With pi:

```bash
pi install npm:pi-git-safeguard
```

Or try it once without installing:

```bash
pi -e npm:pi-git-safeguard
```

Manual install: copy `src/index.ts` to `~/.pi/agent/extensions/git-safeguard.ts`.

## Uninstall / disable

```bash
pi remove npm:pi-git-safeguard   # if installed as a package
PI_GIT_SAFEGUARD=off      # per-run disable
```

## How it works

Subscribes to the `tool_call` event and inspects `bash` tool calls. If the
command matches a blocked pattern and no session/folder approval covers it,
and the mode is `block`:

- with UI → `ctx.ui.select()` approval dialog (30s timeout → block)
- without UI → returns `{ block: true, reason }` (unless a persisted folder
  approval covers the command)

Also registers the `/git-safeguard` command for listing and revoking approvals.

**Note on matching:** patterns run against the raw command string, so a write
command mentioned inside a string (e.g. `echo "git commit"`) is also gated.
This fail-safe overblocking is intentional — when in doubt, ask the user.

## Development

```bash
npm install
npm run check     # typecheck + tests
```

## License

[MIT](./LICENSE) © saif71
