/**
 * Handler-level tests for the pi-git-safeguard extension.
 *
 * Run: node test/handler.test.mjs
 *
 * Loads the real extension (default export) via jiti — same loader pi uses —
 * and fires synthetic `tool_call` events at it. No pi process, no LLM, and no
 * git command is ever executed.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const mod = await jiti.import("../src/index.ts");
const { default: gitGuardExtension } = mod;

/**
 * Wire up the extension with a fake ExtensionAPI and return helpers
 * for firing tool_call events and invoking registered commands.
 */
function harness(env = {}) {
  const handlers = {};
  const commands = {};
  const pi = {
    on(event, handler) {
      handlers[event] = handler;
    },
    registerCommand(name, options) {
      commands[name] = options;
    },
  };

  const origEnv = process.env.PI_GIT_SAFEGUARD;
  if ("PI_GIT_SAFEGUARD" in env)
    process.env.PI_GIT_SAFEGUARD = env.PI_GIT_SAFEGUARD;
  else delete process.env.PI_GIT_SAFEGUARD;

  gitGuardExtension(pi);

  if (origEnv === undefined) delete process.env.PI_GIT_SAFEGUARD;
  else process.env.PI_GIT_SAFEGUARD = origEnv;

  return {
    fire: async (toolName, input, ctx) =>
      handlers.tool_call?.(
        { type: "tool_call", toolCallId: "test", toolName, input },
        ctx,
      ),
    runCommand: async (name, args, cmdCtx) => commands[name]?.handler(args, cmdCtx),
    hasHandlers: Object.keys(handlers).length > 0,
    hasCommand: (name) => name in commands,
  };
}

/**
 * Point the extension at a test allowlist file for the duration of `fn`,
 * restoring the environment afterwards.
 */
async function withAllowlistFile(file, fn) {
  const varName = "PI_GIT_SAFEGUARD_ALLOWLIST_FILE";
  const orig = process.env[varName];
  if (file === undefined) delete process.env[varName];
  else process.env[varName] = file;
  try {
    return await fn();
  } finally {
    if (orig === undefined) delete process.env[varName];
    else process.env[varName] = orig;
  }
}

/** Fresh temp project dir + allowlist file, cleaned up via the returned fn. */
function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-safeguard-test-"));
  return {
    project: path.join(dir, "proj"),
    allowFile: path.join(dir, "allowlist.json"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function uiHarness({ selectResult, cwd = "/tmp/proj" } = {}) {
  const calls = [];
  const h = harness();
  const ctx = {
    hasUI: true,
    cwd,
    ui: {
      select: async (title, options, opts) => {
        calls.push({ title, options, opts });
        return typeof selectResult === "function"
          ? selectResult(calls.length)
          : selectResult;
      },
      notify() {},
    },
  };
  return { h, ctx, calls };
}

const noUI = { hasUI: false, cwd: "/tmp/proj", ui: { notify() {} } };

/** Test registry — run sequentially, then print a summary. */
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---- handler wiring ----

test("registers a tool_call handler", async () => {
  const h = harness();
  assert.ok(h.hasHandlers, "expected pi.on('tool_call', ...) to be called");
});

test("registers the /git-safeguard command", async () => {
  assert.ok(harness().hasCommand("git-safeguard"));
});

test("PI_GIT_SAFEGUARD=off registers nothing", async () => {
  const h = harness({ PI_GIT_SAFEGUARD: "off" });
  assert.equal(h.hasHandlers, false);
  assert.equal(h.hasCommand("git-safeguard"), false);
});

// ---- non-interactive (no UI) ----

test("blocks git push (non-interactive)", async () => {
  const h = harness();
  const result = await h.fire(
    "bash",
    { command: "git push origin main" },
    noUI,
  );
  assert.equal(result.block, true);
  assert.ok(result.reason.includes("git push"), result.reason);
});

test("blocks git commit (non-interactive)", async () => {
  const h = harness();
  const result = await h.fire(
    "bash",
    { command: "git commit -m 'test'" },
    noUI,
  );
  assert.equal(result.block, true);
});

test("allows read-only git log", async () => {
  const h = harness();
  const result = await h.fire("bash", { command: "git log --oneline" }, noUI);
  assert.equal(result, undefined);
});

test("ignores non-bash tools entirely", async () => {
  const h = harness();
  const result = await h.fire(
    "write",
    { path: "x", content: "git push" },
    noUI,
  );
  assert.equal(result, undefined);
});

test("warn mode notifies but does not block", async () => {
  const notifications = [];
  const h = harness({ PI_GIT_SAFEGUARD: "warn" });
  const result = await h.fire(
    "bash",
    { command: "git push" },
    {
      hasUI: false,
      cwd: "/tmp/proj",
      ui: { notify: (msg, type) => notifications.push({ msg, type }) },
    },
  );
  assert.equal(result, undefined);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].type, "warning");
});

