import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  pi.registerProvider("stage-fixture", {
    baseUrl: "https://example.com",
    apiKey: "fixture",
    api: "stage-fixture",
    models: [{ id: "local", name: "Fixture", reasoning: false, input: ["text"], cost, contextWindow: 8192, maxTokens: 1024 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const last = context.messages.at(-1);
      const input = last?.role === "user" ? last.content : undefined;
      const text = typeof input === "string" ? input : input?.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
      const ready = text?.trim() === "Заверши этап";
      const message = {
        role: "assistant" as const,
        content: ready
          ? [{ type: "toolCall" as const, id: "fixture-stage-ready", name: "stage_ready", arguments: {} }]
          : [{ type: "text" as const, text: "**STAGE-FIXTURE-BEGIN:** 17 + 25 = 42.\n\nSTAGE-FIXTURE-END: no changes." }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
        stopReason: ready ? "toolUse" as const : "stop" as const,
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end(message);
      });
      return stream;
    },
  });
  pi.registerCommand("stage-fixture-quit", {
    description: "Exit the isolated fixture without submitting",
    handler: async (_args, ctx) => ctx.shutdown(),
  });
}
