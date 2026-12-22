# Product usage data and diagnostics

This fork ships with product analytics and T3 Connect diagnostics off. No PostHog or Axiom receiver is bundled. Local logs and resource monitoring remain available. On Apple Silicon Macs, the Stable channel checks this fork’s GitHub releases for updates.

The mobile app does not include Expo Observe or fetch over-the-air updates from Expo. Install the signed APK from the [fork releases](https://github.com/nvprotas/t3code/releases) to update Android. Update each remote server separately. A new client cannot change an older server’s telemetry settings.

## Product analytics and relay diagnostics

Servers send no product events by default. An operator must explicitly set `T3CODE_TELEMETRY_ENABLED=true`, `T3CODE_TELEMETRY_HOST` and `T3CODE_TELEMETRY_KEY` to enable delivery. Events can include a hashed install ID, linked T3 Connect account hash, provider, model, outcomes, timings and token counts. Fork clients omit device and account hashes from connection URLs.

Server relay tracing requires the same opt-in plus a separately configured tracing endpoint, dataset and token. `DO_NOT_TRACK=1` or a [managed policy](./managed-policy.md#other-capabilities) with `"telemetry": false` blocks both forms of delivery. Your own OpenTelemetry receiver is configured separately.

## Agent feedback

Agent feedback uses the product analytics connection. Without a configured collector, feedback stays local. If an operator enables delivery, **Settings → Labs → Agent feedback** controls what agents can submit.

- **Off** disables feedback tools and `t3 feedback`. This is the default.
- **When I ask** shows a report for your approval before sending.
- **Automatic** also lets agents report T3 Code problems on their own. These reports can include the problem kind, tool or command name, error code, provider, and model. They exclude report and conversation text. This mode enables `t3 feedback` CLI reporting (up to 10 reports per hour).

Approval cards show exact payloads (expected/actual/workaround, turn outline with no text, and optional **Include the conversation** up to 16 KB). File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. Inspect local reports with `t3 feedback list [--json]`.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
