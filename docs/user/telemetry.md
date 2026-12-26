# Product usage data and diagnostics

**Product analytics and T3 Connect diagnostics are off by default in this fork.** No analytics or tracing destination is bundled. Local logs and resource monitoring remain available. On Apple Silicon Macs, the Stable channel checks this fork’s GitHub releases for updates.

The mobile app omits Expo Observe and does not fetch over-the-air updates from Expo. Install the signed APK from the [fork releases](https://github.com/nvprotas/t3code/releases) to update Android. Update each remote server separately.

## Levels

In the web and desktop apps, open **Settings → General → Privacy & telemetry** to see the current level and any lock. This device starts at **Off**. A server can send usage events only after its operator [enables delivery](#environment-variables-and-managed-policies). The mobile apps have no usage level of their own. Each connected server applies its own level to the events it sends.

- [**Off**](#turning-telemetry-off) stops usage events, automatic error reports, connection diagnostics and agent feedback delivery. T3 Code sends no event when you turn telemetry off.
- **Minimal** sends [usage events](#what-minimal-sends) with hashed IDs. It is the starting server level after an operator enables delivery, unless a different level is saved or set in the environment.
- **Full** adds [custom model names and more diagnostics](#what-full-adds), such as crash and performance reports. A custom model name [can reveal a private deployment](#what-full-can-reveal).

Usage events omit prompts, responses and file contents. You can include conversation text in an [agent feedback](#agent-feedback) report that you preview and approve.

### What Minimal sends

- **App and host** details include the app version, release channel, operating system, CPU architecture, WSL distribution family, server mode, client type and counts of threads and projects.
- **Client** details can include the browser, device model and connection method when supplied by other clients. Fork clients omit analytics fields from connection URLs.
- **Turn** details include the provider, catalog model name, reasoning effort, service tier, permission and interaction mode, how the turn started, outcome, duration and token counts.
- **Tool and feature** details include T3 tool names, outcomes, error codes, delegated task results, some feature names and the outcome of ChatGPT sign-in and account transfer.
- **[Identifiers](#identifiers)** can link an install to a T3 Connect account or devices.

Each event has its own ID and timestamp. No level sends repository names. Minimal uses a model name from the bundled catalog or a provider’s own list for a direct sign-in. These lists can include early-access models. Other models appear as `custom:<driver>`, for example `custom:codex`. This protects names from custom endpoints and gateways, cloud deployments such as Bedrock, and sign-ins T3 Code cannot identify.

### What Full adds

- Custom model names, after filtering.
- Provider sign-in type (such as a Claude plan, an API key or a custom endpoint), the number of provider instances, and the provider drivers you enabled.
- Names of server settings you changed from their default, never their values. Other clients can also supply enabled Labs features.
- Counts of commands, file changes, file searches, web searches, subagents and other tool calls in a turn. Commands and file paths are excluded.
- Counts for built-in provider tools such as Read and Grep, and T3 Code's own tools. All others count as “other”. Full never sends the name of an MCP server or custom tool.
- The version of the provider CLI, when it is a plain version number.
- Time to first output, how long the database took to open at startup, and event-loop stall signals with memory use.
- A summary of slow operations at most once every 6 hours. This includes the number of app requests and Git operations, typical and slowest times, the 10 slowest of each by operation name, and the database file size. The summary excludes live updates that stay open, arguments, paths, branch names and SQL.
- A count each time a provider process stops by itself during a turn, with the provider name.
- A count when the desktop window's process dies or the server did not stop cleanly, with a reason from a fixed list. T3 Code sends at most one of these an hour for each.
- The result of a server update and the two version numbers.
- Automatic error reports with the error class or failure code, up to 8 T3 Code source file names with line numbers, a fingerprint and a repeat count. Provider errors can include the provider and model. Reports exclude the error message and full stack. A client reports an error only when both the client and host are at Full.

## Identifiers

- **Install ID.** When telemetry is enabled, each server or desktop install creates a random ID in the `anonymous-id` file in its state directory (`~/.t3/userdata/anonymous-id` by default). Events carry a SHA-256 hash of it. Anyone with the raw ID and the stored events can match them.
- **Device and account IDs.** Fork clients omit device and account hashes when connecting. At Minimal or Full a server can report a hash of its own linked T3 Connect account or hashes received from other clients.

These IDs link events from one install over time. T3 Code does not use your Claude, OpenAI or other provider account to identify you.

## What Full can reveal

A custom model name can reveal a private deployment, an internal proxy, or a company name. T3 Code filters out URLs, spaces, unusual characters and common token and email patterns. When it recognizes a local model path, it keeps only the file name. Filtering cannot catch every sensitive value. Treat the name as sent.

If this is sensitive, keep Minimal or choose Off.

## How your choice applies

Your choice is saved on this device. T3 Code can also apply it to connected hosts that you can change. Settings lists a host when its level differs from this device. The default level on a new device does not change any host.

- **Lowering** applies at once to those hosts. Later, a device with the lower choice also lowers a host when it connects, unless the host has a newer choice. This uses the time of each choice, so device clocks can change the result. A tie goes to the more private level.
- **Choosing Full** applies immediately to this device and to your connected computers that are below Full. If one of them is Off, T3 Code asks first, and only the computers you select change. A host that connects later keeps its level. To include it, apply Full again.
- **Raising to Minimal** asks first, and applies only to the hosts you select. Hosts you did not select keep their level. Lowering this device never raises a host that is lower, unless you select it.
- **Read-only, offline, locked and older hosts** keep their level. T3 Code lists the reason when you confirm a change. Hosts from before the three levels ignore the saved choice. Use `T3CODE_TELEMETRY_ENABLED=false` on those hosts.
- **Paused hosts** wait for the desktop login shell. Full skips them, and a raise to Minimal leaves them unselected by default.
- **Failed saves** appear in the list of unchanged hosts. If this device cannot save a lower level, it uses the lower level until reload or restart. You can apply the level again to retry. If it cannot save a higher level, no host is raised.
- **Unreadable settings** cause T3 Code to use Off at startup. A running server keeps the last level it read.

## Turning telemetry off

T3 Code saves Off on this device and sends the setting to [connected computers you can change](#how-your-choice-applies). Each device or host that applies Off stops sending telemetry, drops queued events and cancels retries. Turning telemetry back on does not send the discarded events.

Requests already in progress can finish. Turning telemetry off leaves [previously sent data](#your-data), your own [OpenTelemetry export](#export-diagnostics-to-your-own-opentelemetry-receiver), local logs and [agent activity](#agent-activity-for-mobile-notifications) unchanged. Provider requests, T3 Connect and update checks continue to work.

## Environment variables and managed policies

A [managed policy](./managed-policy.md#other-capabilities) with `"telemetry": false` or `DO_NOT_TRACK=1` blocks product analytics and relay tracing. Both also require `T3CODE_TELEMETRY_ENABLED=true`. The same rules apply in CI. A saved level or `T3CODE_TELEMETRY_TIER` alone cannot enable delivery.

To enable product analytics, the server operator must set all three variables before starting the process.

- `T3CODE_TELEMETRY_ENABLED=true` allows telemetry at the saved level. A saved Off stays Off.
- `T3CODE_TELEMETRY_HOST` specifies the collector base URL. The collector must accept `POST /v2/events`.
- `T3CODE_TELEMETRY_KEY` must still be set to a nonempty value for compatibility with earlier fork builds. The new protocol omits the key from requests, so it provides no authentication.

After this opt-in, `T3CODE_TELEMETRY_TIER=off|minimal|full` can lock the level above or below the saved setting. An unknown value means Off. The desktop app and a browser opened from the server show what locks the level. A lock also caps this device's own reports to other computers. It never replaces your saved choice.

Desktop waits for your login shell to check for an opt-out. On macOS and Linux, use your login shell profile. On Windows use your PowerShell profile, or Windows user environment variables when using a WSL backend. Restart the app after changing the environment.

## Separate diagnostics

Server relay tracing requires the same opt-in, a level of Minimal or Full and a separate tracing destination. Set `T3CODE_RELAY_CLIENT_OTLP_TRACES_URL` to an HTTPS endpoint and supply `T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET` and `T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN`. The analytics collector and tracing destination are independent.

Traces may contain step timings, request paths, environment and thread IDs, error types, an app session ID and the app version. They omit addresses, logs, error messages and stack frames. The OpenTelemetry switches `T3CODE_OTEL_SDK_DISABLED` and `OTEL_SDK_DISABLED` also control tracing. Choosing Off drops pending traces.

## Your data

If your operator enables delivery, the configured receivers determine where data goes and how long it is kept. Contact their operator to request a copy or deletion. Agent feedback and relay traces omit the analytics install ID.

## Agent feedback

Choose how agents report bugs or missing capabilities in **Settings → Maintenance → Agent feedback**. Reports use the configured analytics collector and stay local when delivery is disabled.

- **Off** disables feedback tools and `t3 feedback`. This is the default.
- **When I ask** shows a report for your approval before sending.
- **Automatic** also lets agents report T3 Code problems on their own. These reports can include the problem kind, tool or command name, error code, provider, and model. They exclude report and conversation text. This mode enables `t3 feedback` CLI reporting (up to 10 reports per hour).

A report you approve contains what the agent expected, what happened, and any workaround (up to 300 characters each), plus an outline of recent turns without their text. If you select **Include the conversation**, it also contains up to 16 KB of conversation text. A report sent without a card contains only the problem kind, the tool or command name, the error code when known, and the provider and model.

Before saving a report, T3 Code tries to remove your home folder, username, hostname, workspace paths, branch, project title, Git remotes, and secret-like strings. This is best effort, so read the preview. Reports are sent without your install ID or host details.

T3 Code keeps a copy of each report on your machine. See them with `t3 feedback list [--json]`. Reports leave your machine only while telemetry is Minimal or Full. When it is Off, the card says the report was not sent.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project and thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). It works independently of telemetry. Turn it off on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

This sends traces, metrics, and logs to a receiver that you run. It is separate from T3 Code telemetry, and Off does not stop it.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`T3CODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
