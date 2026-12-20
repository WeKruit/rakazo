import type {
  AdapterContext,
  AgentRunRequest,
  AgentRuntime,
  AgentRuntimeEvent,
} from "@rakazo/adapter-kit";
import { createAccountModels } from "@rakazo/agent/runtime/harness-models";
import { normalizePiUsage, PI_PRICING_VERSION } from "./pi-usage.js";

const running = new Map<string, AbortController>();

/**
 * One-shot model calls with no tools (the send checker), through pi-ai `completeSimple` on the
 * same account models and stream bounds the agent sessions use. Agent turns run on Pi
 * `AgentHarness` sessions, not here.
 */
export class PiCompletionRuntime implements AgentRuntime {
  describe() {
    return {
      id: "pi-completion",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { streaming: false, compaction: false, tools: false, scripted: false },
    };
  }

  async abort(runId: string): Promise<void> {
    running.get(runId)?.abort();
  }

  async *run(
    request: AgentRunRequest,
    context?: Partial<AdapterContext>,
  ): AsyncIterable<AgentRuntimeEvent> {
    if (request.tools.length > 0) throw new Error("One-shot model calls take no tools.");
    const account = createAccountModels(request);
    if (!account)
      throw new Error(`Model ${request.model.provider}/${request.model.id} is unavailable.`);
    const controller = new AbortController();
    running.set(request.runId, controller);
    try {
      const message = await account.models.completeSimple(
        account.model,
        {
          systemPrompt: request.instructions,
          messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
        },
        {
          signal: context?.signal
            ? AbortSignal.any([context.signal, controller.signal])
            : controller.signal,
        },
      );
      yield {
        type: "usage",
        provider: account.model.provider,
        model: account.model.id,
        operationKind: request.usageOperationKind,
        ...normalizePiUsage(message.usage, account.model),
        // Pi priced the call from the account model's rates, as the session ledger does
        // (run-projection `usage`): the usage record and the spend limits read this number.
        ...(Number.isFinite(message.usage.cost?.total)
          ? {
              costUsd: message.usage.cost.total,
              costSource: "pi-ledger" as const,
              pricingVersion: PI_PRICING_VERSION,
            }
          : {}),
      };
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        yield { type: "done", failed: true };
        return;
      }
      const text = message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("");
      yield { type: "done", text };
    } finally {
      running.delete(request.runId);
    }
  }
}
