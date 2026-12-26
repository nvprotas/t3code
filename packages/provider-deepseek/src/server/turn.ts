import type { ProviderSessionId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { driver } from "../settings.ts";
import { protocolError, record, string, type SdkFrame, type Sdk, type RecordValue } from "./sdk.ts";

export const nativeRef = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });
const blocks = (value: unknown) =>
  Array.isArray(value) ? value.map((block: unknown) => record(block)) : [];
export const contentText = (value: unknown, type = "text") =>
  blocks(value)
    .filter((block) => block.type === type)
    .map((block) => string(block.text))
    .join("\n");
const objectFromJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0);
const questionList = Schema.Array(
  Schema.Struct({
    id: Schema.NonEmptyString,
    question: Schema.NonEmptyString,
    header: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
    multiSelect: Schema.optional(Schema.Boolean),
    options: Schema.optional(
      Schema.Array(
        Schema.Struct({
          label: Schema.NonEmptyString,
          description: Schema.optional(Schema.String),
        }),
      ),
    ),
    intent: Schema.optional(Schema.Struct({ kind: Schema.String })),
  }),
);
const decodeQuestions = Schema.decodeUnknownEffect(questionList);

function questionAnswer(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  response: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput,
) {
  if (!response.answers || response.decision === "cancel" || response.decision === "decline")
    return { cancelled: true };
  const answers = [];
  for (const q of questions) {
    const raw = response.answers[q.id];
    const values = [
      ...new Set(
        (Array.isArray(raw) ? raw : [raw]).filter(
          (v: unknown): v is string => typeof v === "string" && v.trim().length > 0,
        ),
      ),
    ];
    const selected = values.filter((value) => q.options.some((option) => option.label === value));
    const custom = values.filter((value) => !selected.includes(value)).join("\n");
    if (
      !values.length ||
      (!q.multiSelect && values.length > 1) ||
      (custom && q.allowCustomAnswer === false)
    )
      return { cancelled: true };
    answers.push({ id: q.id, selected, ...(custom ? { custom } : {}) });
  }
  return { answers };
}

type Item = OrchestrationV2TurnItem;
type Status = Item["status"];
type RequestItem = Extract<Item, { type: "approval_request" | "user_input_request" }>;
interface Pending {
  readonly request: OrchestrationV2RuntimeRequest;
  readonly rpcId: string | number;
  readonly item: RequestItem;
}
type Emitter = (event: ProviderAdapter.ProviderAdapterEvent) => void;

