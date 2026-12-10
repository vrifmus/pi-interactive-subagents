import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import parent, { __test__ } from "../pi-extension/subagents/index.ts";
import child from "../pi-extension/subagents/subagent-done.ts";
import { finishStage, latestStageText, markStage, stageFiles, stageHandoffEnabled, watchStage, type StageInboxMessage } from "../pi-extension/subagents/stage-handoff.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-stage-handoff-"));
  const sessionFile = join(dir, "child.jsonl");
  const parentSessionFile = join(dir, "parent.jsonl");
  writeFileSync(sessionFile, '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"unapproved private draft"}]}}\n');
  writeFileSync(parentSessionFile, '{"type":"session"}\n');
  const files = stageFiles(sessionFile);
  markStage(files);
  const abort = new AbortController();
  t.after(() => {
    abort.abort();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, sessionFile, parentSessionFile, files, signal: abort.signal, abort };
}

function env(t: TestContext, entries: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(entries)) {
    const old = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
  }
}

function fakePi() {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const events = new Map<string, (...args: any[]) => any>();
  const pi = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    on: (name: string, handler: (...args: any[]) => any) => events.set(name, handler),
    registerShortcut() {},
    registerMessageRenderer() {},
    sendMessage() { assert.fail("unexpected delivery"); },
  } as unknown as ExtensionAPI;
  return { pi, tools, commands, events };
}

async function until(test: () => boolean) {
  for (let i = 0; i < 250; i++) {
    if (test()) return;
    await sleep(5);
  }
  assert.fail("timed out");
}

test("manual stage is default; explicit opt-in only affects the stage profile", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.dir, "agents"));
  writeFileSync(join(f.dir, "agents", "stage.md"), "---\nname: stage\nauto-exit: false\ninteractive: true\nspawning: false\nsession-mode: lineage-only\n---\nStage profile\n");
  env(t, { PI_CODING_AGENT_DIR: f.dir, PI_STAGE_AUTO_HANDOFF: undefined, PI_DENY_TOOLS: undefined });
  const profile = __test__.loadAgentDefaults("stage");
  assert.equal(profile?.autoExit, false);
  assert.equal(profile?.sessionMode, "lineage-only");
  assert.equal(profile?.interactive, true);
  assert.equal(profile?.spawning, false);
  assert.equal(stageHandoffEnabled("stage", "1"), true);
  assert.equal(stageHandoffEnabled("stage", "true"), false);
  assert.equal(stageHandoffEnabled("worker", "1"), false);
  const p = fakePi();
  parent(p.pi);
  const result = await p.tools.get("subagent").execute("1", { agent: "stage", task: "test", name: "stage" });
  assert.equal(result.details.status, "manual");

  const resumed = await p.tools.get("subagent_resume").execute("2", { sessionPath: f.sessionFile });
  assert.equal(resumed.details.status, "stage_resume_blocked");
});

test("stage blocks both control tools and does not auto-exit or submit on shutdown", async (t) => {
  const f = fixture(t);
  env(t, { PI_SUBAGENT_SESSION: f.sessionFile, PI_SUBAGENT_AUTO_EXIT: "1", PI_SUBAGENT_ACTIVITY_FILE: undefined });
  const p = fakePi();
  child(p.pi);
  const ctx = { shutdown() { assert.fail("unexpected shutdown"); } };
  assert.ok(p.commands.has("stage-finish"));
  for (const name of ["subagent_done", "caller_ping"]) {
    const result = await p.tools.get(name).execute("1", { message: "unapproved" }, undefined, undefined, ctx);
    assert.match(result.content[0].text, /отключена/);
  }
  p.events.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
  p.events.get("session_shutdown")!({ reason: "quit" }, ctx);
  assert.equal(existsSync(`${f.sessionFile}.exit`), false);
  for (const path of [f.files.outbox, f.files.receipt, f.files.close]) assert.equal(existsSync(path), false);
});

test("ordinary child retains both original control-tool paths", async (t) => {
  const f = fixture(t);
  const ordinary = join(f.dir, "ordinary.jsonl");
  env(t, { PI_SUBAGENT_SESSION: ordinary, PI_SUBAGENT_APPROVAL_REQUIRED: undefined, PI_SUBAGENT_ACTIVITY_FILE: undefined });
  const p = fakePi();
  child(p.pi);
  assert.equal(p.commands.has("stage-finish"), false);
  let exits = 0;
  const ctx = { shutdown() { exits++; } };
  await p.tools.get("caller_ping").execute("1", { message: "help" }, undefined, undefined, ctx);
  assert.equal(JSON.parse(readFileSync(`${ordinary}.exit`, "utf8")).type, "ping");
  await p.tools.get("subagent_done").execute("2", {}, undefined, undefined, ctx);
  assert.equal(JSON.parse(readFileSync(`${ordinary}.exit`, "utf8")).type, "done");
  assert.equal(exits, 2);
});

