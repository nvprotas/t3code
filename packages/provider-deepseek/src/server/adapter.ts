import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { T3_CODE_BROWSER_TOOL_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { driver, label, type DeepSeekSettings } from "../settings.ts";
import { capabilities } from "./capabilities.ts";
import {
  modelRoute,
  openSdk,
  protocolError,
  record,
  string,
  type Sdk,
  type SdkServices,
} from "./sdk.ts";
import { contextWindow, makeTurn, nativeRef } from "./turn.ts";

export const resolveSession = Effect.fn("DeepSeek.resolveSession")(function* (
  previous: Pick<OrchestrationV2ProviderThread, "nativeThreadRef"> | undefined,
  initialNativeThreadId?: string,
) {
  const existing = previous ? previous.nativeThreadRef?.nativeId : initialNativeThreadId;
  return { sessionId: existing ?? (yield* randomUuidV4), resume: !!existing };
});

function permissionMode(mode: RuntimeMode) {
  switch (mode) {
    case "full-access":
      return "danger-full-access";
    case "auto-accept-edits":
      return "workspace-write";
    default:
      return "read-only";
  }
}

const encodeSessionKey = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

type TurnInput = ProviderAdapter.ProviderAdapterTurnInput;
type Policy = ProviderAdapter.ProviderAdapterRuntimePolicy;
type Live = {
  sdk: Sdk;
  scope: Scope.Closeable;
  sessionId: string;
  key: string;
  plan: boolean | undefined;
};

const command = Effect.fn("DeepSeek.command")(function* (
  live: Live,
  text: "/compact" | "/plan" | "/plan off",
) {
  const result = yield* live.sdk.request("session/query", {
    sessionId: live.sessionId,
    contentBlocks: [{ type: "text", text }],
  });
  const execution = record(record(result.execution).result);
  if (result.kind !== "command" || execution.kind !== "success")
    return yield* protocolError("DeepSeek could not run " + text);
  return string(execution.text);
});

export const makeAdapter = Effect.fn("DeepSeek.makeAdapter")(function* (
  instanceId: ProviderInstanceId,
  settings: DeepSeekSettings,
  env: NodeJS.ProcessEnv,
) {
  const ids = yield* IdAllocator.IdAllocatorV2;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const host = yield* ProviderHost.ProviderHost;
  const fs = yield* FileSystem.FileSystem;
  const services = yield* Effect.context<SdkServices>();
  const prompt = Effect.fn("DeepSeek.prompt")(function* (turn: TurnInput, live: Live) {
    const mcp = yield* mcpSessions.read(turn.threadId);
    const instructions = buildRuntimeInstructions({
      harness: label,
      agentFeedback: mcp ? (turn.agentFeedback ?? "off") : "off",
      pullRequestLinking: !!mcp,
      ...modelRoute(turn.modelSelection),
      runtimePolicy: turn.runtimePolicy,
    });
    const text = yield* providerMessageTextWithAttachmentPaths({
      text: turn.message.text,
      attachments: turn.message.attachments.filter((a) => !isProviderNativeImageAttachment(a)),
      resolveAttachmentPath: host.resolveAttachmentPath,
      resolveExtractedTextPath: host.resolveExtractedTextPath,
    });
    const contentBlocks: Array<Record<string, unknown>> = [
      {
        type: "text",
        text: [
          instructions,
          mcp?.capabilities?.has("preview") ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim() : "",
          ...(turn.appContext ?? []).map((c) => c.text),
          text,
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
    ];
    for (const attachment of turn.message.attachments) {
      if (!isProviderNativeImageAttachment(attachment)) continue;
      const path = host.resolveAttachmentPath(attachment);
      if (!path) return yield* protocolError("Could not resolve DeepSeek image");
      const bytes = yield* fs
        .readFile(path)
        .pipe(Effect.mapError((cause) => protocolError("Could not read DeepSeek image", cause)));
      const mimeType = imageMimeTypeFromBytes(bytes);
      if (!mimeType) return yield* protocolError("Unsupported DeepSeek image");
      contentBlocks.push({ type: "image", mimeType, data: Buffer.from(bytes).toString("base64") });
    }
    const plan = turn.runtimePolicy.interactionMode === "plan";
    if (live.plan !== plan) {
      yield* command(live, plan ? "/plan" : "/plan off");
      live.plan = plan;
    }
    yield* turn.onPromptOffer ?? Effect.void;
    // Plain prompts cannot change the T3 permission policy through a native /permission command.
    const receipt = yield* live.sdk.request("session/prompt", {
      sessionId: live.sessionId,
      contentBlocks,
    });
    if (!string(receipt.messageId)) return yield* protocolError("Missing DeepSeek prompt receipt");
    // Root idle can precede a child result and its follow-up summary.
    yield* live.sdk.request("session/wait", { sessionId: live.sessionId });
    if (plan) live.plan = undefined;
  });

  return ProviderAdapter.ProviderAdapter.of({
    driver,
    instanceId,
    getCapabilities: Effect.fn("DeepSeek.getCapabilities")(() => Effect.succeed(capabilities)),
    planSelectionTransition: Effect.fn("DeepSeek.planSelectionTransition")(() =>
      Effect.succeed({ type: "restart_session" as const }),
    ),
    openSession: Effect.fn("DeepSeek.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) {
      if (!settings.enabled) return yield* protocolError("DeepSeek Harness is disabled");
      const scope = yield* Effect.scope;
      const mutex = yield* Semaphore.make(1);
      const locked = mutex.withPermits(1);
      const now = yield* DateTime.now;
      const cwd = yield* fs
        .realPath(input.runtimePolicy.cwd ?? host.paths.cwd)
        .pipe(Effect.mapError((cause) => protocolError("Cannot access DeepSeek workspace", cause)));
      const { providerSessionId, threadId } = input;
      let session: OrchestrationV2ProviderSession = {
        id: providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd,
        model: modelRoute(input.modelSelection).model,
        capabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
      const emit = (event: ProviderAdapter.ProviderAdapterEvent) => {
        if (event.type === "provider_thread.updated") attached = event.providerThread;
        Queue.offerUnsafe(events, event);
      };
      const update = (
        status: OrchestrationV2ProviderSession["status"],
        updatedAt: DateTime.Utc,
      ) => {
        session = { ...session, status, updatedAt };
        emit({ type: "provider_session.updated", driver, providerSession: session });
      };
      let attached: OrchestrationV2ProviderThread | undefined;
      let live: Live | undefined;
      let active: ReturnType<typeof makeTurn> | undefined;
      const disconnect = Effect.fn("DeepSeek.disconnect")(function* () {
        const previous = live;
        live = undefined;
        if (previous) yield* Scope.close(previous.scope, Exit.void);
      });
      const connect = Effect.fn("DeepSeek.connect")(function* (
        sessionId: string,
        resume: boolean,
        modelSelection: ModelSelection,
        policy: Policy,
      ) {
        if (active) return yield* protocolError("DeepSeek already has a running turn");
        const mcp = yield* mcpSessions.read(threadId);
        const mode = permissionMode(policy.runtimeMode);
        const key = encodeSessionKey([
          modelRoute(modelSelection),
          mode,
          ProviderAdapter.runtimePolicyEnvironmentKey(policy),
          mcp?.tools?.fingerprint,
          mcp?.providerSessionId,
        ]);
        if (live?.sessionId === sessionId && live.key === key && !live.sdk.isClosed()) return live;
        yield* disconnect();
        const childScope = yield* Scope.fork(scope);
        const acquire = Effect.gen(function* () {
          const sdk = yield* openSdk({
            settings,
            env: { ...env, ...ProviderAdapter.runtimePolicyEnvironment(policy) },
            cwd,
            modelSelection,
            permissionMode: mode,
            mcp,
            threadId,
          }).pipe(Scope.provide(childScope), Effect.provide(services));
          if (resume) yield* sdk.request("session/resume", { sessionId, permissionMode: mode });
          const result = yield* sdk.request("session/working-directory/get", { sessionId });
          if (result.cwd !== cwd) {
            const resolved = yield* fs
              .realPath(string(result.cwd))
              .pipe(Effect.orElseSucceed(() => null));
            if (resolved !== cwd)
              return yield* protocolError("DeepSeek session belongs to another workspace");
          }
          session = { ...session, model: modelRoute(modelSelection).model };
          live = { sdk, scope: childScope, sessionId, key, plan: resume ? undefined : false };
          return live;
        });
        return yield* acquire.pipe(
          Effect.timeout("30 seconds"),
          Effect.catchTags({
            TimeoutError: () => Effect.fail(protocolError("DeepSeek session startup timed out")),
          }),
          Effect.onError((cause) => Scope.close(childScope, Exit.failCause(cause))),
        );
      });
      const register = Effect.fn("DeepSeek.register")(function* (
        args: ProviderAdapter.ProviderAdapterEnsureThreadInput,
      ) {
        const previous = args.forceNewNativeThread ? undefined : args.existingProviderThread;
        if (
          args.threadId !== threadId ||
          (previous &&
            (previous.driver !== driver ||
              previous.providerInstanceId !== instanceId ||
              previous.appThreadId !== threadId))
        )
          return yield* protocolError("Invalid DeepSeek thread binding");
        if (
          !args.forceNewNativeThread &&
          attached &&
          (!previous || previous.id === attached.id) &&
          (!previous?.nativeThreadRef ||
            previous.nativeThreadRef.nativeId === attached.nativeThreadRef?.nativeId)
        )
          return attached;
        const { sessionId, resume } = yield* resolveSession(
          previous,
          args.forceNewNativeThread ? undefined : input.initialNativeThreadId,
        );
        yield* connect(sessionId, resume, args.modelSelection, args.runtimePolicy);
        const time = yield* DateTime.now;
        attached = previous
          ? {
              ...previous,
              providerSessionId,
              nativeThreadRef: nativeRef(sessionId),
              status: "idle" as const,
              updatedAt: time,
            }
          : {
              id: ids.derive.providerThread({
                driver,
                providerInstanceId: instanceId,
                nativeThreadId: sessionId,
              }),
              driver,
              providerInstanceId: instanceId,
              providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: nativeRef(sessionId),
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: time,
              updatedAt: time,
            };
        return attached;
      });
      const start = Effect.fn("DeepSeek.startTurn")(function* (turn: TurnInput, compact: boolean) {
        const sessionId = turn.providerThread.nativeThreadRef?.nativeId;
        if (
          !sessionId ||
          turn.providerThread.id !== attached?.id ||
          sessionId !== attached.nativeThreadRef?.nativeId ||
          turn.threadId !== threadId ||
          turn.providerThread.providerSessionId !== providerSessionId ||
          turn.providerThread.providerInstanceId !== instanceId
        )
          return yield* protocolError("DeepSeek thread is not attached");
        const current = yield* connect(sessionId, true, turn.modelSelection, turn.runtimePolicy);
        const time = yield* DateTime.now;
        const running = makeTurn(turn, providerSessionId, sessionId, current.sdk, ids, emit, time);
        active = running;
        update("running", time);
        const run = compact
          ? command(current, "/compact")
          : prompt(turn, current).pipe(Effect.as(undefined));
        yield* run.pipe(
          Effect.exit,
          Effect.flatMap((exit) =>
            locked(
              Effect.gen(function* () {
                if (active !== running) return;
                const endedAt = yield* DateTime.now;
                active = undefined;
                if (Exit.isFailure(exit)) yield* disconnect();
                update("ready", endedAt);
                running.finish(
                  endedAt,
                  false,
                  Exit.isFailure(exit)
                    ? makeProviderFailure({
                        message: compact
                          ? "DeepSeek could not compact this conversation."
                          : "DeepSeek SDK stopped before completing the turn. Check the dsh installation and sign-in.",
                      })
                    : undefined,
                  Exit.isSuccess(exit) ? exit.value : undefined,
                );
              }),
            ),
          ),
          Effect.forkIn(scope),
        );
      });
      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        driver,
        instanceId,
        providerSessionId,
        get providerSession() {
          return session;
        },
        events: Stream.fromQueue(events),
        canResumeAfterRestart: true,
        backgroundTasksEndWithProcess: true,
        getModelContextWindow: (selection) => contextWindow(selection.model),
        ensureThread: (args) => locked(register(args)),
        resumeThread: (args) =>
          locked(
            register({
              existingProviderThread: args.providerThread,
              threadId: args.threadId ?? threadId,
              modelSelection: args.modelSelection ?? input.modelSelection,
              runtimePolicy: args.runtimePolicy ?? input.runtimePolicy,
            }),
          ),
        startTurn: (args) => locked(start(args, false)),
        compactThread: (args) => locked(start(args, true)),
        respondToRuntimeRequest: (args) =>
          locked(
            Effect.suspend(() =>
              active
                ? active.respond(args)
                : Effect.fail(protocolError("No active DeepSeek request")),
            ),
          ),
        interruptTurn: Effect.fn("DeepSeek.interruptTurn")(
          function* (args) {
            if (!active) return;
            if (
              active.providerTurnId !== args.providerTurnId ||
              args.providerThread.nativeThreadRef?.nativeId !== live?.sessionId
            )
              return yield* protocolError("DeepSeek turn is no longer active");
            const running = active;
            active = undefined;
            // The SDK has no per-prompt cancellation. Release this thread's process
            // before reporting Stop so the next turn can exclusively resume its log.
            yield* disconnect();
            const time = yield* DateTime.now;
            update("ready", time);
            running.finish(time, true);
          },
          locked,
          Effect.uninterruptible,
        ),
        unloadThread: (args) =>
          locked(
            Effect.suspend(() =>
              !active && args.providerThread.nativeThreadRef?.nativeId === live?.sessionId
                ? disconnect()
                : Effect.void,
            ),
          ),
        steerTurn: () => Effect.fail(protocolError("DeepSeek cannot steer an active turn")),
        readThreadSnapshot: () =>
          Effect.fail(protocolError("DeepSeek cannot replay session history")),
        rollbackThread: () => Effect.fail(protocolError("DeepSeek does not support rollback")),
        forkThread: () => Effect.fail(protocolError("DeepSeek does not support native forks")),
      };
      yield* Effect.addFinalizer(() => Queue.end(events));
      return runtime;
    }),
  });
});
