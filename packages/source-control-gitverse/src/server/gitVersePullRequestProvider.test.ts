import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as GitVerseApi from "./GitVerseApi.ts";
import * as Provider from "./GitVersePullRequestProvider.ts";
import * as Json from "./gitVersePullRequestJson.ts";

const reference = { cwd: "/repo", host: "gitverse.ru", repository: "owner/repo", number: 42 };
const at = "2026-11-01T12:00:00Z";
const repository = {
  full_name: "owner/repo",
  default_branch: "main",
  permissions: { push: true, admin: false },
};
const pull = {
  number: 42,
  title: "Test",
  body: "Description",
  html_url: "https://gitverse.ru/owner/repo/pull/42",
  user: { login: "author" },
  state: "open",
  draft: false,
  merged: false,
  mergeable: true,
  head: { ref: "feature/topic", sha: "head", repo: repository },
  base: { ref: "main", sha: "base", repo: repository },
  created_at: at,
  updated_at: at,
  closed_at: null,
  merged_at: null,
  additions: 2,
  deletions: 1,
  changed_files: 1,
  requested_reviewers: [{ login: "reviewer" }],
};
type Request = Parameters<GitVerseApi.GitVerseApi["Service"]["request"]>[0];
const setup = (
  reply: (input: Request) => unknown,
  nextPage: (input: Request) => number | null = () => null,
) =>
  Provider.make.pipe(
    Effect.provide(
      Layer.mock(GitVerseApi.GitVerseApi)({
        request: (input) =>
          Effect.sync(() => {
            const value = reply(input);
            return typeof value === "string" ? value : JSON.stringify(value);
          }),
        page: (input) =>
          Effect.sync(() => ({ text: JSON.stringify(reply(input)), nextPage: nextPage(input) })),
      }),
    ),
  );
const readReply = (input: Request) =>
  input.path === "/user"
    ? { login: "reviewer" }
    : input.path === "/repos/owner/repo"
      ? repository
      : pull;

it.effect(
  "reads detail, limits actions to documented API capabilities, and refuses invalid JSON",
  () =>
    Effect.gen(function* () {
      const provider = yield* setup((input) =>
        input.path.includes("/actions/runs")
          ? { workflow_runs: [], total_count: 0 }
          : readReply(input),
      );
      const detail = yield* provider.getChangeRequest(reference);
      assert.strictEqual(detail.headSha, "head");
      assert.deepStrictEqual(
        detail.reviewers.map((user) => user.login),
        ["reviewer"],
      );
      assert.deepStrictEqual(detail.viewerPermissions.actions, ["close", "update-branch"]);
      assert.deepStrictEqual(detail.mergeCapabilities, {
        merge: false,
        squash: false,
        rebase: false,
      });
      assert.isFalse(provider.capabilities.actions.includes("merge"));
      assert.isFalse(provider.capabilities.review.resolve);
      const invalid = yield* setup(() => "<html>not JSON</html>");
      const error = yield* Effect.flip(invalid.getChangeRequestSummary!(reference));
      assert.strictEqual(error.reason, "failed");
    }),
);

it.effect(
  "lists merged separately from closed, preserves raw offset through filtering and timestamp ties",
  () =>
    Effect.gen(function* () {
      const page = [
        { ...pull, number: 1, state: "closed", merged: false },
        { ...pull, number: 2, state: "closed", merged: true },
        { ...pull, number: 3, state: "closed", merged: true },
      ];
      const provider = yield* setup((input) => {
        const url = new URL(input.path, "https://api.gitverse.ru");
        assert.strictEqual(url.searchParams.get("state"), "closed");
        assert.strictEqual(url.searchParams.get("sort"), "updated");
        assert.strictEqual(url.searchParams.get("direction"), "desc");
        return page;
      });
      const input = {
        ...reference,
        involvement: "all" as const,
        viewer: "reviewer",
        state: "merged" as const,
        limit: 1,
      };
      const first = yield* provider.listChangeRequests(input);
      assert.deepStrictEqual(
        first.items.map((item) => item.number),
        [2],
      );
      assert.strictEqual(first.cursorAdvance, 2);
      assert.isTrue(first.truncated);
      const second = yield* provider.listChangeRequests({
        ...input,
        cursor: { delivered: 2, updatedBefore: at },
      });
      assert.deepStrictEqual(
        second.items.map((item) => item.number),
        [3],
      );
      assert.isFalse(second.truncated);
    }),
);

