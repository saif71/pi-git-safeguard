/**
 * pi-git-safeguard — a pi coding-agent extension
 *
 * Blocks git write operations and GitHub CLI mutations unless the user
 * explicitly approves them in an interactive session. In non-interactive
 * mode (`pi -p` / `--print`), every matched command is hard-blocked unless
 * a persisted folder approval covers it.
 *
 * @license MIT
 */

import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";

export const EXTENSION_NAME = "pi-git-safeguard";

/** What to do when a blocked command is detected. */
export type GuardMode = "block" | "warn" | "off";

/** A git/gh operation this extension considers a "write". */
export interface BlockedCommand {
  /** Human-readable category, e.g. "git commit" or "gh pr merge". */
  label: string;
  /** Regex matched against the full bash command string. */
  pattern: RegExp;
}

/**
 * Patterns matching git/GH write operations. Read-only commands
 * (status, diff, log, show, branch list, stash list, tag list, etc.)
 * never match and are never blocked.
 */
export const BLOCKED_COMMANDS: BlockedCommand[] = [
  // git commit / push
  { label: "git commit", pattern: /\bgit\s+commit\b/i },
  { label: "git push", pattern: /\bgit\s+push\b/i },
  // git rebase
  { label: "git rebase", pattern: /\bgit\s+rebase\b/i },
  // destructive resets
  {
    label: "git reset --hard/--keep/--merge",
    pattern: /\bgit\s+reset\s+--(?:hard|keep|merge)\b/i,
  },
  // history-rewriting commands
  { label: "git revert", pattern: /\bgit\s+revert\b/i },
  { label: "git cherry-pick", pattern: /\bgit\s+cherry-pick\b/i },
  { label: "git merge", pattern: /\bgit\s+merge\b/i },
  { label: "git am", pattern: /\bgit\s+am\b/i },
  { label: "git apply (patch)", pattern: /\bgit\s+apply\b/i },
  // ref mutation
  { label: "git tag delete", pattern: /\bgit\s+tag\s+(?:-d|--delete)\b/i },
  {
    label: "git branch delete/rename",
    pattern:
      /\bgit\s+branch\s+(?:-d|-D|-m|-M|--delete|--force-delete|--move)\b/i,
  },
  {
    label: "git stash drop/clear",
    pattern: /\bgit\s+stash\s+(?:drop|clear)\b/i,
  },
  { label: "git update-ref", pattern: /\bgit\s+update-ref\b/i },
  {
    label: "git symbolic-ref --delete",
    pattern: /\bgit\s+symbolic-ref\s+--delete\b/i,
  },
  { label: "git gc --aggressive", pattern: /\bgit\s+gc\b[^\n]*--aggressive/i },
  // gh CLI mutations
  {
    label: "gh pr create/merge/edit/close/ready",
    pattern: /\bgh\s+pr\s+(?:create|merge|edit|close|ready)\b/i,
  },
  {
    label: "gh pr review --approve/--request-changes",
    pattern: /\bgh\s+pr\s+review\b[^\n]*--(?:approve|request-changes)/i,
  },
  {
    label: "gh issue create/edit/close",
    pattern: /\bgh\s+issue\s+(?:create|edit|close)\b/i,
  },
  { label: "gh repo delete", pattern: /\bgh\s+repo\s+delete\b/i },
];

/** Minutes a one-shot "allow once" bypass stays valid. */
const ALLOW_ONCE_TIMEOUT_MS = 2 * 60 * 1000;

/** How long the interactive approval dialog stays open before defaulting to block. */
const DIALOG_TIMEOUT_MS = 30_000;

/** Env var whose `NAME=<ms>` assignment in a command sets that call's dialog timeout. */
export const APPROVAL_TIMEOUT_ENV = "PI_GIT_SAFEGUARD_APPROVAL_TIMEOUT_MS";

const APPROVAL_TIMEOUT_RE = new RegExp(`\\b${APPROVAL_TIMEOUT_ENV}=(\\d+)`);

/**
 * Dialog timeout for one gated call, from a `PI_GIT_SAFEGUARD_APPROVAL_TIMEOUT_MS=<ms>`
 * assignment in the command string: positive = milliseconds, 0 = no timeout,
 * absent = the default. pi's selector only counts down when timeout > 0.
 */
function approvalTimeoutMs(command: string): number {
  const match = APPROVAL_TIMEOUT_RE.exec(command);
  if (!match) return DIALOG_TIMEOUT_MS;
  return Number(match[1]);
}

/** Dialog option prefixes, matched against the selected choice. */
const OPT_ONCE = "Allow once";
const OPT_SESSION = "Allow for this session";
const OPT_FOLDER = "Always allow in this folder";
const OPT_BLOCK = "Block this command";

/** Env var overriding where the per-folder allowlist is persisted. */
export const ALLOWLIST_FILE_ENV = "PI_GIT_SAFEGUARD_ALLOWLIST_FILE";

