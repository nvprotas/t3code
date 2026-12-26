import { describe, expect, it, vi } from "@effect/vitest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as TestHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as GitVerseApi from "./GitVerseApi.ts";
import { make, makeDiscovery } from "./GitVerseSourceControlProvider.ts";
import { checkoutUrl, sourceSelector } from "./gitVerseSource.ts";

const context = {
  provider: {
    kind: SourceControlProviderKind.make("gitverse"),
    name: "GitVerse",
    baseUrl: "https://gitverse.ru",
  },
  remoteName: "upstream",
  remoteUrl: "git@gitverse.ru:acme/app.git",
};
const repository = {
  full_name: "acme/app",
  clone_url: "https://gitverse.ru/acme/app.git",
  ssh_url: "git@gitverse.ru:acme/app.git",
  default_branch: "main",
};
const pull = (number = 1, owner = "alice", merged = false) => ({
  number,
  title: "Feature",
  body: "Description",
  html_url: `https://gitverse.ru/acme/app/pull/${number}`,
  state: merged ? "closed" : "open",
  merged,
  draft: true,
  head: {
    ref: "feature/auth",
    sha: "a".repeat(40),
    repo: { full_name: `${owner}/fork`, owner: { login: owner } },
  },
  base: {
    ref: "main",
    sha: "b".repeat(40),
    repo: { full_name: "acme/app", owner: { login: "acme" } },
  },
  updated_at: "2026-11-01T12:00:00Z",
});
const fs = FileSystem.layerNoop({ readFileString: () => Effect.succeed("PR body") });
const apiLayer = (overrides: Partial<GitVerseApi.GitVerseApi["Service"]> = {}) =>
  Layer.succeed(GitVerseApi.GitVerseApi)({
    request: () => Effect.succeed(JSON.stringify(pull())),
    page: () => Effect.succeed({ text: "[]", nextPage: null }),
    ...overrides,
  });