test("default Enter, Escape and aborted dialogs do not create an outbox", async (t) => {
  const f = fixture(t);
  const signal = new AbortController();
  for (const approved of [false, true]) {
    const text = "First paragraph\n\nLast paragraph.";
    const result = await finishStage({
      ...f, signal: signal.signal, getText: () => text,
      async confirm(candidate) {
        assert.equal(candidate, text);
        assert.equal(existsSync(f.files.outbox), false);
        if (approved) signal.abort();
        return approved;
      },
    });
    assert.equal(result, "cancelled");
    assert.equal(existsSync(f.files.outbox), false);
  }
});

test("a changed candidate must pass a new preview before it can enter the outbox", async (t) => {
  const f = fixture(t);
  let text = "old draft";
  let count = 0;
  const result = await finishStage({
    ...f, receiptTimeoutMs: 0, getText: () => text,
    async confirm(candidate) {
      count++;
      assert.equal(existsSync(f.files.outbox), false);
      assert.equal(candidate, text);
      text = "new draft";
      return true;
    },
  });
  assert.equal(count, 2);
  assert.equal(result, "waiting");
  assert.equal(JSON.parse(readFileSync(f.files.outbox, "utf8")).text, "new draft");
  assert.equal(existsSync(f.files.close), false);
});

test("latest candidate never falls back to a previous answer after a new input, error or tool call", () => {
  const message = (role: string, stopReason: string, text: string) => ({
    type: "message", message: { role, stopReason, content: [{ type: "text", text }] },
  });
  const old = message("assistant", "stop", "good");
  assert.equal(latestStageText([old] as any), "good");
  for (const last of [message("user", "", "revise"), message("assistant", "error", "oops"), message("assistant", "aborted", "partial"), message("assistant", "toolUse", "working")]) {
    assert.equal(latestStageText([old, last] as any), undefined);
  }
});

test("only the standalone closing question is excluded from a stage result", () => {
  const latest = (text: string) => latestStageText([{
    type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
  }] as Parameters<typeof latestStageText>[0]);
  const body = "# Итог\n\nТекст.";
  assert.equal(latest(`${body}\r\n\r\nМожно завершить этап? \r\n`), body);
  assert.equal(latest("Можно завершить этап?"), undefined);
  for (const text of [
    "Цитата: Можно завершить этап?",
    "> Можно завершить этап?",
    "```text\nМожно завершить этап?\n```",
    "    Можно завершить этап?",
    "Можно завершить этап?\n\nА вот и итог.",
  ]) assert.equal(latest(text), text);
});

for (const cause of ["pi exit", "pane closed", "shutdown watcher"]) {
  test(`${cause} cannot deliver via legacy sidecar, terminal sentinel, or session fallback`, async (t) => {
    const f = fixture(t);
    // The test session contains unapproved assistant text, and the legacy sidecar claims a ping.
    writeFileSync(`${f.sessionFile}.exit`, '{"type":"ping","name":"stage","message":"unapproved"}');
    if (cause === "pi exit") writeFileSync(f.files.exited, "exited\n");
    if (cause === "shutdown watcher") f.abort.abort();
    let sends = 0;
    let closes = 0;
    await watchStage({ ...f, intervalMs: 2, parentReady: () => true,
      deliver: () => { sends++; },
      closePane: () => { closes++; },
      paneExists: async () => false,
    });
    assert.equal(sends, 0);
    assert.equal(closes, 0);
    assert.equal(existsSync(f.files.receipt), false);
    assert.ok(existsSync(`${f.sessionFile}.exit`));
  });
}

test("missing receipt keeps panel open; losing and retrying the receipt cannot duplicate the persisted result", async (t) => {
  const f = fixture(t);
  const order: string[] = [];
  const messages: StageInboxMessage[] = [];
  const text = "До\n\nПосле";
  const finish = (confirm = async () => true) => finishStage({
    ...f, receiptTimeoutMs: 0, getText: () => text, confirm,
  });
  assert.equal(await finish(), "waiting");
  let ready = false;
  let persist = false;
  let attempts = 0;
  const watching = watchStage({ ...f, intervalMs: 3,
    parentReady: () => ready,
    deliver(message) {
      attempts++;
      if (!persist) return;
      messages.push(message);
      appendFileSync(f.parentSessionFile, JSON.stringify({ type: "custom_message", ...message }) + "\n");
      order.push("received");
    },
    closePane() { order.push("closed"); },
    paneExists: async () => true,
  });
  try {
    assert.deepEqual(order, []);
    ready = true;
    await until(() => attempts > 0);
    assert.equal(existsSync(f.files.receipt), false, "sendMessage without persistence is not an ACK");
    assert.equal(existsSync(f.files.close), false);
    assert.deepEqual(order, []);
    persist = true;
    await until(() => existsSync(f.files.receipt));
    assert.ok(messages[0].content.endsWith(text));
    assert.equal(existsSync(f.files.close), false, "parent cannot close before child gets ACK");
    rmSync(f.files.receipt);
    await until(() => existsSync(f.files.receipt));
    assert.equal(await finish(async () => assert.fail("immutable approved submission should be retried")), "received");
    assert.deepEqual(order, ["received"]);
    writeFileSync(f.files.exited, "exited\n");
    await watching;
    assert.deepEqual(order, ["received", "closed"]);
    assert.equal(messages.length, 1);
  } finally {
    f.abort.abort();
    await watching;
  }
});
