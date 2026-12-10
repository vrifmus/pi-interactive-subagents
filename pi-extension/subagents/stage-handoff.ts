import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import { getNewEntries } from "./session.ts";

export const STAGE_RESULT = "stage_handoff_result";
export const STAGE_OPTIONS = ["Вернуться к этапу", "Передать итог и завершить этап"] as const;

export function stageHandoffEnabled(agent: string | undefined, optIn: string | undefined): boolean {
  return agent === "stage" && optIn === "1";
}

export function stageFiles(sessionFile: string) {
  return {
    marker: `${sessionFile}.stage`,
    outbox: `${sessionFile}.stage-approved`,
    receipt: `${sessionFile}.stage-received`,
    close: `${sessionFile}.stage-close`,
    exited: `${sessionFile}.stage-exited`,
  };
}

export type StageFiles = ReturnType<typeof stageFiles>;

function writeAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value) + "\n", { encoding: "utf8", flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function markStage(files: StageFiles): void {
  writeFileSync(files.marker, "1\n", { flag: "wx" });
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

interface ApprovedStageResult {
  id: string;
  text: string;
  digest: string;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function approvedResult(files: StageFiles): ApprovedStageResult | undefined {
  const value = readJson(files.outbox) as Partial<ApprovedStageResult> | undefined;
  if (value === undefined) return undefined;
  if (!value || typeof value.id !== "string" || typeof value.text !== "string" ||
      !value.text.trim() || value.digest !== digest(value.text)) {
    throw new Error("Invalid stage outbox");
  }
  return value as ApprovedStageResult;
}

function matches(value: unknown, result: ApprovedStageResult): boolean {
  if (typeof value !== "object" || !value) return false;
  const { id, digest } = value as Partial<ApprovedStageResult>;
  return id === result.id && digest === result.digest;
}

export function latestStageText(entries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const msg = entry.message;
    if (msg.role === "user") return undefined;
    if (msg.role !== "assistant") continue;
    if (msg.stopReason !== "stop") return undefined;
    const text = msg.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
    // A standalone workflow question belongs to the stage chat, not the result.
    const footer = /(?:^|\r?\n) {0,3}Можно завершить этап\?$/u.exec(text.trimEnd());
    const result = footer ? text.slice(0, footer.index).trimEnd() : text;
    return result.trim() ? result : undefined;
  }
}

export function checkStageReceipt(files: StageFiles): boolean {
  const result = approvedResult(files);
  if (!result || !matches(readJson(files.receipt), result)) return false;
  writeAtomic(files.close, { id: result.id, digest: result.digest });
  return true;
}

export async function finishStage(options: {
  files: StageFiles;
  confirm: (text: string, signal: AbortSignal) => Promise<boolean>;
  getText: () => string | undefined;
  signal: AbortSignal;
  receiptTimeoutMs?: number;
}): Promise<"cancelled" | "empty" | "waiting" | "received"> {
  const { files, confirm, getText, signal } = options;
  let result = approvedResult(files);
  if (!result) {
    for (;;) {
      if (signal.aborted) return "cancelled";
      const text = getText();
      if (!text?.trim()) return "empty";
      if (!(await confirm(text, signal)) || signal.aborted) return "cancelled";
      if (getText() !== text) continue;
      result = { id: randomUUID(), text, digest: digest(text) };
      writeAtomic(files.outbox, result);
      break;
    }
  }

  // An approved submission is immutable. Reopening the command retries that
  // submission, never publishes newer conversation text implicitly.
  const deadline = Date.now() + (options.receiptTimeoutMs ?? 8000);
  while (!signal.aborted) {
    if (checkStageReceipt(files)) return "received";
    if (Date.now() >= deadline) return "waiting";
    await sleep(100, undefined, { signal }).catch(() => undefined);
  }
  return "cancelled";
}

export interface StageInboxMessage {
  customType: typeof STAGE_RESULT;
  content: string;
  display: true;
  details: { id: string; digest: string };
}

function deliverStage(files: StageFiles, parentSessionFile: string, deliver: (msg: StageInboxMessage) => void): void {
  const result = approvedResult(files);
  if (!result || matches(readJson(files.receipt), result)) return;

  const content = `Подтверждённый итог этапа. Повторно подтверждать завершение не нужно.\n\n${result.text}`;
  const received = () => getNewEntries(parentSessionFile, 0).some((entry) =>
    entry.type === "custom_message" && entry.customType === STAGE_RESULT &&
    matches(entry.details, result) && entry.content === content);
  if (!received()) {
    deliver({ customType: STAGE_RESULT, content, display: true, details: { id: result.id, digest: result.digest } });
  }
  // sendMessage() returns void. Only the matching persisted inbox entry is a receipt.
  if (received()) writeAtomic(files.receipt, { id: result.id, digest: result.digest });
}

export async function watchStage(options: {
  files: StageFiles;
  parentSessionFile: string;
  parentReady: () => boolean;
  deliver: (msg: StageInboxMessage) => void;
  paneExists: () => Promise<boolean>;
  closePane: () => void;
  signal: AbortSignal;
  intervalMs?: number;
}): Promise<void> {
  const { files, signal } = options;
  while (!signal.aborted) {
    try {
      if (existsSync(files.outbox) && options.parentReady()) {
        deliverStage(files, options.parentSessionFile, options.deliver);
      }
      const exited = existsSync(files.exited);
      if (exited || !(await options.paneExists())) {
        const result = approvedResult(files);
        const received = result && matches(readJson(files.receipt), result);
        if (exited && received && matches(readJson(files.close), result) &&
            (await options.paneExists()) && !signal.aborted) {
          options.closePane();
        }
        if (!result || received) return;
      }
    } catch {
      // A transient read, delivery, or receipt failure must not close the pane.
      // Keep the outbox and retry; the persisted inbox prevents duplicate delivery.
    }
    await sleep(options.intervalMs ?? 500, undefined, { signal }).catch(() => undefined);
  }
}
