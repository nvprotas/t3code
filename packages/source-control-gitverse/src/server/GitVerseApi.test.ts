import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as GitVerseApi from "./GitVerseApi.ts";

it.effect("sends the token only to the public API and follows pagination by page number", () => {
  const calls: string[] = [];
  const http = HttpClient.make((request) => {
    calls.push(request.url);
    expect(request.headers.authorization).toBe("Bearer test-token");
    expect(request.headers.accept).toContain("version=1");
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response("[]", {
          headers: { link: '<https://api.gitverse.ru/repos/acme/web/issues?page=2>; rel="next"' },
        }),
      ),
    );
  });
  return Effect.gen(function* () {
    const api = yield* GitVerseApi.GitVerseApi;
    const input = { operation: "issues", host: "gitverse.ru", path: "/repos/acme/web/issues" };
    expect(yield* api.page(input)).toEqual({ text: "[]", nextPage: 2 });
    expect(yield* api.request({ ...input, host: "example.com" }).pipe(Effect.flip)).toMatchObject({
      reason: "failed",
    });
    expect(yield* api.request({ ...input, path: "//example.com" }).pipe(Effect.flip)).toMatchObject(
      { reason: "failed" },
    );
    expect(calls).toEqual(["https://api.gitverse.ru/repos/acme/web/issues"]);
  }).pipe(
    Effect.provide(
      GitVerseApi.layer.pipe(
        Layer.provide(
          TestSourceControlHost.layer({
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              sourceControlHosts: { gitverse: { token: "test-token" } },
            },
          }),
        ),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      ),
    ),
  );
});
