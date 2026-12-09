import { readFileSync, writeFileSync } from "node:fs";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";

export const stagePlacementOptions = {
  auto: "Авто",
  stack: "Стек",
  split: "Сплит",
  tab: "Вкладка",
} as const;

export type StagePlacement = keyof typeof stagePlacementOptions;
type PlacementOption = { label: string; value: StagePlacement };
type StageUi = Pick<ExtensionContext["ui"], "select">;

function isPlacement(value: unknown): value is StagePlacement {
  return typeof value === "string" && Object.hasOwn(stagePlacementOptions, value);
}

export function readStagePlacement(path: string | undefined): StagePlacement | undefined {
  if (!path) return undefined;
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isPlacement(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function saveStagePlacement(path: string | undefined, placement: StagePlacement): void {
  if (path) writeFileSync(path, JSON.stringify(placement) + "\n", "utf8");
}

export function placementOptions(preferred?: StagePlacement): PlacementOption[] {
  const first = preferred ?? "auto";
  return [first, ...Object.keys(stagePlacementOptions).filter((value) => value !== first) as StagePlacement[]]
    .map((value, index) => ({ value, label: stagePlacementOptions[value] + (index === 0 ? " (по умолчанию)" : "") }));
}

export async function chooseStagePlacement(
  ui: StageUi,
  preferred?: StagePlacement,
  signal?: AbortSignal,
): Promise<StagePlacement | undefined> {
  if (signal?.aborted) return undefined;
  const options = placementOptions(preferred);
  const selected = await ui.select("Как открыть чат этапа в Zellij?", options.map(({ label }) => label), { signal });
  return signal?.aborted ? undefined : options.find(({ label }) => label === selected)?.value;
}
