import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  MCP_TOOL_EXPOSURE_HEADER,
  withAgentDeviceEnvironment,
  type McpProviderSessionConfig,
} from "@t3tools/provider-core/server/mcpSession";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { driver, type DeepSeekSettings } from "../settings.ts";

export type RecordValue = Record<string, unknown>;
export const record = (value: unknown): RecordValue => (Predicate.isObject(value) ? value : {});
export const string = (value: unknown) => (typeof value === "string" ? value : "");
export const protocolError = (detail: string, cause?: unknown) =>
  new ProviderAdapterProtocolError({ driver, detail, cause });

export function modelRoute(selection: ModelSelection) {
  const model =
    selection.model && selection.model !== "default" ? selection.model : "deepseek-flash";
  const reasoningEffort = getModelSelectionStringOptionValue(selection, "reasoningEffort");
  return { model, reasoningEffort };
}

// Titles, commit messages and similar background requests must not run a coding agent's tools.
// dsh 0.3 registers tools as profile rows, with no tool-selection option on initialize.
const textOnlyPatch = JSON.stringify(
  [
    "mcp-manager",
    "schedule",
    "agent-instructions",
    "plan-mode",
    "present",
    "tool-plugin-manager",
    "tool-bash",
    "tool-pwsh",
    "tool-jobs",
    "tool-fs",
    "tool-fs-search",
    "tool-skill",
    "tool-agent-team",
    "tool-subagent-control",
    "tool-subagent",
    "tool-subagent-fork",
    "tool-workflow",
    "tool-result-pruner",
    "tool-todo",
    "tool-goal",
    "tool-web",
    "tool-document",
    "tool-schedule",
    "tool-ask-user",
    "tool-cordis",
  ].map((id) => ({ id, disabled: true })),
);

function mcpPatch(mcp: McpProviderSessionConfig) {
  const servers: Record<string, unknown> = Object.create(null);
  for (const { name, transport } of mcp.tools?.servers ?? []) {
    servers[name] =
      transport.type === "stdio"
        ? {
            transport: "stdio",
            command: transport.command,
            args: transport.args,
            env: mcpServerVariableRecord(transport.env),
            enabled: true,
          }
        : {
            transport: "streamable-http",
            url: transport.url,
            headers: mcpServerVariableRecord(transport.headers),
            enabled: true,
          };
  }
  servers["t3-code"] = {
    transport: "streamable-http",
    url: mcp.endpoint,
    headers: {
      Authorization: mcp.authorizationHeader,
      [MCP_TOOL_EXPOSURE_HEADER]: "deferred-proxy",
    },
    enabled: true,
  };
  return JSON.stringify([{ id: "mcp-manager", config: { servers } }]);
}

const Frame = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
});
const decodeFrame = Schema.decodeEffect(Schema.fromJsonString(Frame));
export type SdkFrame = typeof Frame.Type;
type Handler = (frame: SdkFrame) => Effect.Effect<void, ProviderAdapterProtocolError>;
type Method =
  | "initialize"
  | "session/working-directory/get"
  | "session/resume"
  | "session/prompt"
  | "session/wait"
  | "session/query";

interface SdkOptions {
  readonly settings: DeepSeekSettings;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly modelSelection: ModelSelection;
  readonly permissionMode: "read-only" | "workspace-write" | "danger-full-access";
  readonly textOnly?: boolean;
  readonly mcp?: McpProviderSessionConfig | undefined;
  readonly threadId?: string | undefined;
}

