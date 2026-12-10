import { copyToClipboard, getMarkdownTheme, type ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Markdown, matchesKey, truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import { STAGE_OPTIONS } from "./stage-handoff.ts";

export const STAGE_PREVIEW_TITLE = "Предпросмотр итога";
const choices = [STAGE_OPTIONS[0], STAGE_OPTIONS[1], "Скопировать итог"] as const;

export async function confirmStagePreview(
  ui: Pick<ExtensionContext["ui"], "custom">,
  text: string,
  signal: AbortSignal,
  copyText: (text: string) => Promise<void> = copyToClipboard,
): Promise<boolean> {
  if (signal.aborted) return false;
  return ui.custom<boolean>((tui, theme, keys, done) => {
    const markdown = new Markdown(text, 0, 0, getMarkdownTheme(), { color: (s) => theme.fg("text", s) });
    let selected = 0;
    let offset = 0;
    let pageSize = 1;
    let copyStatus: "copying" | "ok" | "error" | undefined;
    let disposed = false;
    const copy = async () => {
      if (copyStatus === "copying") return;
      copyStatus = "copying";
      tui.requestRender();
      try {
        await copyText(text);
        copyStatus = "ok";
      } catch {
        copyStatus = "error";
      }
      if (!disposed) tui.requestRender();
    };
    const abort = () => done(false);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) queueMicrotask(abort);

    return {
      // Let the focused preview receive PageUp/PageDown before the fullscreen transcript.
      capturesViewportInput: true,
      render(width) {
        if (width <= 0) return [];
        const framed = width >= 8;
        const inner = framed ? width - 4 : width;
        const fit = (s: string) => truncateToWidth(s, inner, "");
        const border = (s: string) => theme.fg("borderAccent", s);
        const rule = (left: string, right: string) => border(left + "─".repeat(width - 2) + right);
        const row = (s: string) => {
          const content = fit(s);
          if (!framed) return content;
          return border("│") + " " + content + " ".repeat(inner - visibleWidth(content) + 1) + border("│");
        };
        const lines = markdown.render(inner);
        pageSize = Math.max(1, Math.floor(tui.terminal.rows * 0.6) - 8);
        offset = Math.min(offset, Math.max(0, lines.length - pageSize));
        const pages = lines.length > pageSize
          ? `PgUp/PgDn: ${offset + 1}–${Math.min(offset + pageSize, lines.length)} из ${lines.length}`
          : "";
        const hint = copyStatus === "copying" ? theme.fg("dim", "Копирую…")
          : copyStatus === "ok" ? theme.fg("success", "Итог скопирован в буфер обмена")
          : copyStatus === "error" ? theme.fg("warning", "Буфер обмена недоступен")
          : theme.fg("dim", "↑↓ выбор · Enter подтвердить · Esc вернуться");
        return [
          ...(framed ? [rule("┌", "┐")] : []),
          row(theme.fg("dim", STAGE_PREVIEW_TITLE)),
          ...lines.slice(offset, offset + pageSize).map(row),
          ...(pages ? [row(theme.fg("dim", pages))] : []),
          framed ? rule("├", "┤") : "",
          ...choices.map((choice, i) => row(selected === i ? theme.fg("accent", `→ ${choice}`) : `  ${choice}`)),
          row(hint),
          ...(framed ? [rule("└", "┘")] : []),
        ];
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) return done(false);
        if (keys.matches(data, "tui.select.confirm")) {
          if (selected === 2) void copy();
          else done(selected === 1);
          return;
        }
        if (keys.matches(data, "tui.select.up")) selected = Math.max(0, selected - 1);
        else if (keys.matches(data, "tui.select.down")) selected = Math.min(choices.length - 1, selected + 1);
        else if (matchesKey(data, "pageUp")) offset = Math.max(0, offset - pageSize);
        else if (matchesKey(data, "pageDown")) offset += pageSize;
        else return;
        tui.requestRender();
      },
      invalidate: () => markdown.invalidate(),
      dispose: () => {
        disposed = true;
        signal.removeEventListener("abort", abort);
      },
    };
  });
}
