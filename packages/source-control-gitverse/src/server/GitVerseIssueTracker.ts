import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { IssueTrackerKind, type IssueInvolvement } from "@t3tools/contracts/issue";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type IssueScopeTarget,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as GitVerseApi from "./GitVerseApi.ts";
import {
  GitVerseIssue,
  GitVerseIssueUser,
  GitVerseIssueLabel,
  GitVerseIssueRepository,
  GitVerseIssueComment,
  GitVerseIssueEvent,
  GitVerseIssueDevelopment,
  ISSUE_STATES,
  gitVerseIssue,
  gitVerseIssueActor,
  gitVerseIssueComment,
  gitVerseIssueEvent,
  gitVerseIssuePullRequests,
} from "./gitVerseIssueJson.ts";

const KIND = IssueTrackerKind.make("gitverse");
const PAGE_SIZE = 50;
const MAX_PAGES = 100;
const INVOLVEMENT_PARAM: Record<Exclude<IssueInvolvement, "all">, string> = {
  assigned: "assigned_by",
  authored: "created_by",
  mentioned: "mentioned_by",
};
const repoPath = (scope: string) => `/repos/${scope.split("/").map(encodeURIComponent).join("/")}`;
const parsePage = (cursor: string | undefined) =>
  cursor === undefined ? 1 : /^[1-9]\d{0,6}$/.test(cursor) ? Number(cursor) : null;