export function makeTurn(
  input: Pick<
    ProviderAdapter.ProviderAdapterTurnInput,
    | "threadId"
    | "runId"
    | "providerThread"
    | "rootNodeId"
    | "attemptId"
    | "providerTurnOrdinal"
    | "runOrdinal"
    | "modelSelection"
  >,
  providerSessionId: ProviderSessionId,
  sessionId: string,
  sdk: Sdk,
  ids: IdAllocator.IdAllocatorV2["Service"],
  emit: Emitter,
  startedAt: DateTime.Utc,
) {
  const { threadId, runId, providerThread, rootNodeId } = input;
  const nativeTurnId = providerThread.id + ":" + input.attemptId;
  let providerTurn: OrchestrationV2ProviderTurn = {
    id: ids.derive.providerTurn({ driver, nativeTurnId }),
    providerThreadId: providerThread.id,
    nodeId: rootNodeId,
    runAttemptId: input.attemptId,
    nativeTurnRef: null,
    ordinal: input.providerTurnOrdinal,
    startedAt,
    status: "running",
    completedAt: null,
  };
  const providerTurnId = providerTurn.id;
  const pending = new Map<RuntimeRequestId, Pending>();
  const tools = new Map<string, Extract<Item, { type: "dynamic_tool" | "command_execution" }>>();
  const children = new Map<string, Extract<Item, { type: "subagent" }>>();
  let ordinal = input.providerTurnOrdinal * 100;
  let ended = false;
  let rootReason: RecordValue | undefined;
  let hasSubagents = false;
  function base(key: string, time: DateTime.Utc, status: Status) {
    const ref = { driver, nativeItemId: nativeTurnId + ":" + key };
    return {
      id: ids.derive.turnItemFromProviderItem(ref),
      nodeId: ids.derive.nodeFromProviderItem(ref),
      threadId,
      runId,
      providerThreadId: providerThread.id,
      providerTurnId,
      nativeItemRef: nativeRef(key),
      parentItemId: null,
      ordinal: ++ordinal,
      title: null,
      status,
      startedAt: time,
      updatedAt: time,
      completedAt: status === "running" || status === "waiting" ? null : time,
    };
  }
  function publish(
    item: Item,
    kind: OrchestrationV2ExecutionNode["kind"],
    requestId: RuntimeRequestId | null = null,
  ) {
    if (item.nodeId)
      emit({
        type: "node.updated",
        driver,
        node: {
          id: item.nodeId,
          threadId,
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind,
          status: item.status,
          providerThreadId: providerThread.id,
          providerTurnId,
          nativeItemRef: item.nativeItemRef,
          countsForRun: false,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: item.startedAt,
          completedAt: item.completedAt,
        },
      });
    emit({ type: "turn_item.updated", driver, turnItem: item });
  }
  function textItem(key: string, text: string, reasoning: boolean, time: DateTime.Utc) {
    if (!text.trim()) return;
    const fields = base(key, time, "completed");
    if (reasoning) {
      publish({ ...fields, type: "reasoning", text, streaming: false }, "reasoning");
      return;
    }
    const messageId = ids.derive.messageFromProviderItem({
      driver,
      nativeItemId: nativeTurnId + ":" + key,
    });
    emit({
      type: "message.updated",
      driver,
      message: {
        id: messageId,
        threadId,
        runId,
        nodeId: fields.nodeId,
        role: "assistant",
        text,
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: time,
        updatedAt: time,
      },
    });
    publish(
      { ...fields, type: "assistant_message", messageId, text, streaming: false },
      "assistant_message",
    );
  }
  function usage(data: RecordValue, time: DateTime.Utc) {
    const usage = record(data.usage);
    if (usage.inputTokens === undefined || usage.outputTokens === undefined) return;
    const cached = count(usage.cacheReadTokens),
      created = count(usage.cacheWriteTokens);
    const inputTokens = count(usage.inputTokens) + cached + created,
      outputTokens = count(usage.outputTokens);
    const prev = providerTurn.turnTokenUsage;
    const tokenUsage = {
      usedTokens: inputTokens + outputTokens,
      inputTokens,
      cachedInputTokens: cached,
      outputTokens,
      updatedAt: DateTime.formatIso(time),
      maxTokens: contextWindow(input.modelSelection.model),
    };
    const model = string(record(record(data.message).source).model);
    providerTurn = {
      ...providerTurn,
      tokenUsage,
      ...(model ? { model } : {}),
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents,
        inputTokens: (prev?.inputTokens ?? 0) + inputTokens,
        outputTokens: (prev?.outputTokens ?? 0) + outputTokens,
        cachedInputTokens: (prev?.cachedInputTokens ?? 0) + cached,
        cacheCreationTokens: (prev?.cacheCreationTokens ?? 0) + created,
        reasoningTokens: (prev?.reasoningTokens ?? 0) + count(usage.reasoningTokens),
      },
    };
    emit({ type: "provider_turn.updated", driver, providerTurn });
  }
  function childUpdate(item: Extract<Item, { type: "subagent" }>) {
    emit({
      type: "subagent.updated",
      driver,
      subagent: {
        id: item.subagentId,
        threadId,
        runId,
        parentNodeId: rootNodeId,
        origin: item.origin,
        createdBy: "agent",
        driver,
        providerInstanceId: item.providerInstanceId,
        providerThreadId: providerThread.id,
        childThreadId: null,
        nativeTaskRef: item.nativeItemRef,
        prompt: item.prompt,
        title: item.title,
        model: null,
        status: item.status,
        result: item.result,
        startedAt: item.startedAt,
        completedAt: item.completedAt,
        updatedAt: item.updatedAt,
        ...(item.progress ? { progress: item.progress } : {}),
      },
    });
    publish(item, "subagent");
  }
  function settleRequest(
    entry: Pending,
    time: DateTime.Utc,
    resolved: boolean,
    response?: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput,
  ) {
    pending.delete(entry.request.id);
    emit({
      type: "runtime_request.updated",
      driver,
      threadId,
      runtimeRequest: {
        ...entry.request,
        ...(resolved && response?.decision && entry.item.type === "approval_request"
          ? { decision: response.decision }
          : {}),
        ...(resolved && response?.answers && entry.item.type === "user_input_request"
          ? { answers: response.answers }
          : {}),
        status: resolved ? "resolved" : "cancelled",
        resolvedAt: time,
        responseCapability: { type: "not_resumable", reason: "DeepSeek request ended." },
      },
    });
    publish(
      {
        ...entry.item,
        status: resolved ? "completed" : "cancelled",
        completedAt: time,
        updatedAt: time,
      },
      entry.item.type,
      entry.request.id,
    );
  }
  const ask = Effect.fn("DeepSeek.ask")(function* (
    method: string,
    rpcId: string | number,
    params: RecordValue,
    time: DateTime.Utc,
  ) {
    const approval = method === "approval/request";
    const nativeId = string(params.requestId) || String(rpcId);
    const requestId = yield* ids.allocate
      .runtimeRequest({ driver, providerTurnId, nativeRequestId: nativeId })
      .pipe(Effect.mapError((cause) => protocolError("Cannot allocate request", cause)));
    const nodeId = ids.derive.approvalNode({ requestId });
    const tool = string(params.toolName);
    const requestKind =
      tool === "bash" || tool === "pwsh"
        ? "command"
        : tool === "read"
          ? "file-read"
          : /^(edit|write|apply_patch)$/.test(tool)
            ? "file-change"
            : "permission";
    const request: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId,
      nativeRequestRef: nativeRef(nativeId),
      kind: approval ? requestKind : "user_input",
      status: "pending",
      createdAt: time,
      resolvedAt: null,
      responseCapability: { type: "live", providerSessionId },
    };
    const common = {
      ...base("request:" + nativeId, time, "waiting"),
      requestId,
      id: ids.derive.approvalTurnItem({ requestId }),
      nodeId,
    };
    let item: RequestItem;
    if (approval) {
      const call = tools.get(string(params.callId));
      const target = call?.type === "dynamic_tool" ? string(record(call.input).file_path) : "";
      item = {
        ...common,
        type: "approval_request",
        requestKind,
        prompt:
          call?.type === "command_execution"
            ? call.input
            : target
              ? tool + " " + target
              : tool || "DeepSeek requests permission",
        ...(string(params.reason) ? { reason: string(params.reason) } : {}),
        options: [
          { decision: "accept", label: "Allow once" },
          { decision: "decline", label: "Decline" },
        ],
      };
    } else {
      const questions = yield* decodeQuestions(params.questions).pipe(
        Effect.mapError((cause) => protocolError("Invalid DeepSeek question", cause)),
      );
      if (!questions.length) return yield* sdk.respond(rpcId, { cancelled: true });
      const plan = questions.find((q) => q.intent?.kind === "plan-review" && q.detail);
      if (plan?.detail) {
        const planId = yield* ids.allocate
          .plan({ driver, threadId, runId })
          .pipe(Effect.mapError((cause) => protocolError("Cannot allocate plan", cause)));
        const fields = base("plan:" + nativeId, time, "completed");
        emit({
          type: "plan.updated",
          driver,
          plan: {
            id: planId,
            threadId,
            runId,
            nodeId: fields.nodeId,
            kind: "proposed_plan",
            status: "completed",
            markdown: plan.detail,
          },
        });
        publish(
          { ...fields, type: "proposed_plan", planId, markdown: plan.detail, streaming: false },
          "plan",
        );
      }
      item = {
        ...common,
        type: "user_input_request",
        questions: questions.map((q) => ({
          id: q.id,
          header: q.header?.trim() || "DeepSeek",
          question: q.detail && q !== plan ? q.question + "\n\n" + q.detail : q.question,
          options: (q.options ?? []).map((o) => ({
            label: o.label,
            description: o.description?.trim() || o.label,
          })),
          multiSelect: q.multiSelect ?? false,
          allowCustomAnswer: q.intent?.kind !== "approval",
          required: true,
        })),
      };
    }
    if (ended) return;
    pending.set(requestId, { request, item, rpcId });
    publish(item, item.type, requestId);
    emit({ type: "runtime_request.updated", driver, threadId, runtimeRequest: request });
  });
  const respond = Effect.fn("DeepSeek.respond")(function* (
    response: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput,
  ) {
    const time = yield* DateTime.now;
    const entry = pending.get(response.requestId);
    if (!entry || ended) return yield* protocolError("This DeepSeek request is no longer active");
    const result =
      entry.item.type === "approval_request"
        ? {
            outcome:
              response.decision === "accept"
                ? "allowed-once"
                : response.decision === "decline"
                  ? "rejected"
                  : "cancelled",
          }
        : questionAnswer(entry.item.questions, response);
    settleRequest(
      entry,
      time,
      !("cancelled" in result) && !("outcome" in result && result.outcome === "cancelled"),
      response,
    );
    yield* sdk.respond(entry.rpcId, result);
  });
  const receive = Effect.fnUntraced(function* (frame: SdkFrame) {
    if (ended) return;
    const p = frame.params ?? {};
    const time = yield* DateTime.now;
    const owner = string(p.sessionId);
    const child = children.get(owner);
    if (frame.id !== undefined) {
      if (
        (owner === sessionId || child) &&
        (frame.method === "approval/request" || frame.method === "user-question/ask")
      ) {
        return yield* ask(frame.method, frame.id, p, time);
      }
      return yield* sdk.respond(
        frame.id,
        frame.method === "approval/request" ? { outcome: "cancelled" } : { cancelled: true },
      );
    }
    if (frame.method === "user-question.cancelled") {
      for (const entry of pending.values())
        if (entry.request.nativeRequestRef?.nativeId === p.requestId)
          settleRequest(entry, time, false);
      return;
    }
    if (
      frame.method === "subagent.started" &&
      (p.parentSessionId === sessionId || children.has(string(p.parentSessionId)))
    ) {
      const id = string(p.childSessionId);
      if (!id || children.has(id)) return;
      if (!hasSubagents && providerTurn.turnTokenUsage) {
        providerTurn = {
          ...providerTurn,
          turnTokenUsage: { ...providerTurn.turnTokenUsage, hasSubagents: true },
        };
        emit({ type: "provider_turn.updated", driver, providerTurn });
      }
      hasSubagents = true;
      const fields = base(id, time, "running");
      const item = {
        ...fields,
        type: "subagent",
        subagentId: fields.nodeId,
        origin: "provider_native",
        driver,
        providerInstanceId: providerThread.providerInstanceId,
        childThreadId: null,
        prompt: "",
        title: "DeepSeek subagent",
        result: null,
      } satisfies Item;
      children.set(id, item);
      childUpdate(item);
      return;
    }
    if (frame.method === "subagent.finished") {
      const id = string(p.childSessionId);
      const item = children.get(id);
      if (!item) return;
      children.delete(id);
      childUpdate({
        ...item,
        status:
          p.status === "ok" ? "completed" : p.stopReason === "aborted" ? "cancelled" : "failed",
        result: contentText(p.lastAssistantMessage) || null,
        updatedAt: time,
        completedAt: time,
      });
      return;
    }
    if (frame.method !== "session.event") return;
    const event = record(p.event);
    const data = record(event.data);
    const message = record(data.message);
    if (child) {
      if (event.type === "assistant/message" || event.type === "user/message") {
        const text = contentText(message.content);
        if (!text) return;
        const updated = {
          ...child,
          updatedAt: time,
          ...(event.type === "assistant/message"
            ? { progress: text }
            : { prompt: child.prompt || text }),
        };
        children.set(owner, updated);
        childUpdate(updated);
      }
      return;
    }
    if (owner !== sessionId) return;
    switch (event.type) {
      case "turn/end":
        rootReason = record(data.reason);
        break;
      case "assistant/message": {
        const key = string(message.id) || String(event.seq);
        textItem("reasoning:" + key, contentText(message.content, "reasoning"), true, time);
        textItem("message:" + key, contentText(message.content), false, time);
        usage(data, time);
        break;
      }
      case "tool/call": {
        const id = string(data.callId);
        if (!id) return;
        const name = string(data.name) || "tool";
        const parsed = objectFromJson(data.arguments);
        const args = parsed._tag === "Some" ? parsed.value : record(data.arguments);
        const fields = { ...base("tool:" + id, time, "running"), title: name };
        const item: Extract<Item, { type: "command_execution" | "dynamic_tool" }> =
          (name === "bash" || name === "pwsh") && string(args.command)
            ? { ...fields, type: "command_execution", input: string(args.command) }
            : {
                ...fields,
                type: "dynamic_tool",
                toolName: name,
                input: parsed._tag === "Some" ? args : data.arguments,
              };
        tools.set(id, item);
        publish(item, "tool_call");
        break;
      }
      case "tool/result": {
        const id = string(message.toolCallId);
        const item = tools.get(id);
        if (!item) return;
        tools.delete(id);
        publish(
          {
            ...item,
            status: message.isError || data.error ? "failed" : "completed",
            output: contentText(message.content),
            updatedAt: time,
            completedAt: time,
          },
          "tool_call",
        );
        break;
      }
    }
  });

  function finish(
    time: DateTime.Utc,
    interrupted: boolean,
    failure?: OrchestrationV2ProviderFailure,
    compact?: string,
  ) {
    if (ended) return;
    ended = true;
    sdk.listen(undefined);
    for (const entry of pending.values()) settleRequest(entry, time, false);
    for (const item of tools.values())
      publish({ ...item, status: "interrupted", completedAt: time, updatedAt: time }, "tool_call");
    for (const item of children.values())
      childUpdate({ ...item, status: "interrupted", completedAt: time, updatedAt: time });
    if (compact !== undefined)
      publish(
        { ...base("compact", time, "completed"), type: "compaction", driver, summary: compact },
        "system",
      );
    const stopped =
      interrupted || rootReason?.kind === "aborted" || rootReason?.kind === "interrupted";
    const error =
      failure ??
      (compact === undefined && !stopped && rootReason?.kind !== "completed"
        ? turnFailure(rootReason)
        : undefined);
    const common = {
      driver,
      providerThreadId: providerThread.id,
      providerTurnId,
      runOrdinal: input.runOrdinal,
      threadDisposition: "reusable" as const,
    };
    emit({
      type: "provider_thread.updated",
      driver,
      providerThread: {
        ...providerThread,
        status: "idle",
        updatedAt: time,
        firstRunOrdinal: providerThread.firstRunOrdinal ?? input.runOrdinal,
        lastRunOrdinal: input.runOrdinal,
        ...(providerTurn.tokenUsage
          ? {
              contextUsage: {
                ...providerTurn.tokenUsage,
                maxTokens: providerTurn.tokenUsage.maxTokens ?? undefined,
              },
            }
          : {}),
      },
    });
    if (error && !interrupted)
      emit({
        type: "turn.terminal",
        ...common,
        status: "failed",
        failure: error,
        failureItemOrdinal: ++ordinal,
      });
    else
      emit({
        type: "turn.terminal",
        ...common,
        status: stopped ? "interrupted" : "completed",
        failure: null,
      });
  }
  emit({ type: "provider_turn.updated", driver, providerTurn });
  sdk.listen(receive);
  return { providerTurnId, respond, finish };
}

export function contextWindow(model: string) {
  return model === "deepseek-v4-pro" || model === "deepseek-flash" ? 1_048_576 : undefined;
}

function turnFailure(reason: RecordValue | undefined) {
  const error = record(reason?.error);
  const code = string(error.code) || string(reason?.kind);
  const limited = /RATE_LIMIT|QUOTA|INSUFFICIENT_BALANCE|429/i.test(code) || error.status === 429;
  const message =
    code === "ACCOUNT_SIGN_IN_REQUIRED"
      ? "Sign in to DeepSeek Harness on the server or select API key in provider settings."
      : code === "MISSING_CREDENTIAL" || code === "INVALID_CREDENTIAL"
        ? "Check the DeepSeek API key in provider settings."
        : limited
          ? "DeepSeek usage limit reached."
          : code === "max-tokens"
            ? "DeepSeek reached the output token limit."
            : "DeepSeek did not complete the turn.";
  return makeProviderFailure({ message, code, class: limited ? "usage_limit" : "unknown" });
}
