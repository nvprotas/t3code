import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as GitVerseApi from "./GitVerseApi.ts";
import * as GitVerseIssueTracker from "./GitVerseIssueTracker.ts";

const target = { cwd: "/checkout", host: "gitverse.ru", scope: "acme/web" };
const issueTarget = { ...target, key: "42" };
const issue = {
  number: 42,
  title: "Focus lost",
  body: "Repro",
  html_url: "https://gitverse.ru/acme/web/issues/42",
  user: { login: "author", name: "Author" },
  state: "open",
  created_at: "2026-07-01T00:00:00+02:00",
  updated_at: "2026-07-02T00:00:00Z",
  labels: [{ name: "bug", color: "ff0000" }],
  assignees: [{ login: "alice" }],
  locked: true,
};
const listing = {
  ...target,
  involvement: "all" as const,
  state: "all" as const,
  sort: "updated" as const,
  limit: 20,
};
type Request = Parameters<GitVerseApi.GitVerseApi["Service"]["request"]>[0];
type Reply = { readonly text: string; readonly nextPage: number | null };
const reply = (value: unknown, nextPage: number | null = null): Reply => ({
  text: JSON.stringify(value),
  nextPage,
});
function tracker(answer: (input: Request) => Reply) {
  return GitVerseIssueTracker.make.pipe(
    Effect.provide(
      Layer.mock(GitVerseApi.GitVerseApi)({
        request: (input) => Effect.sync(() => answer(input).text),
        page: (input) => Effect.sync(() => answer(input)),
      }),
    ),
  );
}
function detailAnswer(input: Request): Reply {
  const url = new URL(input.path, "https://api.gitverse.ru");
  switch (url.pathname) {
    case "/user":
      return reply({ login: "viewer" });
    case "/repos/acme/web":
      return reply({ permissions: { push: false, admin: false } });
    case "/repos/acme/web/issues/42":
      return reply(issue);
    case "/repos/acme/web/issues/42/comments":
      return reply([{ id: 7, user: null, body: "Deleted author", created_at: issue.updated_at }]);
    case "/repos/acme/web/issues/42/timeline":
      return url.searchParams.get("page") === "1"
        ? reply(
            [
              {
                id: 1,
                type: "change_title",
                new_title: "Focus lost",
                created_at: issue.updated_at,
              },
            ],
            3,
          )
        : reply([
            {
              id: 2,
              type: "label",
              body: "1",
              label: { name: "bug" },
              created_at: issue.updated_at,
            },
          ]);
    case "/repos/acme/web/issues/42/development":
      return reply({
        pulls: [
          {
            number: 5,
            title: "Fix focus",
            html_url: "https://gitverse.ru/acme/other/pulls/5",
            state: "closed",
            merged: true,
            draft: false,
            base: { repo: { full_name: "acme/other" } },
          },
        ],
      });
    default:
      throw new Error(`Unexpected path: ${input.path}`);
  }
}