/** Resolve the active guard mode from the PI_GIT_SAFEGUARD environment variable. */
export function resolveGuardMode(
  env: NodeJS.ProcessEnv = process.env,
): GuardMode {
  const raw = (env.PI_GIT_SAFEGUARD ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false" || raw === "no")
    return "off";
  if (raw === "warn" || raw === "log") return "warn";
  return "block";
}

/** Check if a bash command matches a blocked git/gh operation. */
export function matchBlockedCommand(command: string): BlockedCommand | null {
  const trimmed = command.trim();
  for (const blocked of BLOCKED_COMMANDS) {
    if (blocked.pattern.test(trimmed)) return blocked;
  }
  return null;
}

/** Absolute folder path used as the allowlist key for a session cwd. */
export function folderKey(cwd: string): string {
  return path.resolve(cwd || process.cwd());
}

/**
 * Path of the persisted per-folder allowlist. Defaults to
 * `<agent dir>/git-safeguard-allowlist.json` (typically
 * `~/.pi/agent/git-safeguard-allowlist.json`); override with
 * PI_GIT_SAFEGUARD_ALLOWLIST_FILE.
 */
export function resolveAllowlistFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = (env[ALLOWLIST_FILE_ENV] ?? "").trim();
  if (override) return override;
  return path.join(getAgentDir(), "git-safeguard-allowlist.json");
}

/** Shape of the persisted allowlist file: absolute folder → allowed labels. */
export type FolderAllowlist = Record<string, string[]>;

/** Load the persisted allowlist; a missing or corrupt file reads as empty. */
export function readFolderAllowlist(file: string): FolderAllowlist {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Object.values(parsed).every(
        (v) => Array.isArray(v) && v.every((s) => typeof s === "string"),
      )
    ) {
      return parsed as FolderAllowlist;
    }
  } catch {
    // Missing or unreadable file — treat as empty.
  }
  return {};
}