describe("GitVerse source control", () => {
  it("keeps fork selectors and the configured SSH port", () => {
    expect(sourceSelector({ headSelector: "alice:fork:feature/auth" })).toEqual({
      owner: "alice",
      repository: "alice/fork",
      refName: "feature/auth",
    });
    expect(
      sourceSelector({
        headSelector: "feature/auth",
        source: { repository: "alice/fork", refName: "feature/auth" },
      }).owner,
    ).toBe("alice");
    expect(checkoutUrl("ssh://git@gitverse.ru:2222/acme/app.git", "alice/fork")).toBe(
      "ssh://git@gitverse.ru:2222/alice/fork.git",
    );
    expect(checkoutUrl("https://gitverse.ru/acme/app.git", "alice/fork")).toBe(
      "https://gitverse.ru/alice/fork.git",
    );
  });
  it.effect("paginates fork selectors and filters merged state and exact repository", () =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const otherFork = pull(4, "alice", true);
      otherFork.head.repo.full_name = "alice/other";
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mergeAll(
            fs,
            TestHost.layer(),
            apiLayer({
              page: (input) => {
                paths.push(input.path);
                return Effect.succeed(
                  paths.length === 1
                    ? {
                        text: JSON.stringify([pull(1, "bob", true), pull(2, "alice"), otherFork]),
                        nextPage: 2,
                      }
                    : { text: JSON.stringify([pull(3, "alice", true)]), nextPage: null },
                );
              },
            }),
          ),
        ),
      );
      const result = yield* provider.listChangeRequests({
        cwd: "/repo",
        context,
        headSelector: "alice:feature/auth",
        source: { owner: "alice", repository: "alice/fork", refName: "feature/auth" },
        state: "merged",
        limit: 1,
      });
      expect(result.map((item) => item.number)).toEqual([3]);
      expect(result[0]).toMatchObject({
        state: "merged",
        isCrossRepository: true,
        headRepositoryNameWithOwner: "alice/fork",
        isDraft: true,
      });
      expect(Option.isSome(result[0]!.updatedAt)).toBe(true);
      expect(paths).toHaveLength(2);
      const query = new URL(paths[0]!, "https://gitverse.ru").searchParams;
      expect(query.has("head")).toBe(false);
      expect(Object.fromEntries(query)).toMatchObject({
        state: "closed",
        per_page: "100",
        page: "1",
      });
    }),
  );

  it.effect(
    "finds an unqualified branch with a slash across list pages and limits matching pulls",
    () =>
      Effect.gen(function* () {
        const pages: string[] = [];
        const provider = yield* make.pipe(
          Effect.provide(
            Layer.mergeAll(
              fs,
              TestHost.layer(),
              apiLayer({
                page: (input) => {
                  const query = new URL(input.path, "https://gitverse.ru").searchParams;
                  expect(query.has("head")).toBe(false);
                  pages.push(query.get("page")!);
                  const matching = { ...pull(2), head: { ...pull().head, ref: "bugfix/auth" } };
                  return Effect.succeed(
                    pages.length === 1
                      ? { text: JSON.stringify([pull()]), nextPage: 4 }
                      : {
                          text: JSON.stringify([matching, { ...matching, number: 3 }]),
                          nextPage: 7,
                        },
                  );
                },
              }),
            ),
          ),
        );
        const result = yield* provider.listChangeRequests({
          cwd: "/repo",
          context,
          headSelector: "bugfix/auth",
          state: "open",
          limit: 1,
        });
        expect(result.map((item) => item.number)).toEqual([2]);
        expect(pages).toEqual(["1", "4"]);
      }),
  );

  it.effect(
    "resolves URL references independently of the checkout and numeric refs through its remote",
    () =>
      Effect.gen(function* () {
        const request = vi.fn<GitVerseApi.GitVerseApi["Service"]["request"]>(() =>
          Effect.succeed(JSON.stringify(pull())),
        );
        const provider = yield* make.pipe(
          Effect.provide(
            Layer.mergeAll(
              fs,
              apiLayer({ request }),
              TestHost.layer({
                git: {
                  resolvePrimaryRemoteName: () => Effect.succeed("upstream"),
                  readConfigValue: () => Effect.succeed(context.remoteUrl),
                },
              }),
            ),
          ),
        );
        yield* provider.getChangeRequest({
          cwd: "/repo",
          reference: "https://gitverse.ru/other/repo/pull/12",
        });
        yield* provider.getChangeRequest({ cwd: "/repo", reference: "#4" });
        expect(request.mock.calls.map(([input]) => input.path)).toEqual([
          "/repos/other/repo/pulls/12",
          "/repos/acme/app/pulls/4",
        ]);
        const invalid = yield* provider
          .getChangeRequest({ cwd: "/repo", reference: "https://github.com/acme/app/pull/12" })
          .pipe(Effect.result);
        expect(Result.isFailure(invalid)).toBe(true);
        expect(request).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect(
    "creates a draft against the selected target and preserves the fork owner and name",
    () =>
      Effect.gen(function* () {
        const request = vi.fn<GitVerseApi.GitVerseApi["Service"]["request"]>(() =>
          Effect.succeed("{}"),
        );
        const provider = yield* make.pipe(
          Effect.provide(Layer.mergeAll(fs, TestHost.layer(), apiLayer({ request }))),
        );
        yield* provider.createChangeRequest({
          cwd: "/repo",
          context,
          headSelector: "alice:feature/auth",
          source: { refName: "feature/auth", owner: "alice", repository: "alice/fork" },
          target: { refName: "release", owner: "upstream", repository: "app" },
          baseRefName: "main",
          title: "Feature",
          bodyFile: "/body",
          draft: true,
        });
        expect(request.mock.calls[0]![0]).toMatchObject({
          host: "gitverse.ru",
          method: "POST",
          path: "/repos/upstream/app/pulls",
          body: {
            head: "alice:feature/auth",
            head_repo: "fork",
            base: "release",
            title: "Feature",
            body: "PR body",
            draft: true,
          },
        });
      }),
  );

  it.effect.each(["alice", "acme"])(
    "creates a repository for %s using the documented endpoint",
    (owner) =>
      Effect.gen(function* () {
        const request = vi.fn<GitVerseApi.GitVerseApi["Service"]["request"]>((input) =>
          Effect.succeed(JSON.stringify(input.path === "/user" ? { login: "alice" } : repository)),
        );
        const provider = yield* make.pipe(
          Effect.provide(Layer.mergeAll(fs, TestHost.layer(), apiLayer({ request }))),
        );
        expect(
          yield* provider.createRepository({
            cwd: "/repo",
            repository: `${owner}/app`,
            visibility: "private",
          }),
        ).toEqual({
          nameWithOwner: "acme/app",
          url: repository.clone_url,
          sshUrl: repository.ssh_url,
        });
        expect(request.mock.calls[1]![0]).toMatchObject({
          path: owner === "alice" ? "/user/repos" : "/orgs/acme/repos",
          body: { name: "app", private: true, auto_init: false },
        });
      }),
  );

  it.effect("reads clone URLs and default branch and rejects malformed responses", () =>
    Effect.gen(function* () {
      const request = vi.fn<GitVerseApi.GitVerseApi["Service"]["request"]>(() =>
        Effect.succeed(JSON.stringify(repository)),
      );
      const provider = yield* make.pipe(
        Effect.provide(Layer.mergeAll(fs, TestHost.layer(), apiLayer({ request }))),
      );
      expect(
        yield* provider.getRepositoryCloneUrls({ cwd: "/repo", repository: "acme/app" }),
      ).toMatchObject({ nameWithOwner: "acme/app", sshUrl: repository.ssh_url });
      expect(yield* provider.getDefaultBranch({ cwd: "/repo", context })).toBe("main");
      request.mockImplementation(() => Effect.succeed("{}"));
      expect(
        Result.isFailure(
          yield* provider.getDefaultBranch({ cwd: "/repo", context }).pipe(Effect.result),
        ),
      ).toBe(true);
    }),
  );

  it.effect.each([false, true])(
    "checks out an existing fork branch; force=%s keeps local modifications safe",
    (force) =>
      Effect.gen(function* () {
        const events: string[] = [];
        const provider = yield* make.pipe(
          Effect.provide(
            Layer.mergeAll(
              fs,
              apiLayer(),
              TestHost.layer({
                git: {
                  ensureRemote: (input) => {
                    expect(input.url).toBe("git@gitverse.ru:alice/fork.git");
                    return Effect.succeed("fork");
                  },
                  listLocalBranchNames: () => Effect.succeed(["pulls/1"]),
                  fetchRemoteTrackingBranch: () =>
                    Effect.sync(() => {
                      events.push("fetch");
                    }),
                  setBranchUpstream: () => Effect.void,
                  switchRef: (input) => {
                    events.push(`switch:${input.refName}`);
                    return Effect.succeed({ refName: input.refName });
                  },
                  execute: (input) => {
                    events.push(input.args.join(" "));
                    return Effect.succeed(TestHost.processOutput(""));
                  },
                },
              }),
            ),
          ),
        );
        yield* provider.checkoutChangeRequest({ cwd: "/repo", context, reference: "1", force });
        expect(events).toEqual([
          "check-ref-format --branch feature/auth",
          "fetch",
          "switch:pulls/1",
          ...(force ? [`reset --keep ${"a".repeat(40)}`] : []),
        ]);
      }),
  );

  it.effect("creates a local branch from the fork and refuses a deleted fork", () =>
    Effect.gen(function* () {
      const fetchRemoteBranch = vi.fn(() => Effect.void);
      const request = vi.fn<GitVerseApi.GitVerseApi["Service"]["request"]>(() =>
        Effect.succeed(JSON.stringify(pull())),
      );
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mergeAll(
            fs,
            apiLayer({ request }),
            TestHost.layer({
              git: {
                execute: () => Effect.succeed(TestHost.processOutput("")),
                ensureRemote: () => Effect.succeed("fork"),
                listLocalBranchNames: () => Effect.succeed([]),
                fetchRemoteBranch,
                setBranchUpstream: () => Effect.void,
                switchRef: (input) => Effect.succeed({ refName: input.refName }),
              },
            }),
          ),
        ),
      );
      yield* provider.checkoutChangeRequest({ cwd: "/repo", context, reference: "1" });
      expect(fetchRemoteBranch).toHaveBeenCalledWith({
        cwd: "/repo",
        remoteName: "fork",
        remoteBranch: "feature/auth",
        localBranch: "pulls/1",
      });
      const deleted = pull();
      request.mockImplementation(() =>
        Effect.succeed(JSON.stringify({ ...deleted, head: { ...deleted.head, repo: null } })),
      );
      expect(
        Result.isFailure(
          yield* provider
            .checkoutChangeRequest({ cwd: "/repo", context, reference: "1" })
            .pipe(Effect.result),
        ),
      ).toBe(true);
      expect(fetchRemoteBranch).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("discovery probes /user and decodes the account", () =>
    Effect.gen(function* () {
      const request = vi.fn<GitVerseApi.GitVerseApi["Service"]["request"]>(() =>
        Effect.succeed('{"login":"alice"}'),
      );
      const discovery = yield* makeDiscovery.pipe(Effect.provide(apiLayer({ request })));
      const auth = yield* discovery.probeAuth;
      expect(auth.status).toBe("authenticated");
      expect(Option.getOrNull(auth.account)).toBe("alice");
      expect(request.mock.calls[0]![0]).toMatchObject({ host: "gitverse.ru", path: "/user" });
    }),
  );

  it.effect.each(["unauthenticated", "rate-limited", "failed"] as const)(
    "discovery reports %s without exposing errors",
    (reason) =>
      Effect.gen(function* () {
        const discovery = yield* makeDiscovery.pipe(
          Effect.provide(
            apiLayer({
              request: () =>
                Effect.fail(
                  new GitVerseApi.GitVerseApiError({
                    operation: "probeAuth",
                    reason,
                    status: null,
                  }),
                ),
            }),
          ),
        );
        expect((yield* discovery.probeAuth).status).toBe(
          reason === "unauthenticated" ? "unauthenticated" : "unknown",
        );
      }),
  );
});