it.effect("filters authored and reviewing involvement and follows authoritative pagination", () =>
  Effect.gen(function* () {
    const provider = yield* setup(
      (input) => {
        const page = new URL(input.path, "https://api.gitverse.ru").searchParams.get("page");
        return page === "1"
          ? [{ ...pull, number: 1, requested_reviewers: [] }]
          : [{ ...pull, number: 2 }];
      },
      (input) =>
        new URL(input.path, "https://api.gitverse.ru").searchParams.get("page") === "1" ? 2 : null,
    );
    const page = yield* provider.listChangeRequests({
      ...reference,
      involvement: "reviewing",
      viewer: "REVIEWER",
      state: "open",
      limit: 10,
    });
    assert.deepStrictEqual(
      page.items.map((item) => item.number),
      [2],
    );
    assert.strictEqual(page.cursorAdvance, 2);
  }),
);

it.effect(
  "creates a pending review with exact line positions and submits its event separately",
  () =>
    Effect.gen(function* () {
      const calls: Request[] = [];
      const provider = yield* setup((input) => {
        calls.push(input);
        return { id: 91 };
      });
      yield* provider.submitReview({
        ...reference,
        verdict: "request-changes",
        body: "Fix this",
        expectedHeadSha: "head",
        comments: [
          { path: "a.ts", position: { kind: "deleted", oldLine: 3 }, body: "old" },
          { path: "b.ts", position: { kind: "added", newLine: 5 }, body: "new" },
          {
            path: "c.ts",
            position: { kind: "context", oldLine: 8, newLine: 9, side: "left" },
            body: "context",
          },
        ],
      });
      assert.deepStrictEqual(
        calls.map((call) => [call.method, call.path]),
        [
          ["POST", "/repos/owner/repo/pulls/42/reviews"],
          ["POST", "/repos/owner/repo/pulls/42/reviews/91/events"],
        ],
      );
      assert.deepStrictEqual(calls[0]?.body, {
        event: "PENDING",
        body: "Fix this",
        commit_id: "head",
        comments: [
          { path: "a.ts", old_position: 3, body: "old" },
          { path: "b.ts", new_position: 5, body: "new" },
          { path: "c.ts", old_position: 8, body: "context" },
        ],
      });
      assert.deepStrictEqual(calls[1]?.body, { event: "REQUEST_CHANGES", body: "Fix this" });
    }),
);

it.effect(
  "updates branch with head fencing, closes/reopens, and deletes only safe same-repository branches",
  () =>
    Effect.gen(function* () {
      const calls: Request[] = [];
      let pr = pull;
      const provider = yield* setup((input) => {
        if (!input.method) return input.path.endsWith("/pulls/42") ? pr : readReply(input);
        calls.push(input);
        return pr;
      });
      yield* provider.runAction({
        ...reference,
        action: "update-branch",
        expectedHeadSha: "expected",
        updateMethod: "merge",
      });
      assert.deepStrictEqual(calls[0]?.body, { expected_head_sha: "expected" });
      yield* provider.runAction({ ...reference, action: "close" });
      assert.deepStrictEqual(calls[1]?.body, { state: "closed" });
      pr = { ...pull, state: "closed" };
      yield* provider.runAction({ ...reference, action: "reopen" });
      assert.deepStrictEqual(calls[2]?.body, { state: "open" });
      yield* provider.runAction({ ...reference, action: "delete-branch" });
      assert.strictEqual(calls[3]?.path, "/repos/owner/repo/git/refs/heads/feature/topic");
      pr = { ...pr, head: { ...pr.head, ref: "main" } };
      assert.strictEqual(
        (yield* Effect.flip(provider.runAction({ ...reference, action: "delete-branch" }))).reason,
        "forbidden",
      );
      assert.strictEqual(calls.length, 4);
      yield* Effect.flip(provider.runAction({ ...reference, action: "merge" }));
      assert.strictEqual(calls.length, 4);
    }),
);