describe("GitVerseIssueTracker", () => {
  it.effect("reads issue details, all timeline pages, comments and linked development", () =>
    Effect.gen(function* () {
      const calls: Request[] = [];
      const api = yield* tracker((input) => {
        calls.push(input);
        return detailAnswer(input);
      });
      const detail = yield* api.getIssue(issueTarget);
      expect(detail).toMatchObject({
        key: "42",
        body: "Repro",
        author: { login: "author", name: "Author" },
        createdAt: "2026-06-30T22:00:00.000Z",
        viewer: "viewer",
        viewerPermissions: {
          setState: false,
          edit: false,
          labels: false,
          assignees: false,
          comment: false,
        },
        comments: [{ id: "7", author: null, body: "Deleted author" }],
        commentsCursor: null,
        events: [
          { kind: "renamed", detail: "Focus lost" },
          { kind: "labeled", detail: "bug" },
        ],
        linkedPullRequests: [
          { repository: "acme/other", number: 5, state: "merged", closesIssue: false },
        ],
      });
      expect(calls.some((call) => call.path.endsWith("per_page=50&page=3"))).toBe(true);
      expect(api.capabilities).toMatchObject({ reactions: false, templates: false });
      expect(api.setState).toBeUndefined();
      expect(api.setReaction).toBeUndefined();
      expect(api.listTemplates).toBeUndefined();
    }),
  );

  it.effect(
    "uses documented list filters, omits all state, excludes pull requests, follows API cursor",
    () =>
      Effect.gen(function* () {
        const calls: Request[] = [];
        const api = yield* tracker((input) => {
          calls.push(input);
          return reply([issue, { ...issue, number: 43, pull_request: {} }], 4);
        });
        const result = yield* api.listIssues({
          ...listing,
          labels: ["bug", "ui"],
          query: " focus ",
          involvement: "authored",
          viewer: "alice",
          assignee: "bob",
        });
        expect(result.items.map((item) => item.key)).toEqual(["42"]);
        expect(result.nextCursor).toBe("4");
        const params = new URL(calls[0]!.path, "https://api.gitverse.ru").searchParams;
        expect(Object.fromEntries(params)).toEqual({
          sort: "updated",
          direction: "desc",
          q: "focus",
          labels: "bug,ui",
          created_by: "alice",
          assigned_by: "bob",
          per_page: "20",
          page: "1",
        });
        expect(params.has("type")).toBe(false);
      }),
  );

  it.effect("keeps both assigned-to-me and named assignee constraints", () =>
    Effect.gen(function* () {
      const api = yield* tracker(() =>
        reply([issue, { ...issue, number: 44, assignees: [{ login: "bob" }] }]),
      );
      const result = yield* api.listIssues({
        ...listing,
        involvement: "assigned",
        viewer: "ALICE",
        assignee: "bob",
      });
      expect(result.items.map((item) => item.key)).toEqual(["42"]);
    }),
  );

  it.effect("sends label names and assignee logins directly, preserves explicit clearing", () =>
    Effect.gen(function* () {
      const calls: Request[] = [];
      const api = yield* tracker((input) => {
        calls.push(input);
        return reply(issue);
      });
      const created = yield* api.create!({
        ...target,
        title: "New",
        body: "Text",
        labels: ["bug"],
        assignees: ["alice"],
      });
      yield* api.update!({ ...issueTarget, body: "", labels: [], assignees: [] });
      yield* api.comment!({ ...issueTarget, body: "Comment" });
      expect(created.key).toBe("42");
      expect(calls).toEqual([
        {
          host: "gitverse.ru",
          operation: "create",
          path: "/repos/acme/web/issues",
          method: "POST",
          body: { title: "New", body: "Text", labels: ["bug"], assignees: ["alice"] },
        },
        {
          host: "gitverse.ru",
          operation: "update",
          path: "/repos/acme/web/issues/42",
          method: "PATCH",
          body: { body: "", labels: [], assignees: [] },
        },
        {
          host: "gitverse.ru",
          operation: "comment",
          path: "/repos/acme/web/issues/42/comments",
          method: "POST",
          body: { body: "Comment" },
        },
      ]);
    }),
  );

  it.effect("paginates the documented unpaged comments locally", () =>
    Effect.gen(function* () {
      const comments = Array.from({ length: 51 }, (_, index) => ({
        id: index + 1,
        body: String(index),
        user: null,
        created_at: issue.updated_at,
      }));
      const api = yield* tracker((input) => {
        expect(input.path).toBe("/repos/acme/web/issues/42/comments");
        return reply(comments);
      });
      expect(yield* api.getComments({ ...issueTarget, cursor: "1" })).toMatchObject({
        comments: Array.from({ length: 50 }, (_, i) => ({ id: String(i + 1) })),
        nextCursor: "2",
      });
      expect(yield* api.getComments({ ...issueTarget, cursor: "2" })).toMatchObject({
        comments: [{ id: "51" }],
        nextCursor: null,
      });
    }),
  );

  it.effect("lists candidates with endpoint-specific pagination and truncation", () =>
    Effect.gen(function* () {
      const api = yield* tracker((input) => {
        if (input.path === "/repos/acme/web/labels?limit=50&page=1")
          return reply([{ name: "bug" }], 2);
        expect(input.path).toBe("/repos/acme/web/collaborators?per_page=50&page=1");
        return reply([{ login: "alice", name: "Alice" }]);
      });
      expect(yield* api.listCandidates!(target)).toEqual({
        labels: [{ name: "bug", color: null, description: null }],
        assignees: [{ id: "alice", login: "alice", name: "Alice", avatarUrl: null }],
        truncated: true,
      });
    }),
  );

  it.effect("rejects invalid identifiers/cursors without API requests", () =>
    Effect.gen(function* () {
      const api = yield* tracker(() => {
        throw new Error("Must not request");
      });
      for (const key of ["0", "-1", "42/x", "9007199254740993"]) {
        expect(yield* api.getIssue({ ...issueTarget, key }).pipe(Effect.flip)).toMatchObject({
          reason: "not-found",
        });
      }
      expect(yield* api.listIssues({ ...listing, cursor: "bad" }).pipe(Effect.flip)).toMatchObject({
        operation: "listIssues",
        reason: "failed",
      });
      expect(
        yield* api.getComments({ ...issueTarget, cursor: "0" }).pipe(Effect.flip),
      ).toMatchObject({ operation: "getComments", reason: "failed" });
    }),
  );

  it.effect("refuses PR keys and malformed API responses", () =>
    Effect.gen(function* () {
      const api = yield* tracker(() => reply({ ...issue, pull_request: {} }));
      expect(yield* api.getIssue(issueTarget).pipe(Effect.flip)).toMatchObject({
        reason: "not-found",
      });
      const broken = yield* tracker(() => ({ text: "<html>no</html>", nextPage: null }));
      expect(yield* broken.listIssues(listing).pipe(Effect.flip)).toMatchObject({
        reason: "failed",
        detail: "GitVerse returned an invalid response.",
      });
    }),
  );

  it.effect("maps shared API error categories without exposing transport details", () =>
    Effect.gen(function* () {
      for (const reason of ["unauthenticated", "rate-limited", "not-found", "failed"] as const) {
        const error = new GitVerseApi.GitVerseApiError({ operation: "test", reason, status: 429 });
        const api = yield* GitVerseIssueTracker.make.pipe(
          Effect.provide(
            Layer.mock(GitVerseApi.GitVerseApi)({
              request: () => Effect.fail(error),
              page: () => Effect.fail(error),
            }),
          ),
        );
        expect(yield* api.getViewer(target).pipe(Effect.flip)).toMatchObject({
          tracker: "gitverse",
          operation: "getViewer",
          reason,
        });
        expect(yield* api.listIssues(listing).pipe(Effect.flip)).toMatchObject({
          tracker: "gitverse",
          operation: "listIssues",
          reason,
        });
      }
    }),
  );

  it.effect(
    "grants authors edit and writers metadata access, but archived repositories are read-only",
    () =>
      Effect.gen(function* () {
        for (const archived of [false, true]) {
          const api = yield* tracker((input) =>
            input.path === "/repos/acme/web"
              ? reply({ archived, permissions: { push: true, admin: false } })
              : detailAnswer(input),
          );
          expect((yield* api.getIssue(issueTarget)).viewerPermissions).toEqual({
            setState: false,
            edit: !archived,
            labels: !archived,
            assignees: !archived,
            comment: !archived,
          });
        }
        const api = yield* tracker((input) =>
          input.path === "/user" ? reply({ login: "AUTHOR" }) : detailAnswer(input),
        );
        expect((yield* api.getIssue(issueTarget)).viewerPermissions).toMatchObject({
          edit: true,
          labels: false,
        });
      }),
  );

  it.effect("confirms issue links with a single read and rejects cycling timeline pagination", () =>
    Effect.gen(function* () {
      const api = yield* tracker((input) => {
        expect(input.path).toBe("/repos/acme/web/issues/42");
        return reply(issue);
      });
      expect(yield* api.getIssueLink!(issueTarget)).toEqual({
        title: "Focus lost",
        displayKey: "#42",
        url: issue.html_url,
      });
      const cyclic = yield* tracker((input) =>
        input.path.includes("/timeline") ? reply([], 1) : detailAnswer(input),
      );
      expect(yield* cyclic.getIssue(issueTarget).pipe(Effect.flip)).toMatchObject({
        reason: "failed",
        detail: "GitVerse returned an invalid next page.",
      });
    }),
  );
});
