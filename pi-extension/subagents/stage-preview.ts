import { getMarkdownTheme, type ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Markdown, matchesKey, truncateToWidth } from "@mariozechner/pi-tui";
import { STAGE_OPTIONS } from "./stage-handoff.ts";

export const STAGE_PREVIEW_TITLE = "Итог, который получит основной чат:";

export async function confirmStagePreview(
  ui: Pick<ExtensionContext["ui"], "custom">,
  text: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  return ui.custom<boolean>((tui, theme, keys, done) => {
    const markdown = new Markdown(text, 0, 0, getMarkdownTheme(), { color: (s) => theme.fg("text", s) });
    let selected = 0;
    let offset = 0;
    let pageSize = 1;
    const abort = () => done(false);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) queueMicrotask(abort);

    return {
      render(width) {
        const lines = markdown.render(width);
        pageSize = Math.max(1, Math.floor(tui.terminal.rows * 0.6) - 5);
        offset = Math.min(offset, Math.max(0, lines.length - pageSize));
        const pages = lines.length > pageSize
          ? `PgUp/PgDn: строки ${offset + 1}–${Math.min(offset + pageSize, lines.length)} из ${lines.length} · `
          : "";
        return [
          truncateToWidth(theme.bold(STAGE_PREVIEW_TITLE), width),
          "",
          ...lines.slice(offset, offset + pageSize),
          "",
          ...STAGE_OPTIONS.map((choice, i) => truncateToWidth(
            selected === i ? theme.fg("accent", `→ ${choice}`) : `  ${choice}`, width,
          )),
          truncateToWidth(theme.fg("dim", `${pages}↑↓ выбор · Enter подтвердить · Esc отменить`), width),
        ];
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) return done(false);
        if (keys.matches(data, "tui.select.confirm")) return done(selected === 1);
        if (keys.matches(data, "tui.select.up")) selected = 0;
        else if (keys.matches(data, "tui.select.down")) selected = 1;
        else if (matchesKey(data, "pageUp")) offset = Math.max(0, offset - pageSize);
        else if (matchesKey(data, "pageDown")) offset += pageSize;
        else return;
        tui.requestRender();
      },
      invalidate: () => markdown.invalidate(),
      dispose: () => signal.removeEventListener("abort", abort),
    };
  });
}
