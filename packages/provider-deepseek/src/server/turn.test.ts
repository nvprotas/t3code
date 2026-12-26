import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { secretSettingsFields } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { deepSeekClient } from "../client.ts";
import { driver } from "../settings.ts";
import type { Sdk, SdkFrame } from "./sdk.ts";
import { makeTurn, nativeRef } from "./turn.ts";

const harness = Effect.gen(function* () {
  const time = yield* DateTime.now;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const threadId = ThreadId.make("app");
  const providerSessionId = ProviderSessionId.make("session");
  const instanceId = ProviderInstanceId.make("deepseek");
  const events: ProviderAdapterEvent[] = [];
  const responses: unknown[] = [];
  let receive: Parameters<Sdk["listen"]>[0];
  const turn = makeTurn(
    {
      threadId,
      runId: RunId.make("run"),
      rootNodeId: NodeId.make("root"),
      attemptId: RunAttemptId.make("attempt"),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      modelSelection: { model: "deepseek-flash", instanceId },
      providerThread: {
        driver,
        id: ProviderThreadId.make("thread"),
        appThreadId: threadId,
        providerSessionId,
        providerInstanceId: instanceId,
        ownerNodeId: null,
        nativeThreadRef: nativeRef("parent"),
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: time,
        updatedAt: time,
      },
    },
    providerSessionId,
    "parent",
    {
      request: () => Effect.die("unexpected request"),
      respond: (id, result) =>
        Effect.sync(() => {
          responses.push({ id, result });
        }),
      isClosed: () => false,
      listen: (handler) => {
        receive = handler;
      },
    },
    ids,
    (event) => {
      Schema.encodeSync(ProviderAdapterEvent)(event);
      events.push(event);
    },
    time,
  );
  const send = (frame: Omit<SdkFrame, "jsonrpc">) =>
    receive?.({ jsonrpc: "2.0", ...frame }) ?? Effect.die("listener missing");
  const event = (sessionId: string, type: string, data: Record<string, unknown>) =>
    send({ method: "session.event", params: { sessionId, event: { type, data } } });
  return { time, send, event, events, responses, turn };
}).pipe(Effect.provide(IdAllocator.layer), Effect.provide(SecureRandom.layerWebCrypto));

describe("DeepSeek Harness SDK", () => {
  it("marks the provider API key as a settings secret", () => {
    assert.deepStrictEqual(secretSettingsFields(deepSeekClient.settingsSchema), ["apiKey"]);
  });
  it.effect(
    "keeps child messages and usage out of the parent and waits for the final summary",
    () =>
      Effect.gen(function* () {
        const { time, turn, event, events, send } = yield* harness;
        const reply = (session: string, id: string) =>
          event(session, "assistant/message", {
            message: { id, content: [{ type: "text", text: id }] },
            usage: { inputTokens: 3, cacheReadTokens: 11, outputTokens: 1 },
          });
        yield* reply("parent", "start");
        const child = { parentSessionId: "parent", childSessionId: "child" };
        yield* send({ method: "subagent.started", params: child });
        yield* event("parent", "turn/end", { reason: { kind: "completed" } });
        yield* reply("child", "private");
        yield* event("child", "turn/end", { reason: { kind: "error" } });
        yield* send({
          method: "subagent.finished",
          params: {
            ...child,
            status: "ok",
            lastAssistantMessage: [{ type: "text", text: "result" }],
          },
        });
        assert.isFalse(events.some((e) => e.type === "turn.terminal"));
        yield* reply("parent", "summary");
        yield* event("parent", "turn/end", { reason: { kind: "completed" } });
        turn.finish(time, false);
        assert.deepStrictEqual(
          events.filter((e) => e.type === "message.updated").map((e) => e.message.text),
          ["start", "summary"],
        );
        const latest = events.findLast((e) => e.type === "provider_turn.updated")?.providerTurn;
        assert.strictEqual(latest?.tokenUsage?.usedTokens, 15);
        assert.strictEqual(latest?.turnTokenUsage?.inputTokens, 28);
        assert.strictEqual(latest?.turnTokenUsage?.cachedInputTokens, 22);
        assert.isTrue(latest?.turnTokenUsage?.hasSubagents);
        assert.strictEqual(
          events.findLast((e) => e.type === "subagent.updated")?.subagent.result,
          "result",
        );
        assert.deepInclude(events.at(-1), { type: "turn.terminal", status: "completed" });
      }),
  );
  it.effect("correlates SDK approvals with T3 and cancels outstanding questions on stop", () =>
    Effect.gen(function* () {
      const { time, turn, events, send, responses } = yield* harness;
      yield* send({
        method: "approval/request",
        id: "rpc1",
        params: { sessionId: "parent", toolName: "write", callId: "w" },
      });
      const approval = events.findLast((e) => e.type === "runtime_request.updated")?.runtimeRequest;
      assert.isDefined(approval);
      yield* turn.respond({ requestId: approval.id, decision: "accept" });
      assert.strictEqual(
        events.findLast((e) => e.type === "runtime_request.updated")?.runtimeRequest.decision,
        "accept",
      );
      assert.deepStrictEqual(responses, [{ id: "rpc1", result: { outcome: "allowed-once" } }]);
      yield* send({
        method: "user-question/ask",
        id: "rpc2",
        params: {
          sessionId: "parent",
          requestId: "q",
          questions: [
            {
              id: "review",
              question: "Approve?",
              detail: "# Plan",
              intent: { kind: "plan-review" },
              options: [{ label: "Approve" }],
            },
          ],
        },
      });
      assert.deepInclude(events.findLast((e) => e.type === "plan.updated")?.plan, {
        kind: "proposed_plan",
        markdown: "# Plan",
      });
      const question = events.findLast((e) => e.type === "runtime_request.updated")?.runtimeRequest;
      assert.isDefined(question);
      turn.finish(time, true);
      assert.isTrue(
        yield* Effect.isFailure(
          turn.respond({ requestId: question.id, answers: { review: "Approve" } }),
        ),
      );
      assert.lengthOf(responses, 1);
      assert.strictEqual(
        events.findLast((e) => e.type === "runtime_request.updated")?.runtimeRequest.status,
        "cancelled",
      );
      assert.deepInclude(events.at(-1), { type: "turn.terminal", status: "interrupted" });
    }),
  );
});
