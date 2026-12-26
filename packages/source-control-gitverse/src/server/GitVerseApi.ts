import { requireSettingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { definition, settings } from "../shared/definition.ts";

export class GitVerseApiError extends Schema.TaggedError<GitVerseApiError>()("GitVerseApiError", {
  operation: Schema.String,
  status: Schema.NullOr(Schema.Int),
  reason: Schema.Literals(["unauthenticated", "rate-limited", "not-found", "failed"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.status === null
      ? `GitVerse ${this.operation} failed: ${this.reason}`
      : `GitVerse ${this.operation} returned HTTP ${this.status}`;
  }
}

interface ApiRequest {
  readonly host: string;
  readonly operation: string;
  readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  readonly path: string;
  readonly body?: unknown;
}

export class GitVerseApi extends Context.Service<
  GitVerseApi,
  {
    readonly request: (input: ApiRequest) => Effect.Effect<string, GitVerseApiError>;
    readonly page: (
      input: ApiRequest,
    ) => Effect.Effect<{ text: string; nextPage: number | null }, GitVerseApiError>;
  }
>()("@t3tools/source-control-gitverse/server/GitVerseApi") {}

const isGitVerseApiError = Schema.is(GitVerseApiError);
const origin = "https://api.gitverse.ru";
const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const host = yield* SourceControlHost.SourceControlHost;
  const page = Effect.fn("GitVerseApi.page")(function* (input: ApiRequest) {
    const error = (
      reason: GitVerseApiError["reason"],
      status: number | null = null,
      cause?: unknown,
    ) => new GitVerseApiError({ operation: input.operation, reason, status, cause });
    const url = URL.parse(input.path, origin);
    if (
      input.host !== "gitverse.ru" ||
      !input.path.startsWith("/") ||
      url?.origin !== origin ||
      url.username ||
      url.password
    ) {
      return yield* error("failed");
    }
    yield* Effect.annotateCurrentSpan({
      "gitverse.operation": input.operation,
      "http.request.method": input.method ?? "GET",
    });
    const config = yield* host.settings
      .getWithSecrets(definition.kind)
      .pipe(Effect.mapError((cause) => error("failed", null, cause)));
    const { token } = readSourceControlHostSettings(
      settings,
      config.sourceControlHosts[definition.kind],
    );
    const value = yield* requireSettingsSecretLiteral(token, config.secretProviders).pipe(
      Effect.mapError((cause) => error("unauthenticated", null, cause)),
    );
    if (!value?.trim()) return yield* error("unauthenticated");
    const req = HttpClientRequest.make(input.method ?? "GET")(url.href).pipe(
      HttpClientRequest.bearerToken(value.trim()),
      HttpClientRequest.setHeader("accept", "application/vnd.gitverse.object+json;version=1"),
    );
    return yield* Effect.gen(function* () {
      const response = yield* http.execute(
        input.body === undefined ? req : HttpClientRequest.bodyJsonUnsafe(req, input.body),
      );
      const status = response.status;
      yield* Effect.annotateCurrentSpan("http.response.status_code", status);
      if (status < 200 || status >= 300) {
        return yield* error(
          status === 401
            ? "unauthenticated"
            : status === 404
              ? "not-found"
              : status === 429
                ? "rate-limited"
                : "failed",
          status,
        );
      }
      const link = /<([^>]+)>;\s*rel="next"/iu.exec(response.headers.link ?? "")?.[1];
      const next = link && URL.parse(link, url.href);
      const pageNumber = next && Number(next.searchParams.get("page"));
      return {
        text: yield* response.text,
        nextPage:
          typeof pageNumber === "number" &&
          Number.isSafeInteger(pageNumber) &&
          pageNumber > Number(url.searchParams.get("page") ?? 1)
            ? pageNumber
            : null,
      };
    }).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(Duration.seconds(30)),
      Effect.mapError((cause) =>
        isGitVerseApiError(cause) ? cause : error("failed", null, cause),
      ),
    );
  });
  const request = Effect.fn("GitVerseApi.request")((input: ApiRequest) =>
    page(input).pipe(Effect.map((result) => result.text)),
  );
  return GitVerseApi.of({ page, request });
});

export const layer = Layer.effect(GitVerseApi, make);