test("folder approval permits non-interactive runs", async () => {
  const ws = makeTempWorkspace();
  try {
    await withAllowlistFile(ws.allowFile, async () => {
      mod.addFolderAllow(ws.allowFile, ws.project, "git push");
      const h = harness();
      const result = await h.fire("bash", { command: "git push" }, {
        hasUI: false,
        cwd: ws.project,
        ui: { notify() {} },
      });
      assert.equal(result, undefined);
    });
  } finally {
    ws.cleanup();
  }
});

// ---- interactive (UI) ----

test("dialog offers allow-once, session, folder, and block options", async () => {
  const { h, ctx, calls } = uiHarness({ selectResult: "Block this command" });
  await h.fire("bash", { command: "git push" }, ctx);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].options[0].startsWith("Allow once"));
  assert.ok(calls[0].options[1].startsWith("Allow for this session"));
  assert.ok(calls[0].options[2].startsWith("Always allow in this folder"));
  assert.equal(calls[0].options[3], "Block this command");
  assert.ok(
    calls[0].opts.timeout > 0,
    "dialog should have a fail-safe timeout",
  );
});

test("PI_GIT_SAFEGUARD_APPROVAL_TIMEOUT_MS=0 → no dialog timeout (waits indefinitely)", async () => {
  const { h, ctx, calls } = uiHarness({ selectResult: "Block this command" });
  await h.fire(
    "bash",
    { command: "PI_GIT_SAFEGUARD_APPROVAL_TIMEOUT_MS=0 git push" },
    ctx,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.timeout, 0);
});

test("PI_GIT_SAFEGUARD_APPROVAL_TIMEOUT_MS=60000 → that many milliseconds", async () => {
  const { h, ctx, calls } = uiHarness({ selectResult: "Block this command" });
  await h.fire(
    "bash",
    { command: "PI_GIT_SAFEGUARD_APPROVAL_TIMEOUT_MS=60000 git push" },
    ctx,
  );
  assert.equal(calls[0].opts.timeout, 60000);
});

test("no timeout env var → fail-safe default", async () => {
  const { h, ctx, calls } = uiHarness({ selectResult: "Block this command" });
  await h.fire("bash", { command: "git push" }, ctx);
  assert.ok(
    calls[0].opts.timeout > 0,
    "should fall back to the fail-safe default",
  );
});

test("timeout env var not leading the command → still extracted", async () => {
  const { h, ctx, calls } = uiHarness({ selectResult: "Block this command" });
  await h.fire(
    "bash",
    { command: "cd . && PI_GIT_SAFEGUARD_APPROVAL_TIMEOUT_MS=0 git push" },
    ctx,
  );
  assert.equal(calls[0].opts.timeout, 0);
});

test("env-var name embedded in a longer word → not matched (default)", async () => {
  const { h, ctx, calls } = uiHarness({ selectResult: "Block this command" });
  await h.fire(
    "bash",
    { command: "NOTPI_GIT_SAFEGUARD_APPROVAL_TIMEOUT_MS=5 git push" },
    ctx,
  );
  assert.ok(
    calls[0].opts.timeout > 0,
    "a longer identifier must not set the timeout",
  );
});

test("user approves → command allowed", async () => {
  const { h, ctx } = uiHarness({ selectResult: 'Allow once: "git push"' });
  const result = await h.fire("bash", { command: "git push" }, ctx);
  assert.equal(result, undefined);
});

test("user blocks → blocked with reason", async () => {
  const { h, ctx } = uiHarness({ selectResult: "Block this command" });
  const result = await h.fire("bash", { command: "git push" }, ctx);
  assert.equal(result.block, true);
  assert.ok(!result.reason.includes("timed out"));
});

