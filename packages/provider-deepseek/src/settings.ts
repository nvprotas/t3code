import { CustomModelSetting } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  secretSetting,
} from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const driver = ProviderDriverKind.make("deepseek");
export const label = "DeepSeek Harness";

export const DeepSeekSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("dsh").pipe(
      Schema.annotateKey({
        title: "Binary path",
        providerSettingsForm: { placeholder: "dsh", clearWhenEmpty: "omit" },
      }),
    ),
    authMethod: Schema.Literals(["deepseek-account", "deepseek-official"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("deepseek-account" as const)),
      Schema.annotateKey({
        title: "Sign-in method",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "deepseek-account", label: "DeepSeek Account" },
            { value: "deepseek-official", label: "API key" },
          ],
        },
      }),
    ),
    apiKey: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API key",
        providerSettingsForm: {
          control: "password",
          placeholder: "DEEPSEEK_API_KEY",
          clearWhenEmpty: "omit",
          visibleWhen: { field: "authMethod", values: ["deepseek-official"] },
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["binaryPath", "authMethod", "apiKey"] },
);
export type DeepSeekSettings = typeof DeepSeekSettings.Type;