it.effect(
  "reads paginated file diffs, signals omitted patches, and rejects unsupported commit filters",
  () =>
    Effect.gen(function* () {
      const provider = yield* setup(
        () => [
          {
            filename: "new name.ts",
            previous_filename: "old name.ts",
            status: "renamed",
            additions: 1,
            deletions: 1,
            sha: "blob",
            patch: "@@ -1 +1 @@\n-old\n+new",
          },
          { filename: "large.ts", status: "modified", additions: 100, deletions: 0, sha: "large" },
        ],
        () => 2,
      );
      const diff = yield* provider.getDiff(reference);
      assert.include(diff.patch, 'diff --git "a/old name.ts" "b/new name.ts"');
      assert.include(diff.patch, "@@ -1 +1 @@\n-old\n+new");
      assert.isTrue(diff.truncated);
      assert.strictEqual(diff.nextCursor, "2");
      yield* Effect.flip(provider.getDiff({ ...reference, commit: "other" }));
      assert.deepStrictEqual(
        Json.patch({
          filename: "delete.ts",
          status: "removed",
          additions: 0,
          deletions: 1,
          sha: "old",
          patch: "@@ -1 +0,0 @@\n-gone",
        }).includes("+++ /dev/null"),
        true,
      );
    }),
);

it.effect("reads ordinary comments and reviews and reports unavailable inline threads", () =>
  Effect.gen(function* () {
    const provider = yield* setup((input) =>
      input.path.endsWith("/issues/42/comments")
        ? [{ id: 1, body: "comment", user: { login: "author" }, created_at: at }]
        : input.path.includes("/reviews?")
          ? [
              {
                id: 2,
                body: "approved",
                user: { login: "reviewer" },
                state: "APPROVED",
                submitted_at: at,
                comments_count: 1,
              },
              {
                id: 3,
                body: "private draft",
                user: { login: "reviewer" },
                state: "PENDING",
                submitted_at: null,
                comments_count: 0,
              },
            ]
          : input.path.includes("/commits?")
            ? []
            : { ...pull, comments: 1, review_comments: 1 },
    );
    const activity = yield* provider.getChangeRequestActivity(reference);
    assert.deepStrictEqual(
      activity.comments.map((comment) => comment.body),
      ["comment", "approved"],
    );
    assert.isTrue(activity.reviewThreadsTruncated);
    assert.deepStrictEqual(activity.reviewThreads, []);
  }),
);

it.effect("writes comments, replies and edits through their documented, distinct paths", () =>
  Effect.gen(function* () {
    const calls: Request[] = [];
    const provider = yield* setup((input) => {
      calls.push(input);
      return {};
    });
    yield* provider.comment({ ...reference, body: "hello" });
    yield* provider.updateComment!({
      ...reference,
      commentId: "17",
      kind: "issue-comment",
      body: "edited",
    });
    yield* provider.replyToThread({ ...reference, threadId: "23", body: "reply" });
    assert.deepStrictEqual(
      calls.map((call) => [call.method, call.path, call.body]),
      [
        ["POST", "/repos/owner/repo/issues/42/comments", { body: "hello" }],
        ["PATCH", "/repos/owner/repo/issues/42/comments/17", { body: "edited" }],
        ["POST", "/repos/owner/repo/pulls/42/comments", { body: "reply", in_reply_to: 23 }],
      ],
    );
    yield* Effect.flip(
      provider.updateComment!({
        ...reference,
        commentId: "17",
        kind: "review-comment",
        body: "edited",
      }),
    );
    assert.strictEqual(calls.length, 3);
  }),
);

it.effect(
  "maps API authentication, rate limit, not found and forbidden errors without masking them",
  () =>
    Effect.gen(function* () {
      for (const [reason, status, expected] of [
        ["unauthenticated", 401, "unauthenticated"],
        ["rate-limited", 429, "rate-limited"],
        ["not-found", 404, "not-found"],
        ["failed", 403, "forbidden"],
      ] as const) {
        const provider = yield* Provider.make.pipe(
          Effect.provide(
            Layer.mock(GitVerseApi.GitVerseApi)({
              request: () =>
                Effect.fail(
                  new GitVerseApi.GitVerseApiError({ operation: "read", reason, status }),
                ),
            }),
          ),
        );
        assert.strictEqual((yield* Effect.flip(provider.getViewer(reference))).reason, expected);
      }
    }),
);
