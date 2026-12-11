import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as GitVerseApi from "./GitVerseApi.ts";
import * as Provider from "./GitVersePullRequestProvider.ts";
import * as Ci from "./gitVerseCi.ts";

const reference = { cwd: "/repo", host: "gitverse.ru", repository: "owner/repo", number: 1 };
const at = "2026-11-01T12:00:00Z";
const pull = {
  number: 1,
  title: "CI",
  body: "",
  html_url: "https://gitverse.ru/owner/repo/pull/1",
  user: { login: "author" },
  state: "open",
  draft: false,
  merged: false,
  mergeable: null,
  head: { ref: "bugfix/auth", sha: "head", repo: null },
  base: { ref: "main", sha: "base", repo: null },
  created_at: at,
  updated_at: at,
  closed_at: null,
  merged_at: null,
  additions: 0,
  deletions: 0,
  changed_files: 0,
  requested_reviewers: [],
};

it.effect("checks use only the exact head, newest job attempts, and report approval gates", () =>
  Effect.gen(function* () {
    const pages: string[] = [];
    const provider = yield* Provider.make.pipe(
      Effect.provide(
        Layer.mock(GitVerseApi.GitVerseApi)({
          request: () => Effect.succeed(JSON.stringify(pull)),
          page: (input) => {
            pages.push(input.path);
            const url = new URL(input.path, "https://api.gitverse.ru");
            assert.isFalse(url.searchParams.has("branch"));
            const runs = [
              { id: 1, index: 1, name: "Build", commit_sha: "old", status: "success", started: at },
              {
                id: 2,
                index: 2,
                name: "Build",
                commit_sha: "head",
                ref: "refs/heads/bugfix/auth",
                status: "failure",
                started: at,
              },
              {
                id: 3,
                index: 3,
                name: "Build",
                commit_sha: "head",
                ref: "refs/pull/1/head",
                status: "success",
                started: at,
              },
              {
                id: 4,
                index: 4,
                name: "Deploy",
                commit_sha: "head",
                status: "queued",
                started: at,
                need_approval: true,
              },
              {
                id: 5,
                index: 5,
                name: "Other branch",
                commit_sha: "head",
                ref: "refs/heads/other",
                status: "success",
                started: at,
              },
              {
                id: 6,
                index: 6,
                name: "Other pull",
                commit_sha: "head",
                ref: "refs/pull/2/head",
                status: "success",
                started: at,
              },
            ];
            const data = url.pathname.endsWith("/actions/runs")
              ? { workflow_runs: runs, total_count: runs.length }
              : {
                  jobs: [
                    {
                      id: url.pathname.includes("/runs/2/") ? 20 : 30,
                      run_id: 2,
                      head_sha: "head",
                      name: url.searchParams.get("page") === "2" ? "second page" : "test",
                      status: url.pathname.includes("/runs/2/") ? "failure" : "success",
                      started_at: at,
                      workflow_name: "Build",
                    },
                  ],
                  total_count: 31,
                };
            return Effect.succeed({ text: JSON.stringify(data), nextPage: null });
          },
        }),
      ),
    );
    const result = yield* provider.getChangeRequestChecks!(reference);
    assert.strictEqual(
      result.checks.find((check) => check.name === "Deploy")?.status,
      "action-required",
    );
    assert.strictEqual(result.checks.find((check) => check.name === "test")?.status, "success");
    assert.isTrue(result.checks.some((check) => check.name === "second page"));
    assert.isFalse(pages.some((path) => /\/runs\/(1|4|5|6)\/jobs/.test(path)));
  }),
);

it.effect(
  "bounds repository scans, follows total_count without Link, and marks partial checks",
  () =>
    Effect.gen(function* () {
      const pages: number[] = [];
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          Layer.mock(GitVerseApi.GitVerseApi)({
            request: () => Effect.succeed(JSON.stringify(pull)),
            page: (input) => {
              const url = new URL(input.path, "https://api.gitverse.ru");
              assert.isFalse(url.searchParams.has("branch"));
              assert.strictEqual(url.searchParams.get("per_page"), "30");
              const page = Number(url.searchParams.get("page"));
              pages.push(page);
              const workflow_runs = Array.from({ length: 30 }, (_, offset) => ({
                id: (page - 1) * 30 + offset + 1,
                index: offset + 1,
                name: "Build",
                commit_sha: "old",
                status: "success",
                started: at,
                ...(page === 1 && offset === 0
                  ? { commit_sha: "head", ref: "refs/pull/1/head", need_approval: true }
                  : {}),
              }));
              return Effect.succeed({
                text: JSON.stringify({ workflow_runs, total_count: 731 }),
                nextPage: null,
              });
            },
          }),
        ),
      );
      const result = yield* provider.getChangeRequestChecks!(reference);
      assert.deepStrictEqual(pages, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      assert.strictEqual(
        result.checks.find((check) => check.name === "Build")?.status,
        "action-required",
      );
      assert.isTrue(result.checks.some((check) => check.placeholder));
    }),
);