// The SDK protocol works with both standalone dsh and npm launchers. The JS client's
// dshBin option requires a Node module and its default launch bundles the entire CLI.
export const openSdk = Effect.fn("DeepSeek.openSdk")(
  function* (options: SdkOptions) {
    if (!options.settings.enabled) return yield* protocolError("DeepSeek Harness is disabled");
    if (
      options.settings.authMethod === "deepseek-official" &&
      !options.env.DEEPSEEK_API_KEY?.trim()
    )
      return yield* protocolError("Set a DeepSeek API key in provider settings.");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const agentScope = yield* AgentScope;
    const env = withAgentDeviceEnvironment(
      {
        ...options.env,
        DSH_TELEMETRY_DISABLED: "1",
        DSH_PERMISSION_MODE: options.permissionMode,
        ...(options.threadId ? { T3CODE_THREAD_ID: options.threadId } : {}),
      },
      options.mcp,
    );
    const args = ["--profile", "sdk"];
    let patch: string | undefined;
    const patchContents = options.textOnly
      ? textOnlyPatch
      : options.mcp
        ? mcpPatch(options.mcp)
        : undefined;
    if (patchContents) {
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dsh-" });
      patch = path.join(dir, "mcp.yml");
      yield* fs.writeFileString(patch, patchContents, { mode: 0o600 });
      args.push("--patch", patch);
    }
    const command = yield* resolveSpawnCommand(options.settings.binaryPath, args, { env });
    const launch = yield* agentScope.wrap({
      command: command.command,
      args: command.args,
      name: "dsh",
      threadId: options.threadId,
      env,
    });
    const unit = launch.unit;
    if (unit) yield* Effect.addFinalizer(() => agentScope.stop(unit));

    const stdin = yield* Queue.unbounded<string>();
    const child = yield* spawner.spawn(
      ChildProcess.make(launch.command, launch.args, {
        cwd: options.cwd,
        env,
        extendEnv: false,
        shell: command.shell,
        stdin: Stream.fromQueue(stdin).pipe(Stream.encodeText),
        stderr: "ignore",
        forceKillAfter: "2 seconds",
      }),
    );
    if (unit) yield* agentScope.hold(unit, child.pid);
    const waiting = new Map<number, Deferred.Deferred<RecordValue, ProviderAdapterProtocolError>>();
    let closed: ProviderAdapterProtocolError | undefined;
    let serial = 0;
    let handle: Handler | undefined;
    const send = (packet: RecordValue) =>
      Queue.offer(stdin, JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n").pipe(Effect.asVoid);
    const respond = (id: number | string, result: unknown) => send({ id, result });
    const reader = child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(
        Effect.fnUntraced(function* (line) {
          if (!line.trim()) return;
          const frame = yield* decodeFrame(line).pipe(
            Effect.mapError(() => protocolError("Invalid DeepSeek SDK response")),
          );
          if (frame.method) {
            if (handle) yield* handle(frame);
            else if (frame.id !== undefined)
              yield* send({ id: frame.id, error: { code: -32601, message: "No active turn" } });
            return;
          }
          const pending = typeof frame.id === "number" ? waiting.get(frame.id) : undefined;
          if (!pending) return;
          if (frame.error !== undefined)
            yield* Deferred.fail(
              pending,
              protocolError("DeepSeek SDK rejected the request", frame.error),
            );
          else if (Predicate.isObject(frame.result)) yield* Deferred.succeed(pending, frame.result);
          else yield* Deferred.fail(pending, protocolError("Missing DeepSeek SDK result"));
        }),
      ),
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          closed = protocolError(
            "DeepSeek SDK connection closed",
            exit._tag === "Failure" ? exit.cause : undefined,
          );
          for (const pending of waiting.values()) yield* Deferred.fail(pending, closed);
        }),
      ),
    );
    yield* Effect.forkScoped(reader);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (!closed) {
          yield* send({ method: "shutdown", id: ++serial, params: {} });
          yield* child.exitCode.pipe(Effect.timeoutOption("2 seconds"), Effect.ignore);
        }
        yield* Queue.shutdown(stdin);
      }),
    );
    const request = Effect.fn("DeepSeek.request")(function* (method: Method, params: RecordValue) {
      if (closed) return yield* closed;
      const pending = yield* Deferred.make<RecordValue, ProviderAdapterProtocolError>();
      const id = ++serial;
      waiting.set(id, pending);
      return yield* send({ method, id, params }).pipe(
        Effect.andThen(Deferred.await(pending)),
        Effect.ensuring(Effect.sync(() => waiting.delete(id))),
      );
    });
    const hello = yield* request("initialize", {
      cwd: options.cwd,
      provider: options.settings.authMethod,
      ...modelRoute(options.modelSelection),
      approvalRequests: true,
      capabilities: { userQuestions: true },
    }).pipe(Effect.timeout("20 seconds"));
    if (patch) yield* fs.remove(patch);
    if (record(hello.serverInfo).name !== "deepseek-harness-sdk-runtime")
      return yield* protocolError("Expected the DeepSeek Harness SDK profile");
    return {
      request,
      respond,
      isClosed: () => closed !== undefined,
      listen: (listener: Handler | undefined) => {
        handle = listener;
      },
    };
  },
  Effect.mapError((cause) =>
    cause instanceof ProviderAdapterProtocolError
      ? cause
      : protocolError("Could not launch dsh --profile sdk", cause),
  ),
);

export type SdkServices = Exclude<
  Effect.Services<ReturnType<typeof openSdk>>,
  import("effect/Scope").Scope
>;
export type Sdk = Effect.Success<ReturnType<typeof openSdk>>;