export const make: Effect.Effect<IssueTrackerApi, never, GitVerseApi.GitVerseApi> = Effect.gen(
  function* () {
    const api = yield* GitVerseApi.GitVerseApi;
    const refused = (
      operation: string,
      detail: string,
      reason: IssueTrackerError["reason"] = "failed",
      cause?: unknown,
    ) =>
      new IssueTrackerError({
        tracker: KIND,
        operation,
        reason,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    const mapError = (operation: string) => (error: GitVerseApi.GitVerseApiError) =>
      refused(operation, error.message, error.reason, error);
    const decode = <A>(
      operation: string,
      text: string,
      schema: Schema.Codec<A, unknown, never, never>,
    ): Effect.Effect<A, IssueTrackerError> => {
      const result = decodeJsonResult(schema)(text);
      return Result.isSuccess(result)
        ? Effect.succeed(result.success)
        : Effect.fail(
            refused(operation, "GitVerse returned an invalid response.", "failed", result.failure),
          );
    };
    type Target = Pick<IssueScopeTarget, "host">;
    const read = <A>(
      target: Target,
      operation: string,
      path: string,
      schema: Schema.Codec<A, unknown, never, never>,
    ) =>
      api.request({ host: target.host, operation, path }).pipe(
        Effect.mapError(mapError(operation)),
        Effect.flatMap((text) => decode(operation, text, schema)),
      );
    const write = (
      target: Target,
      operation: string,
      path: string,
      method: "POST" | "PATCH",
      body: unknown,
    ) =>
      api
        .request({ host: target.host, operation, path, method, body })
        .pipe(Effect.mapError(mapError(operation)));
    const readPage = <A>(
      target: Target,
      operation: string,
      path: string,
      page: number,
      schema: Schema.Codec<A, unknown, never, never>,
      size = PAGE_SIZE,
      sizeParam = "per_page",
    ) =>
      api
        .page({
          host: target.host,
          operation,
          path: `${path}${path.includes("?") ? "&" : "?"}${sizeParam}=${size}&page=${page}`,
        })
        .pipe(
          Effect.mapError(mapError(operation)),
          Effect.flatMap((result) =>
            decode(operation, result.text, Schema.NullOr(Schema.Array(schema))).pipe(
              Effect.map((rows) => ({
                rows: rows ?? [],
                nextCursor: result.nextPage === null ? null : String(result.nextPage),
              })),
            ),
          ),
        );
    const issuePath = (input: IssueScopeTarget & { readonly key: string }, operation: string) => {
      const number = Number(input.key);
      return /^[1-9]\d*$/.test(input.key) && Number.isSafeInteger(number)
        ? Effect.succeed(`${repoPath(input.scope)}/issues/${number}`)
        : Effect.fail(
            refused(operation, "GitVerse could not find the requested issue.", "not-found"),
          );
    };
    const getIssue = (input: Target, operation: string, path: string) =>
      read(input, operation, path, GitVerseIssue).pipe(
        Effect.filterOrFail(
          (issue) => !issue.pull_request,
          () => refused(operation, "The key names a pull request, not an issue.", "not-found"),
        ),
      );
    const getViewer = (input: Target, operation: string) =>
      read(input, operation, "/user", GitVerseIssueUser).pipe(Effect.map((user) => user.login));
    const commentsPage = (input: Target, operation: string, path: string, page: number) =>
      read(
        input,
        operation,
        `${path}/comments`,
        Schema.NullOr(Schema.Array(GitVerseIssueComment)),
      ).pipe(
        Effect.map((rows) => ({
          comments: (rows ?? [])
            .slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
            .map(gitVerseIssueComment),
          nextCursor: (rows?.length ?? 0) > page * PAGE_SIZE ? String(page + 1) : null,
        })),
      );
    const timeline = Effect.fn("GitVerseIssueTracker.timeline")(function* (
      input: Target,
      path: string,
    ) {
      const rows: Array<typeof GitVerseIssueEvent.Type> = [];
      let cursor = 1;
      for (let count = 0; count < MAX_PAGES; count++) {
        const page = yield* readPage(
          input,
          "getIssue",
          `${path}/timeline`,
          cursor,
          GitVerseIssueEvent,
        );
        rows.push(...page.rows);
        if (page.nextCursor === null) return rows;
        const next = parsePage(page.nextCursor);
        if (next === null || next <= cursor)
          return yield* refused("getIssue", "GitVerse returned an invalid next page.");
        cursor = next;
      }
      return yield* refused("getIssue", "GitVerse issue timeline exceeded the page limit.");
    });

    return {
      kind: KIND,
      capabilities: {
        create: true,
        edit: true,
        comment: true,
        labels: true,
        assignees: true,
        // Public API lacks issue reaction reads/deletion and template endpoints.
        reactions: false,
        templates: false,
        linkedPullRequests: true,
        events: true,
        search: true,
      },
      getViewer: (input) => getViewer(input, "getViewer"),
      listIssues: Effect.fn("GitVerseIssueTracker.listIssues")(function* (input) {
        const page = parsePage(input.cursor);
        if (page === null) return yield* refused("listIssues", "Invalid GitVerse issue cursor.");
        const params = new URLSearchParams({ sort: input.sort, direction: "desc" });
        if (input.state !== "all") params.set("state", input.state);
        if (input.query?.trim()) params.set("q", input.query.trim());
        if (input.labels?.length) params.set("labels", input.labels.join(","));
        if (input.involvement !== "all")
          params.set(INVOLVEMENT_PARAM[input.involvement], input.viewer);
        if (input.assignee !== undefined) params.set("assigned_by", input.assignee);
        const result = yield* readPage(
          input,
          "listIssues",
          `${repoPath(input.scope)}/issues?${params}`,
          page,
          GitVerseIssue,
          Math.min(100, Math.max(1, input.limit)),
        );
        return {
          items: result.rows
            .filter((issue) => !issue.pull_request)
            .map(gitVerseIssue)
            .filter(
              (issue) =>
                input.involvement !== "assigned" ||
                input.assignee === undefined ||
                issue.assignees.some(
                  (actor) => actor.login.toLowerCase() === input.viewer.toLowerCase(),
                ),
            ),
          nextCursor: result.nextCursor,
        };
      }),
      getIssueLink: Effect.fn("GitVerseIssueTracker.getIssueLink")(function* (input) {
        const path = yield* issuePath(input, "getIssueLink");
        const issue = yield* getIssue(input, "getIssueLink", path);
        return { title: issue.title, url: issue.html_url, displayKey: `#${issue.number}` };
      }),
      getIssue: Effect.fn("GitVerseIssueTracker.getIssue")(function* (input) {
        const path = yield* issuePath(input, "getIssue");
        const issue = yield* getIssue(input, "getIssue", path);
        const [repository, viewer, events, conversation, development] = yield* Effect.all(
          [
            read(input, "getIssue", repoPath(input.scope), GitVerseIssueRepository),
            getViewer(input, "getIssue"),
            timeline(input, path),
            commentsPage(input, "getIssue", path, 1),
            read(input, "getIssue", `${path}/development`, GitVerseIssueDevelopment),
          ],
          { concurrency: 3 },
        );
        const active = !repository.archived && !repository.disabled;
        const canWrite =
          repository.permissions?.push === true || repository.permissions?.admin === true;
        const canEdit = canWrite || issue.user?.login.toLowerCase() === viewer.toLowerCase();
        return {
          ...gitVerseIssue(issue),
          body: issue.body ?? "",
          viewer,
          viewerPermissions: {
            // PATCH state is ignored for tasks; their project column determines it.
            setState: false,
            comment: active && (!issue.locked || canWrite),
            edit: active && canEdit,
            labels: active && canWrite,
            assignees: active && canWrite,
          },
          states: ISSUE_STATES,
          comments: conversation.comments,
          commentsCursor: conversation.nextCursor,
          events: events.flatMap((entry) => gitVerseIssueEvent(entry) ?? []),
          linkedPullRequests: gitVerseIssuePullRequests(development),
        };
      }),
      getComments: Effect.fn("GitVerseIssueTracker.getComments")(function* (input) {
        const page = parsePage(input.cursor);
        if (page === null) return yield* refused("getComments", "Invalid GitVerse comment cursor.");
        const path = yield* issuePath(input, "getComments");
        return yield* commentsPage(input, "getComments", path, page);
      }),
      create: Effect.fn("GitVerseIssueTracker.create")(function* (input) {
        const text = yield* write(input, "create", `${repoPath(input.scope)}/issues`, "POST", {
          title: input.title,
          body: input.body,
          labels: input.labels,
          assignees: input.assignees,
        });
        const issue = yield* decode("create", text, GitVerseIssue);
        return { key: String(issue.number), displayKey: `#${issue.number}`, url: issue.html_url };
      }),
      comment: Effect.fn("GitVerseIssueTracker.comment")(function* (input) {
        const path = yield* issuePath(input, "comment");
        yield* write(input, "comment", `${path}/comments`, "POST", { body: input.body });
      }),
      update: Effect.fn("GitVerseIssueTracker.update")(function* (input) {
        const path = yield* issuePath(input, "update");
        yield* write(input, "update", path, "PATCH", {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
          ...(input.labels === undefined ? {} : { labels: input.labels }),
          ...(input.assignees === undefined ? {} : { assignees: input.assignees }),
        });
      }),
      listCandidates: Effect.fn("GitVerseIssueTracker.listCandidates")(function* (input) {
        const [labels, assignees] = yield* Effect.all(
          [
            readPage(
              input,
              "listCandidates",
              `${repoPath(input.scope)}/labels`,
              1,
              GitVerseIssueLabel,
              PAGE_SIZE,
              "limit",
            ),
            readPage(
              input,
              "listCandidates",
              `${repoPath(input.scope)}/collaborators`,
              1,
              GitVerseIssueUser,
            ),
          ],
          { concurrency: 2 },
        );
        return {
          labels: labels.rows.map((label) => ({
            name: label.name,
            color: label.color ?? null,
            description: label.description ?? null,
          })),
          assignees: assignees.rows.flatMap((user) => {
            const actor = gitVerseIssueActor(user);
            return actor === null ? [] : [{ ...actor, id: actor.login }];
          }),
          truncated: labels.nextCursor !== null || assignees.nextCursor !== null,
        };
      }),
    };
  },
);