/** Atomically write the allowlist file, creating parent directories. */
function writeFolderAllowlist(file: string, allowlist: FolderAllowlist): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(allowlist, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

/** Persist an "always allow <label> in <folder>" approval. */
export function addFolderAllow(
  file: string,
  cwd: string,
  label: string,
): FolderAllowlist {
  const allowlist = readFolderAllowlist(file);
  const key = folderKey(cwd);
  const labels = new Set(allowlist[key] ?? []);
  labels.add(label);
  allowlist[key] = [...labels].sort();
  writeFolderAllowlist(file, allowlist);
  return allowlist;
}

/**
 * Revoke a persisted approval. With a label, removes just that label from
 * the folder's entry; without one, removes the whole folder entry.
 * Returns the updated allowlist.
 */
export function removeFolderAllow(
  file: string,
  cwd: string,
  label?: string,
): FolderAllowlist {
  const allowlist = readFolderAllowlist(file);
  const key = folderKey(cwd);
  if (label === undefined) {
    delete allowlist[key];
  } else {
    const labels = (allowlist[key] ?? []).filter((l) => l !== label);
    if (labels.length) allowlist[key] = labels;
    else delete allowlist[key];
  }
  writeFolderAllowlist(file, allowlist);
  return allowlist;
}

/** Check whether a persisted approval covers this folder and label. */
export function isFolderAllowed(
  allowlist: FolderAllowlist,
  cwd: string,
  label: string,
): boolean {
  return allowlist[folderKey(cwd)]?.includes(label) ?? false;
}

/** Truncate long commands for display in dialogs. */
function preview(command: string, max = 200): string {
  return command.length > max ? `${command.slice(0, max)}…` : command;
}

/** Text shown when the guard blocks or warns about a command. */
function blockedMessage(blocked: BlockedCommand, mode: GuardMode): string {
  const verb = mode === "warn" ? "flagged" : "blocked";
  return (
    `git-safeguard: ${verb} "${blocked.label}". ` +
    `Git Safeguard prevents the agent from running git/gh write operations autonomously. ` +
    `Read-only git commands (status, diff, log, ...) are never blocked. ` +
    `Start pi interactively and approve when prompted, or set PI_GIT_SAFEGUARD=off to disable.`
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export default function gitGuardExtension(pi: ExtensionAPI): void {
  const mode = resolveGuardMode();

  if (mode === "off") return;

  // Window where a previously approved command re-runs without a new prompt.
  let lastAllowed: { command: string; expires: number } | undefined;

  // Labels approved for the rest of this pi session (in-memory).
  const sessionAllowed = new Set<string>();

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash") return;

    const command = String(event.input.command ?? "");
    if (!command) return;

    const blocked = matchBlockedCommand(command);
    if (!blocked) return;

    const key = folderKey(ctx.cwd);
    const allowlistFile = resolveAllowlistFilePath();

    // Approved for this whole session → run without asking.
    if (sessionAllowed.has(blocked.label)) return;

    // Approved always-in-this-folder → run without asking (any mode,
    // including non-interactive `pi -p` runs in that folder).
    if (isFolderAllowed(readFolderAllowlist(allowlistFile), ctx.cwd, blocked.label))
      return;

    // "Allow once": skip the prompt if the same command was just approved.
    if (
      lastAllowed &&
      command === lastAllowed.command &&
      Date.now() < lastAllowed.expires
    ) {
      lastAllowed = undefined; // consume — ask again next time
      return;
    }

    if (mode === "warn") {
      ctx.ui.notify(
        `git-safeguard: ⚠ "${blocked.label}" is a git/gh write operation (warn mode).`,
        "warning",
      );
      return;
    }

    // Interactive: ask the user to approve.
    if (ctx.hasUI) {
      const choice = await ctx.ui.select(
        `git-safeguard: ${blocked.label} detected`,
        [
          `${OPT_ONCE}: "${preview(command)}"`,
          `${OPT_SESSION}: ${blocked.label}`,
          `${OPT_FOLDER}: ${blocked.label}`,
          OPT_BLOCK,
        ],
        { timeout: approvalTimeoutMs(command) },
      );

      if (choice?.startsWith(OPT_ONCE)) {
        lastAllowed = { command, expires: Date.now() + ALLOW_ONCE_TIMEOUT_MS };
        return;
      }

      if (choice?.startsWith(OPT_SESSION)) {
        sessionAllowed.add(blocked.label);
        ctx.ui.notify(
          `git-safeguard: "${blocked.label}" allowed for the rest of this session. ` +
            `Revoke with /git-safeguard revoke session.`,
          "info",
        );
        return;
      }

      if (choice?.startsWith(OPT_FOLDER)) {
        try {
          addFolderAllow(allowlistFile, key, blocked.label);
          ctx.ui.notify(
            `git-safeguard: "${blocked.label}" always allowed in ${key} ` +
              `(saved to ${allowlistFile}). Revoke with /git-safeguard revoke folder.`,
            "info",
          );
        } catch (err) {
          // The user said yes, so honor it for this command even if the
          // persistence failed — but say so.
          ctx.ui.notify(
            `git-safeguard: could not save the folder allowlist (${errorMessage(err)}); ` +
              `allowing this command only.`,
            "error",
          );
        }
        return;
      }

      return {
        block: true,
        reason:
          choice === undefined
            ? `${blockedMessage(blocked, mode)} (approval dialog timed out or was cancelled)`
            : blockedMessage(blocked, mode),
      };
    }

    // Non-interactive: hard-block (unless a folder approval matched above).
    return {
      block: true,
      reason: blockedMessage(blocked, mode),
    };
  });

  pi.registerCommand("git-safeguard", {
    description:
      "git-safeguard: list or revoke session/folder git-write approvals",
    handler: async (args, cmdCtx) => {
      const allowlistFile = resolveAllowlistFilePath();
      const key = folderKey(cmdCtx.cwd);
      const [sub, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const notify = (msg: string, type?: "info" | "warning" | "error") =>
        cmdCtx.ui.notify(msg, type ?? "info");

      if (!sub || sub === "list") {
        const sessionLabels = [...sessionAllowed].sort();
        const folderLabels = readFolderAllowlist(allowlistFile)[key] ?? [];
        notify(
          `git-safeguard session approvals: ${sessionLabels.length ? sessionLabels.join(", ") : "(none)"}`,
        );
        notify(
          `git-safeguard folder approvals for ${key}: ${folderLabels.length ? folderLabels.join(", ") : "(none)"}`,
        );
        notify(`git-safeguard allowlist file: ${allowlistFile}`);
        return;
      }

      if (sub === "revoke") {
        const target = rest.join(" ").trim();
        if (!target) {
          notify(
            "Usage: /git-safeguard revoke session | folder | <label>",
            "warning",
          );
          return;
        }
        if (target === "session") {
          const n = sessionAllowed.size;
          sessionAllowed.clear();
          notify(
            n
              ? `git-safeguard: cleared ${n} session approval(s).`
              : "git-safeguard: no session approvals to clear.",
          );
          return;
        }
        if (target === "folder") {
          const before = readFolderAllowlist(allowlistFile)[key];
          removeFolderAllow(allowlistFile, key);
          notify(
            before
              ? `git-safeguard: removed folder approvals for ${key}.`
              : "git-safeguard: no folder approvals for this folder.",
          );
          return;
        }
        // Revoke a specific label from both scopes.
        const hadSession = sessionAllowed.delete(target);
        const hadFolder = (readFolderAllowlist(allowlistFile)[key] ?? []).includes(
          target,
        );
        if (hadFolder) removeFolderAllow(allowlistFile, key, target);
        notify(
          hadSession || hadFolder
            ? `git-safeguard: revoked "${target}" (${[hadSession && "session", hadFolder && "folder"].filter(Boolean).join(" and ")}).`
            : `git-safeguard: no approval found for "${target}".`,
        );
        return;
      }

      notify(
        `Unknown subcommand "${sub}". Usage: /git-safeguard [list] | /git-safeguard revoke session|folder|<label>`,
        "warning",
      );
    },
  });
}
