import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chooseStagePlacement, placementOptions, readStagePlacement, saveStagePlacement } from "../pi-extension/subagents/stage-choice.ts";

function dialog(...answers: (number | undefined)[]) {
  const calls: { question: string; options: string[] }[] = [];
  const ui = {
    async select(question: string, options: string[]) {
      calls.push({ question, options });
      assert.ok(answers.length, "Unexpected dialog");
      const index = answers.shift();
      return index === undefined ? undefined : options[index];
    },
  } satisfies Parameters<typeof chooseStagePlacement>[0];
  return { ui, calls };
}

test("only placement is requested, with the remembered option first", async () => {
  const { ui, calls } = dialog(2);
  assert.equal(await chooseStagePlacement(ui, "stack"), "split");
  assert.deepEqual(calls, [{
    question: "Как открыть чат этапа в Zellij?",
    options: placementOptions("stack").map(({ label }) => label),
  }]);
  assert.equal(placementOptions("stack")[0].value, "stack");
});

test("Enter selects the default placement", async () => {
  assert.equal(await chooseStagePlacement(dialog(0).ui), "auto");
  assert.equal(await chooseStagePlacement(dialog(0).ui, "tab"), "tab");
});

test("dismissed or already aborted placement does not select a pane", async () => {
  assert.equal(await chooseStagePlacement(dialog(undefined).ui), undefined);
  assert.equal(await chooseStagePlacement(dialog().ui, undefined, AbortSignal.abort()), undefined);
});

test("aborting during selection ignores a late answer", async () => {
  const controller = new AbortController();
  const ui = { async select(_question: string, options: string[]) { controller.abort(); return options[0]; } };
  assert.equal(await chooseStagePlacement(ui, undefined, controller.signal), undefined);
});

test("placement survives reloading; invalid state is ignored", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-stage-choice-"));
  try {
    const path = join(directory, "placement.json");
    assert.equal(readStagePlacement(path), undefined);
    saveStagePlacement(path, "tab");
    assert.equal(readStagePlacement(path), "tab");
    writeFileSync(path, '"constructor"');
    assert.equal(readStagePlacement(path), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