test("dialog timeout → blocked (fail-safe)", async () => {
  const { h, ctx } = uiHarness({ selectResult: undefined });
  const result = await h.fire("bash", { command: "git push" }, ctx);
  assert.equal(result.block, true);
  assert.ok(result.reason.includes("timed out"));
});

test("allow-once window: approved command replays once, then re-arms", async () => {
  let call = 0;
  const { h, ctx } = uiHarness({
    selectResult: () =>
      ++call === 1 ? 'Allow once: "git push"' : "Block this command",
  });
  const cmd = { command: "git push origin main" };

  const first = await h.fire("bash", cmd, ctx); // user approves
  assert.equal(first, undefined);

  const replay = await h.fire("bash", cmd, ctx); // within window, no prompt
  assert.equal(replay, undefined);

  const third = await h.fire("bash", cmd, ctx); // window consumed → prompt → block
  assert.equal(third.block, true);
});

test("different command after approval still prompts", async () => {
  let call = 0;
  const { h, ctx } = uiHarness({
    selectResult: () => (++call === 1 ? "Allow once" : "Block this command"),
  });
  await h.fire("bash", { command: "git commit -m a" }, ctx); // approve
  const result = await h.fire("bash", { command: "git push" }, ctx); // new cmd → prompt
  assert.equal(result.block, true);
});

// ---- session scope ----

test("session approval skips prompts for the label all session", async () => {
  const { h, ctx, calls } = uiHarness({
    selectResult: "Allow for this session: git push",
  });
  const first = await h.fire("bash", { command: "git push" }, ctx);
  assert.equal(first, undefined);

  // A different command of the same label runs without a new prompt.
  const second = await h.fire("bash", { command: "git push --force origin x" }, ctx);
  assert.equal(second, undefined);
  assert.equal(calls.length, 1, "should not prompt again after session approval");
});

test("session approval is label-scoped", async () => {
  let call = 0;
  const { h, ctx } = uiHarness({
    selectResult: () =>
      ++call === 1
        ? "Allow for this session: git push"
        : "Block this command",
  });
  await h.fire("bash", { command: "git push" }, ctx); // approve session-wide
  const result = await h.fire("bash", { command: "git commit -m x" }, ctx); // other label → prompt
  assert.equal(result.block, true);
});

// ---- folder scope ----

test("folder approval persists and applies without prompting", async () => {
  const ws = makeTempWorkspace();
  try {
    await withAllowlistFile(ws.allowFile, async () => {
      const first = uiHarness({
        selectResult: "Always allow in this folder: git push",
        cwd: ws.project,
      });
      const allowed = await first.h.fire("bash", { command: "git push" }, first.ctx);
      assert.equal(allowed, undefined);

      const saved = JSON.parse(fs.readFileSync(ws.allowFile, "utf8"));
      assert.deepEqual(saved[path.resolve(ws.project)], ["git push"]);

      // A fresh extension instance (new pi session) honors the persisted grant.
      const second = uiHarness({ selectResult: "Block this command", cwd: ws.project });
      const result = await second.h.fire(
        "bash",
        { command: "git push --force origin main" },
        second.ctx,
      );
      assert.equal(result, undefined);
      assert.equal(second.calls.length, 0, "persisted grant should skip the dialog");
    });
  } finally {
    ws.cleanup();
  }
});

test("folder approval is scoped to its folder", async () => {
  const ws = makeTempWorkspace();
  try {
    await withAllowlistFile(ws.allowFile, async () => {
      const h = harness();
      const result = await h.fire("bash", { command: "git push" }, {
        hasUI: false,
        cwd: path.join(ws.project, "subdir"),
        ui: { notify() {} },
      });
      assert.equal(result.block, true, "other folders must stay blocked");
    });
  } finally {
    ws.cleanup();
  }
});

test("corrupt allowlist file is treated as empty", async () => {
  const ws = makeTempWorkspace();
  try {
    fs.mkdirSync(path.dirname(ws.allowFile), { recursive: true });
    fs.writeFileSync(ws.allowFile, "{ not json", "utf8");
    await withAllowlistFile(ws.allowFile, async () => {
      const { h, ctx, calls } = uiHarness({
        selectResult: "Block this command",
        cwd: ws.project,
      });
      const result = await h.fire("bash", { command: "git push" }, ctx);
      assert.equal(result.block, true);
      assert.equal(calls.length, 1, "corrupt allowlist must not auto-approve");
    });
  } finally {
    ws.cleanup();
  }
});

