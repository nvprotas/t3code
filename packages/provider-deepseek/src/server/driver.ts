import { TextGenerationError } from "@t3tools/contracts/git";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  buildSelectOptionDescriptor,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  providerModelsFromSettings,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  makeProviderSnapshotSettingsSource,
  haveProviderSnapshotSettingsChanged,
} from "@t3tools/provider-core/server/snapshotSettings";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TextGeneration from "@t3tools/provider-core/server/textGenerationOperations";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import { isCommandAvailable } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { DeepSeekSettings, driver, label } from "../settings.ts";
import { makeAdapter } from "./adapter.ts";
import { openSdk, record, protocolError, type SdkServices } from "./sdk.ts";
import { contentText } from "./turn.ts";

const capabilities = createModelCapabilities({
  optionDescriptors: [
    buildSelectOptionDescriptor({
      id: "reasoningEffort",
      label: "Reasoning",
      options: [
        { value: "off", label: "Off" },
        { value: "low", label: "Low" },
        { value: "high", label: "High", isDefault: true },
        { value: "max", label: "Max" },
      ],
    }),
  ],
});
const models = [
  { slug: "deepseek-flash", name: "DeepSeek V4.1 Flash", isCustom: false, capabilities },
  { slug: "deepseek-v4-pro", name: "DeepSeek V4 Pro", isCustom: false, capabilities },
];

const makeEnvironment = Effect.fn("DeepSeek.environment")(function* (
  instanceId: ProviderInstanceId,
  config: DeepSeekSettings,
  environment: Parameters<typeof mergeProviderInstanceEnvironment>[0],
) {
  const host = yield* ProviderHost.ProviderHost;
  const path = yield* Path.Path;
  const base = yield* HostProcess.Environment;
  const env = yield* mergeProviderInstanceEnvironment(
    environment,
    Object.fromEntries(Object.entries(base).filter(([key]) => !/^(DEEPSEEK_|DSH_)/i.test(key))),
  );
  if (!env.DSH_HOME?.trim()) delete env.DSH_HOME;
  if (config.authMethod === "deepseek-official") {
    if (typeof config.apiKey === "string" && config.apiKey.trim())
      env.DEEPSEEK_API_KEY = config.apiKey.trim();
    // dsh gives its saved credentials precedence over an environment key.
    env.DSH_HOME ??= path.join(host.paths.stateDir, "deepseek", instanceId);
  } else {
    delete env.DEEPSEEK_API_KEY;
    env.DSH_HOME ??= path.join(yield* HostProcess.HomeDirectory, ".dsh");
  }
  return env;
});

const makeTextGeneration = Effect.fn("DeepSeek.textGeneration")(function* (
  settings: DeepSeekSettings,
  env: NodeJS.ProcessEnv,
) {
  const services = yield* Effect.context<SdkServices>();
  return TextGeneration.fromRunner(
    "DeepSeek",
    TextGeneration.withoutInvestigation(label, (request) =>
      Effect.gen(function* () {
        const output = yield* Effect.scoped(
          Effect.gen(function* () {
            const sdk = yield* openSdk({
              settings,
              env,
              cwd: request.cwd,
              modelSelection: request.modelSelection,
              textOnly: true,
              permissionMode: "read-only",
            });
            const sessionId = yield* randomUuidV4;
            let text = "";
            let complete = false;
            sdk.listen((frame) => {
              if (frame.id !== undefined)
                return sdk.respond(
                  frame.id,
                  frame.method === "approval/request"
                    ? { outcome: "rejected" }
                    : { cancelled: true },
                );
              if (frame.method === "session.event" && frame.params?.sessionId === sessionId) {
                const event = record(frame.params.event),
                  data = record(event.data);
                if (event.type === "assistant/message")
                  text = contentText(record(data.message).content);
                if (event.type === "turn/end") complete = record(data.reason).kind === "completed";
              }
              return Effect.void;
            });
            yield* sdk.request("session/prompt", {
              sessionId,
              contentBlocks: [{ type: "text", text: request.prompt }],
            });
            yield* sdk.request("session/wait", { sessionId });
            if (!complete || !text) return yield* protocolError("Empty DeepSeek response");
            return text;
          }),
        ).pipe(
          Effect.provide(services),
          Effect.timeout("2 minutes"),
          Effect.mapError(
            (cause) =>
              new TextGenerationError({
                operation: request.operation,
                detail: "DeepSeek text generation failed.",
                cause,
              }),
          ),
        );
        return yield* TextGeneration.decodeJsonReply(request, label, output);
      }),
    ),
  );
});

export type DeepSeekDriverEnv = Effect.Services<ReturnType<typeof makeAdapter>>;
export const DeepSeekDriver: ProviderDriver<DeepSeekSettings, DeepSeekDriverEnv> = {
  driverKind: driver,
  metadata: { displayName: label, supportsMultipleInstances: true },
  configSchema: DeepSeekSettings,
  defaultConfig: () => Schema.decodeSync(DeepSeekSettings)({}),
  create: Effect.fn("DeepSeekDriver.create")(function* (input) {
    const { instanceId, enabled, displayName, accentColor } = input;
    const settings = { ...input.config, enabled };
    const env = yield* makeEnvironment(instanceId, settings, input.environment);
    const orchestrationAdapter = yield* makeAdapter(instanceId, settings, env);
    const textGeneration = yield* makeTextGeneration(settings, env);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: driver,
      instanceId,
    });
    const stamp = withInstanceIdentity({
      driverKind: driver,
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const settingsSource = yield* makeProviderSnapshotSettingsSource(settings);
    const present = Effect.fn("DeepSeek.snapshot")(function* (
      installed: boolean,
      checking = false,
    ) {
      const needsKey = settings.authMethod === "deepseek-official" && !env.DEEPSEEK_API_KEY;
      const message = !enabled
        ? "DeepSeek Harness is disabled."
        : checking
          ? "Checking DeepSeek Harness…"
          : !installed
            ? "Install @deepseek-ai/dsh on this host or set the path to dsh."
            : needsKey
              ? "Set a DeepSeek API key in provider settings."
              : undefined;
      return stamp(
        buildServerProvider({
          driver,
          enabled,
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          presentation: {
            displayName: label,
            showInteractionModeToggle: true,
            supportsConversationRollback: false,
            reportsContextWindow: true,
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          },
          models: providerModelsFromSettings(models, settings.customModels, capabilities),
          slashCommands: enabled ? [COMPACT_SLASH_COMMAND] : [],
          probe: {
            installed,
            version: null,
            status: checking ? "warning" : !installed || needsKey ? "error" : "ready",
            auth: { status: needsKey ? "unauthenticated" : "unknown", type: settings.authMethod },
            ...(message ? { message } : {}),
          },
        }),
      );
    });
    const services = yield* Effect.context<SdkServices>();
    const snapshot = yield* makeManagedServerProvider({
      ...settingsSource,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      resolveMaintenance: () =>
        Effect.succeed({ provider: driver, packageName: null, update: null }),
      initialSnapshot: () => present(false, true),
      checkProvider: enabled
        ? isCommandAvailable(settings.binaryPath, { env }).pipe(
            Effect.provide(services),
            Effect.flatMap((found) => present(found)),
          )
        : present(false),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver,
            instanceId,
            detail: "Failed to initialize DeepSeek status.",
            cause,
          }),
      ),
    );
    return {
      instanceId,
      driverKind: driver,
      displayName,
      accentColor,
      enabled,
      continuationIdentity,
      snapshot,
      orchestrationAdapter,
      textGeneration,
    };
  }),
};
