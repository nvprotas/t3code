import { assert, it } from "@effect/vitest";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { resolveRelayClientTracingConfig } from "./publicConfig.ts";
import { allowedFor, relayLayer } from "./relayTracing.ts";

const tracesTo = (policy?: ManagedPolicyDocument) =>
  Effect.service(RelayTracing.RelayClientTracer).pipe(
    Effect.provide(
      relayLayer(
        { serviceName: "t3code-server", runtime: "node", client: "environment-server" },
        (set) => Effect.sync(() => set("minimal")),
        { tracesUrl: "https://traces.example.com", tracesDataset: "relay", tracesToken: "token" },
      ).pipe(Layer.provide(ManagedPolicy.layerTest(policy)), Layer.provide(FetchHttpClient.layer)),
    ),
    Effect.map(Option.isSome),
  );

it.effect("a policy with telemetry off stops relay tracing to T3 Connect", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* tracesTo());
    assert.isFalse(
      yield* tracesTo({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { telemetry: false },
      }),
    );
  }),
);

it("reports the server's relay tracing policy to clients", () => {
  const enabled = { T3CODE_TELEMETRY_ENABLED: "true" };
  assert.isFalse(allowedFor({}, undefined));
  assert.isFalse(allowedFor({ T3CODE_TELEMETRY_ENABLED: "false" }, undefined));
  assert.isFalse(allowedFor({ CI: "true" }, undefined));
  assert.isTrue(allowedFor({ ...enabled, CI: "true" }, undefined));
  assert.isFalse(allowedFor(enabled, undefined, "off"));
  assert.isFalse(
    allowedFor({ ...enabled, T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" }, undefined, "full"),
  );
  assert.isFalse(
    allowedFor(enabled, {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { telemetry: false },
    }),
  );
});

it("requires both operator consent and a tracing destination", () => {
  const destination = {
    T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://traces.example.com/v1/traces",
    T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "relay",
    T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "token",
  };
  const enabled = { T3CODE_TELEMETRY_ENABLED: "true" };
  assert.isNull(resolveRelayClientTracingConfig(enabled));
  assert.isNull(resolveRelayClientTracingConfig({ ...destination, T3CODE_TELEMETRY_TIER: "full" }));
  assert.isNotNull(resolveRelayClientTracingConfig({ ...enabled, ...destination }));
});
