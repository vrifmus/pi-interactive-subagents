import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme } from "@mariozechner/pi-coding-agent";
import { visibleWidth } from "@mariozechner/pi-tui";
import { confirmStagePreview } from "../pi-extension/subagents/stage-preview.ts";

initTheme("dark");

function preview(text: string, copy: (text: string) => Promise<void>) {
  type UI = Parameters<typeof confirmStagePreview>[0];
  type Factory = Parameters<UI["custom"]>[0];
  type View = Awaited<ReturnType<Factory>>;
  let view!: View;
  let finished = false;
  const noStyle = (s: string) => s;
  const ui = {
    custom: (factory: Factory) => new Promise((resolve) => {
      view = factory(
        { terminal: { rows: 22 }, requestRender() {} } as Parameters<Factory>[0],
        { fg: (_color: string, s: string) => s, bold: noStyle } as Parameters<Factory>[1],
        { matches: (data: string, key: string) => data === key } as Parameters<Factory>[2],
        (result) => {
          finished = true;
          view.dispose?.();
          resolve(result);
        },
      ) as View;
    }),
  } as UI;
  const result = confirmStagePreview(ui, text, new AbortController().signal, copy);
  return {
    result,
    finished: () => finished,
    render: (width = 65) => view.render(width),
    press: (key: string) => view.handleInput?.(`tui.select.${key}`),
  };
}

test("copy uses the full original Markdown, keeps the framed preview open and never approves", async () => {
  const text = "# Итог\n\n" + "**Абзац**\n\n".repeat(30) + "Последняя строка";
  const copied: string[] = [];
  const p = preview(text, async (value) => { copied.push(value); });
  const rendered = p.render();
  assert.ok(rendered[0].includes("┌") && rendered.at(-1)?.includes("┘"));
  assert.ok(rendered.some((line) => line.includes("├")));
  assert.ok(rendered.every((line) => visibleWidth(line) === 65));
  assert.doesNotMatch(rendered.join("\n"), /Последняя строка/);
  assert.ok(p.render(16).every((line) => visibleWidth(line) <= 16));
  p.press("down");
  p.press("down");
  p.press("confirm");
  await Promise.resolve();
  assert.deepEqual(copied, [text]);
  assert.equal(p.finished(), false);
  assert.match(p.render().join("\n"), /Итог скопирован в буфер обмена/);
  p.press("cancel");
  assert.equal(await p.result, false);
});

test("clipboard failure is reported without approving or closing the preview", async () => {
  const p = preview("Итог", async () => { throw new Error("must not display retry details"); });
  p.press("down");
  p.press("down");
  p.press("confirm");
  await Promise.resolve();
  assert.equal(p.finished(), false);
  assert.match(p.render().join("\n"), /Буфер обмена недоступен/);
  p.press("cancel");
  assert.equal(await p.result, false);
});
