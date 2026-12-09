import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension, { __test__ } from "../../pi-extension/subagents/index.ts";

export default function (pi: ExtensionAPI) {
  const log = (record: unknown) => appendFileSync(join(process.cwd(), "events.jsonl"), JSON.stringify(record) + "\n");
  let tool: Parameters<ExtensionAPI["registerTool"]>[0];
  extension(new Proxy(pi, {
    get(target, prop) {
      if (prop === "registerTool") return (definition: typeof tool) => {
        if (definition.name === "subagent") tool = definition;
        return target.registerTool(definition);
      };
      return Reflect.get(target, prop, target);
    },
  }));
  pi.on("session_start", () => {
    const stage = __test__.loadAgentDefaults("stage");
    log({ event: "ready", validProfile: stage?.autoExit === false && stage?.interactive && stage?.sessionMode === "lineage-only" });
  });
  pi.registerCommand("stage-probe", {
    description: "Launch the real stage tool after the simulated separate-chat choice",
    handler: async (args, ctx) => {
      const probe = args.trim();
      const wrapped = Object.create(ctx);
      Object.defineProperty(wrapped, "isIdle", { value: () => !existsSync(join(process.cwd(), "delay-receipt")) && ctx.isIdle() });
      Object.defineProperty(wrapped, "ui", { value: new Proxy(ctx.ui, {
        get(target, prop) {
          if (prop !== "select") return Reflect.get(target, prop, target);
          return async (...parameters: Parameters<typeof ctx.ui.select>) => {
            log({ event: "placement", probe });
            return await target.select(...parameters);
          };
        },
      }) });
      try {
        const result = await tool.execute(`probe-${probe}`, {
          name: `Stage-${probe}`, agent: "stage", task: "Isolated local fixture. No network or edits.",
          model: "stage-fixture/local", fork: true,
        }, undefined, undefined, wrapped);
        log({ event: "launched", probe, details: result.details });
      } catch (error) {
        log({ event: "error", probe, error: String(error) });
      }
    },
  });
}