it.effect(
  "keeps simple branch filtering and finishes total_count pagination without a placeholder",
  () =>
    Effect.gen(function* () {
      const pages: number[] = [];
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          Layer.mock(GitVerseApi.GitVerseApi)({
            request: () =>
              Effect.succeed(JSON.stringify({ ...pull, head: { ...pull.head, ref: "feature" } })),
            page: (input) => {
              const url = new URL(input.path, "https://api.gitverse.ru");
              assert.strictEqual(url.searchParams.get("branch"), "feature");
              const page = Number(url.searchParams.get("page"));
              pages.push(page);
              return Effect.succeed({
                text: JSON.stringify({
                  workflow_runs:
                    page === 1
                      ? []
                      : [
                          {
                            id: 31,
                            index: 31,
                            name: "Build",
                            commit_sha: "head",
                            ref: "refs/heads/feature",
                            status: "queued",
                            started: at,
                            need_approval: true,
                          },
                        ],
                  total_count: 31,
                }),
                nextPage: null,
              });
            },
          }),
        ),
      );
      const result = yield* provider.getChangeRequestChecks!(reference);
      assert.deepStrictEqual(pages, [1, 2]);
      assert.strictEqual(result.checks.length, 1);
      assert.isUndefined(result.checks[0]!.placeholder);
    }),
);

it.effect("logs and retry use only same-repository documented job URLs", () =>
  Effect.gen(function* () {
    const calls: Array<Parameters<GitVerseApi.GitVerseApi["Service"]["request"]>[0]> = [];
    const provider = yield* Provider.make.pipe(
      Effect.provide(
        Layer.mock(GitVerseApi.GitVerseApi)({
          request: (input) => {
            calls.push(input);
            return Effect.succeed(input.path.endsWith("/logs") ? "first\nsecond\nthird\n" : "");
          },
        }),
      ),
    );
    const valid = { name: "Build", url: "https://api.gitverse.ru/repos/owner/repo/actions/jobs/7" };
    const wrongRepo = {
      name: "Other",
      url: "https://api.gitverse.ru/repos/other/repo/actions/jobs/7",
    };
    const wrongHost = { name: "Foreign", url: "https://evil.test/repos/owner/repo/actions/jobs/7" };
    const checks = [valid, wrongRepo, wrongHost];
    const logs = yield* provider.getCheckLogs!({ ...reference, checks, tailLines: 2 });
    assert.deepStrictEqual(
      logs.map((log) => log.log),
      ["second\nthird", null, null],
    );
    assert.isTrue(logs[0]!.truncated);
    const retry = yield* provider.rerunChecks!({ ...reference, checks });
    assert.deepStrictEqual(
      retry.map((result) => result.rerun),
      [true, false, false],
    );
    assert.deepStrictEqual(calls, [
      {
        host: "gitverse.ru",
        operation: "getCheckLogs",
        path: "/repos/owner/repo/actions/jobs/7/logs",
      },
      {
        host: "gitverse.ru",
        operation: "rerunChecks",
        path: "/repos/owner/repo/actions/jobs/7/rerun",
        method: "POST",
      },
    ]);
  }),
);

it("a completed job without a conclusion is neutral, and foreign or malformed job links are rejected", () => {
  assert.strictEqual(
    Ci.check(
      { id: 1, run_id: 2, head_sha: "head", name: "test", status: "completed" },
      "owner/repo",
    ).status,
    "neutral",
  );
  for (const url of [
    null,
    "http://api.gitverse.ru/repos/owner/repo/actions/jobs/1",
    "https://api.gitverse.ru.evil.test/repos/owner/repo/actions/jobs/1",
    "https://me@api.gitverse.ru/repos/owner/repo/actions/jobs/1",
    "https://api.gitverse.ru/repos/owner/repo/actions/jobs/../99",
    "https://api.gitverse.ru/repos/owner/repo/actions/jobs/0",
  ]) {
    assert.isNull(Ci.jobId(url, "owner/repo"));
  }
});