// ---- /git-safeguard command ----

function commandHarness({ cwd = "/tmp/proj" } = {}) {
  const notifications = [];
  const { h } = uiHarness({ cwd });
  const cmdCtx = {
    cwd,
    ui: { notify: (msg, type) => notifications.push({ msg, type }) },
  };
  return { h, cmdCtx, notifications };
}

test("/git-safeguard list shows session and folder grants", async () => {
  const ws = makeTempWorkspace();
  try {
    await withAllowlistFile(ws.allowFile, async () => {
      const { h, ctx } = uiHarness({
        selectResult: (n) => (n === 1 ? "Allow for this session: git push" : "Always allow in this folder: git commit"),
        cwd: ws.project,
      });
      await h.fire("bash", { command: "git push" }, ctx); // session grant
      await h.fire("bash", { command: "git commit -m x" }, ctx); // folder grant

      const { cmdCtx, notifications } = commandHarness({ cwd: ws.project });
      await h.runCommand("git-safeguard", "list", cmdCtx);
      const text = notifications.map((n) => n.msg).join("\n");
      assert.ok(text.includes("git push"), text);
      assert.ok(text.includes("git commit"), text);
      assert.ok(text.includes(ws.allowFile), text);
    });
  } finally {
    ws.cleanup();
  }
});

test("/git-safeguard revoke session clears session grants", async () => {
  const { h, ctx, calls } = uiHarness({
    selectResult: (n) =>
      n === 1 ? "Allow for this session: git push" : "Block this command",
  });
  await h.fire("bash", { command: "git push" }, ctx); // grant

  const { cmdCtx } = commandHarness();
  await h.runCommand("git-safeguard", "revoke session", cmdCtx);

  const result = await h.fire("bash", { command: "git push" }, ctx);
  assert.equal(result.block, true, "after revoke the guard must prompt again");
  assert.equal(calls.length, 2);
});

test("/git-safeguard revoke folder removes persisted grant", async () => {
  const ws = makeTempWorkspace();
  try {
    await withAllowlistFile(ws.allowFile, async () => {
      let call = 0;
      const { h, ctx, calls } = uiHarness({
        selectResult: () =>
          ++call === 1
            ? "Always allow in this folder: git push"
            : "Block this command",
        cwd: ws.project,
      });
      await h.fire("bash", { command: "git push" }, ctx); // persisted grant

      const { cmdCtx } = commandHarness({ cwd: ws.project });
      await h.runCommand("git-safeguard", "revoke folder", cmdCtx);
      assert.deepEqual(JSON.parse(fs.readFileSync(ws.allowFile, "utf8")), {});

      const result = await h.fire("bash", { command: "git push" }, ctx);
      assert.equal(result.block, true, "after revoke the guard must prompt again");
      assert.equal(calls.length, 2);
    });
  } finally {
    ws.cleanup();
  }
});

test("/git-safeguard revoke <label> clears both scopes", async () => {
  const ws = makeTempWorkspace();
  try {
    await withAllowlistFile(ws.allowFile, async () => {
      mod.addFolderAllow(ws.allowFile, ws.project, "git push");
      const { h, ctx, calls } = uiHarness({
        selectResult: "Allow for this session: git push",
        cwd: ws.project,
      });
      await h.fire("bash", { command: "git push" }, ctx); // session grant

      const { cmdCtx } = commandHarness({ cwd: ws.project });
      await h.runCommand("git-safeguard", "revoke git push", cmdCtx);

      const saved = JSON.parse(fs.readFileSync(ws.allowFile, "utf8"));
      assert.equal(saved[path.resolve(ws.project)], undefined);

      const second = uiHarness({
        selectResult: "Block this command",
        cwd: ws.project,
      });
      const result = await second.h.fire("bash", { command: "git push" }, second.ctx);
      assert.equal(result.block, true, "after revoke the guard must prompt again");
      assert.equal(second.calls.length, 1);
    });
  } finally {
    ws.cleanup();
  }
});

test("/git-safeguard with unknown subcommand warns", async () => {
  const { h, cmdCtx, notifications } = commandHarness();
  await h.runCommand("git-safeguard", "frobnicate", cmdCtx);
  assert.equal(notifications[0].type, "warning");
});

// ---- run ----

let passed = 0;
let failed = 0;

console.log("handler tests:");
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err.message}`);
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
