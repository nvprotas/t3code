import {
  type PullRequestCapabilities,
  type PullRequestViewerPermissions,
  resolvePullRequestAuthorFilter,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import {
  PullRequestProviderError,
  tailLogLines,
  type ProviderChangeRequest,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { dedupeChecks } from "@t3tools/source-control-core/server/pullRequestChecks";
import { toIsoUtc } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as GitVerseApi from "./GitVerseApi.ts";
import * as Json from "./gitVersePullRequestJson.ts";
import * as Ci from "./gitVerseCi.ts";

const KIND = SourceControlProviderKind.make("gitverse");
// Official OpenAPI v1.12: https://gitverse.ru/gitverse/rest-api-description/content/master/v1/openapi-1.12.json
const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  search: false,
  actions: ["close", "reopen", "update-branch", "delete-branch"],
  mergeMethods: [],
  updateMethods: ["merge"],
  deleteBranch: true,
  reactions: false,
  labels: false,
  mentions: false,
  referenceSigils: [],
  review: {
    inlineComment: true,
    reply: true,
    resolve: false,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: false, listCandidates: false, searchCandidates: false },
  edit: { changeRequest: true, comment: true },
};
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const repoPath = (input: Pick<ProviderRepositoryRef, "repository">) =>
  `/repos/${input.repository.split("/").map(encodeURIComponent).join("/")}`;
const pullPath = (input: ProviderRepositoryRef & { readonly number: number }) =>
  `${repoPath(input)}/pulls/${input.number}`;
const issuePath = (input: ProviderRepositoryRef & { readonly number: number }) =>
  `${repoPath(input)}/issues/${input.number}`;
type Target = { readonly host?: string };
type PullInput = ProviderRepositoryRef & { readonly number: number };

export const make = Effect.gen(function* () {
  const api = yield* GitVerseApi.GitVerseApi;
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new PullRequestProviderError({
      provider: KIND,
      operation,
      reason: "failed",
      detail,
      ...(cause === undefined ? {} : { cause }),
    });
  const mapError = (operation: string) => (error: GitVerseApi.GitVerseApiError) =>
    new PullRequestProviderError({
      provider: KIND,
      operation,
      reason: error.status === 403 ? "forbidden" : error.reason,
      detail: error.message,
      cause: error,
    });
  const unsupported = (operation: string) =>
    Effect.fail(failure(operation, `GitVerse's public API does not support ${operation}.`));
  const decode = <A>(
    operation: string,
    text: string,
    schema: Schema.Codec<A, unknown, never, never>,
  ) => {
    const decoded = decodeJsonResult(schema)(text);
    return Result.isSuccess(decoded)
      ? Effect.succeed(decoded.success)
      : Effect.fail(failure(operation, "GitVerse returned an invalid response.", decoded.failure));
  };
  const read = <A>(
    input: Target,
    operation: string,
    path: string,
    schema: Schema.Codec<A, unknown, never, never>,
  ) =>
    api.request({ host: input.host ?? "gitverse.ru", operation, path }).pipe(
      Effect.mapError(mapError(operation)),
      Effect.flatMap((text) => decode(operation, text, schema)),
    );
  const write = (
    input: Target,
    operation: string,
    path: string,
    method: "POST" | "PATCH" | "PUT" | "DELETE",
    body?: unknown,
  ) =>
    api
      .request({
        host: input.host ?? "gitverse.ru",
        operation,
        path,
        method,
        ...(body === undefined ? {} : { body }),
      })
      .pipe(Effect.mapError(mapError(operation)), Effect.asVoid);
  const readPage = Effect.fn("GitVersePullRequestProvider.readPage")(function* <A>(
    input: Target,
    operation: string,
    path: string,
    page: number,
    schema: Schema.Codec<A, unknown, never, never>,
    size = PAGE_SIZE,
    sizeParam = "per_page",
  ) {
    const response = yield* api
      .page({
        host: input.host ?? "gitverse.ru",
        operation,
        path: `${path}${path.includes("?") ? "&" : "?"}${sizeParam}=${size}&page=${page}`,
      })
      .pipe(Effect.mapError(mapError(operation)));
    const value = yield* decode(operation, response.text, schema);
    if (
      response.nextPage !== null &&
      (!Number.isSafeInteger(response.nextPage) || response.nextPage <= page)
    )
      return yield* failure(operation, "GitVerse returned an invalid next page.");
    return { value, nextPage: response.nextPage };
  });
  const rows = Effect.fn("GitVersePullRequestProvider.rows")(function* <A>(
    input: Target,
    operation: string,
    path: string,
    schema: Schema.Codec<A, unknown, never, never>,
    size = PAGE_SIZE,
    sizeParam = "per_page",
  ) {
    const items: A[] = [];
    let page = 1;
    for (let count = 0; count < MAX_PAGES; count++) {
      const result = yield* readPage(
        input,
        operation,
        path,
        page,
        Schema.NullOr(Schema.Array(schema)),
        size,
        sizeParam,
      );
      items.push(...(result.value ?? []));
      if (result.nextPage === null) return { items, truncated: false };
      page = result.nextPage;
    }
    return { items, truncated: true };
  });
  const getPull = (input: PullInput) =>
    read(input, "getChangeRequest", pullPath(input), Json.PullRequest);
  const getRepo = (input: ProviderRepositoryRef) =>
    read(input, "getRepository", repoPath(input), Json.Repository);
  const getViewer = (input: Target) =>
    read(input, "getViewer", "/user", Json.User).pipe(Effect.map((user) => user.login));
  const permissions = (
    repo: typeof Json.Repository.Type,
    pr: typeof Json.PullRequest.Type,
    viewer: string,
  ): PullRequestViewerPermissions => {
    const active = !repo.archived;
    const canWrite = repo.permissions?.push === true || repo.permissions?.admin === true;
    const author = pr.user?.login.toLowerCase() === viewer.toLowerCase();
    const canEdit = active && (author || canWrite);
    const open = !pr.merged && pr.state === "open";
    const sameRepo = pr.head.repo?.full_name === repo.full_name;
    return {
      actions: [
        ...(canEdit && !pr.merged ? [open ? ("close" as const) : ("reopen" as const)] : []),
        ...(active && canWrite && open ? ["update-branch" as const] : []),
        ...(active &&
        canWrite &&
        !open &&
        sameRepo &&
        pr.head.ref !== repo.default_branch &&
        pr.head.ref !== pr.base.ref
          ? ["delete-branch" as const]
          : []),
      ],
      comment: active && (!pr.locked || canWrite),
      resolve: false,
      verdicts: active && open ? (author ? ["comment"] : CAPABILITIES.review.verdicts) : [],
      requestReviewers: false,
      labels: false,
      editChangeRequest: canEdit,
      maintainerEdits: canEdit,
      updateMethods: active && canWrite && open ? ["merge"] : [],
    };
  };
  const getPermissions = Effect.fn("GitVersePullRequestProvider.getViewerPermissions")(function* (
    input: PullInput,
  ) {
    const [repo, pr, viewer] = yield* Effect.all(
      [getRepo(input), getPull(input), getViewer(input)],
      { concurrency: 3 },
    );
    return permissions(repo, pr, viewer);
  });
  const readChecks = Effect.fn("GitVersePullRequestProvider.readChecks")(function* (
    input: PullInput,
    pr: typeof Json.PullRequest.Type,
  ) {
    const runs: Array<typeof Ci.Run.Type> = [];
    // GitVerse rejects branch filters containing a slash before authentication.
    const query = pr.head.ref.includes("/")
      ? ""
      : `?${new URLSearchParams({ branch: pr.head.ref })}`;
    let incomplete = false;
    let page = 1;
    for (let count = 0; count < MAX_PAGES; count++) {
      const result = yield* readPage(
        input,
        "getChangeRequestChecks",
        `${repoPath(input)}/actions/runs${query}`,
        page,
        Ci.Runs,
        30,
      );
      runs.push(
        ...result.value.workflow_runs.filter(
          (run) =>
            run.commit_sha === pr.head.sha &&
            (run.ref === undefined ||
              run.ref === `refs/heads/${pr.head.ref}` ||
              run.ref === `refs/pull/${input.number}/head`),
        ),
      );
      const nextPage = result.nextPage ?? (page * 30 < result.value.total_count ? page + 1 : null);
      if (nextPage === null) break;
      if (count === MAX_PAGES - 1) incomplete = true;
      page = nextPage;
    }
    const entries = yield* Effect.forEach(
      runs,
      Effect.fn("GitVersePullRequestProvider.readRunChecks")(function* (run) {
        const runEntry = {
          check: Ci.runCheck(run, input.repository),
          workflowName: run.name,
          at: run.started,
          sequence: run.id,
        };
        if (run.need_approval) return [runEntry];
        const jobs: Array<typeof Ci.Job.Type> = [];
        let jobsPage = 1;
        for (let count = 0; count < MAX_PAGES; count++) {
          const result = yield* readPage(
            input,
            "getChangeRequestChecks",
            `${repoPath(input)}/actions/runs/${run.id}/jobs`,
            jobsPage,
            Ci.Jobs,
            30,
          );
          jobs.push(...result.value.jobs.filter((job) => job.head_sha === pr.head.sha));
          const nextJobsPage =
            result.nextPage ?? (jobsPage * 30 < result.value.total_count ? jobsPage + 1 : null);
          if (nextJobsPage === null) break;
          if (count === MAX_PAGES - 1)
            return yield* failure(
              "getChangeRequestChecks",
              "GitVerse workflow jobs exceeded the page limit.",
            );
          jobsPage = nextJobsPage;
        }
        return jobs.length === 0
          ? [runEntry]
          : jobs.map((job) => ({
              check: Ci.check(job, input.repository),
              workflowName: job.workflow_name || run.name,
              at: job.completed_at || job.started_at || run.started,
              sequence: job.id,
            }));
      }),
      { concurrency: 3 },
    );
    return [
      ...dedupeChecks(entries.flat()),
      ...(incomplete
        ? [
            {
              name: "Workflow checks incomplete",
              status: "action-required" as const,
              placeholder: true,
              description:
                "GitVerse workflow history exceeded the page limit. Some checks could not be listed.",
              url: null,
            },
          ]
        : []),
    ];
  });
  const summary = (pr: typeof Json.PullRequest.Type) => ({
    ...Json.changeRequest(pr),
    headSha: pr.head.sha,
    changedFiles: pr.changed_files,
  });
  const filesPage = (input: PullInput, page: number) =>
    readPage(
      input,
      "getDiff",
      `${pullPath(input)}/files`,
      page,
      Schema.NullOr(Schema.Array(Json.File)),
    );
  const cursorPage = (cursor: string | undefined) =>
    cursor === undefined ? 1 : /^[1-9]\d{0,6}$/.test(cursor) ? Number(cursor) : null;

  const provider: PullRequestProviderApi = {
    kind: KIND,
    capabilities: CAPABILITIES,
    readsPublicHostWithoutCheckout: true,
    servesHost: (host) => host.toLowerCase() === "gitverse.ru",
    getViewer,
    listChangeRequests: Effect.fn("GitVersePullRequestProvider.listChangeRequests")(
      function* (input) {
        const offset = input.cursor?.delivered ?? 0;
        const params = new URLSearchParams({
          state: input.state === "merged" ? "closed" : input.state,
          sort: "updated",
          direction: "desc",
        });
        const items: ProviderChangeRequest[] = [];
        let page = Math.floor(offset / PAGE_SIZE) + 1;
        let skip = offset % PAGE_SIZE;
        let consumed = 0;
        let more = true;
        const author =
          input.filters?.author === undefined
            ? null
            : resolvePullRequestAuthorFilter(input.filters.author, input.viewer).toLowerCase();
        for (let count = 0; count < MAX_PAGES && items.length < input.limit && more; count++) {
          const result = yield* readPage(
            input,
            "listChangeRequests",
            `${repoPath(input)}/pulls?${params}`,
            page,
            Schema.NullOr(Schema.Array(Json.PullRequest)),
          );
          const candidates = (result.value ?? []).slice(skip);
          skip = 0;
          let taken = 0;
          for (const raw of candidates) {
            if (items.length >= input.limit) break;
            consumed++;
            taken++;
            const pr = Json.changeRequest(raw);
            if (input.state !== "all" && input.state !== pr.state) continue;
            if (
              input.involvement === "authored" &&
              pr.author?.login.toLowerCase() !== input.viewer.toLowerCase()
            )
              continue;
            if (
              input.involvement === "reviewing" &&
              !pr.reviewRequestLogins.some(
                (login) => login.toLowerCase() === input.viewer.toLowerCase(),
              )
            )
              continue;
            if (author !== null && pr.author?.login.toLowerCase() !== author) continue;
            items.push(pr);
          }
          more = taken < candidates.length || result.nextPage !== null;
          if (result.nextPage === null) break;
          page = result.nextPage;
        }
        return { items, truncated: more, continues: true, cursorAdvance: consumed };
      },
    ),
    getChangeRequestPreview: (input) => getPull(input).pipe(Effect.map(summary)),
    getChangeRequestSummary: (input) => getPull(input).pipe(Effect.map(summary)),
    getChangeRequestChecks: Effect.fn("GitVersePullRequestProvider.getChangeRequestChecks")(
      function* (input) {
        const pr = yield* getPull(input);
        return { state: Json.changeRequest(pr).state, checks: yield* readChecks(input, pr) };
      },
    ),
    getChangeRequest: Effect.fn("GitVersePullRequestProvider.getChangeRequest")(function* (input) {
      const [pr, repo, viewer] = yield* Effect.all(
        [getPull(input), getRepo(input), getViewer(input)],
        { concurrency: 3 },
      );
      return {
        ...Json.changeRequest(pr),
        headSha: pr.head.sha,
        body: pr.body ?? "",
        changedFiles: pr.changed_files,
        closedAt: pr.closed_at === null ? null : toIsoUtc(pr.closed_at),
        mergedAt: pr.merged_at === null ? null : toIsoUtc(pr.merged_at),
        mergeCommitSha: pr.merge_commit_sha ?? null,
        mergedBy: Json.actor(pr.merged_by),
        ...(pr.maintainer_can_modify === undefined
          ? {}
          : { maintainerCanModify: pr.maintainer_can_modify }),
        reviewers: (pr.requested_reviewers ?? []).flatMap((user) => {
          const actor = Json.actor(user);
          return actor ? [actor] : [];
        }),
        checks: yield* readChecks(input, pr),
        mergeCapabilities: { merge: false, squash: false, rebase: false },
        viewerPermissions: permissions(repo, pr, viewer),
      };
    }),
    getViewerPermissions: getPermissions,
    getChangeRequestActivity: Effect.fn("GitVersePullRequestProvider.getChangeRequestActivity")(
      function* (input) {
        const [pr, comments, reviews, commits] = yield* Effect.all(
          [
            getPull(input),
            read(
              input,
              "getChangeRequestActivity",
              `${issuePath(input)}/comments`,
              Schema.NullOr(Schema.Array(Json.Comment)),
            ),
            rows(
              input,
              "getChangeRequestActivity",
              `${pullPath(input)}/reviews`,
              Json.Review,
              30,
              "limit",
            ),
            rows(input, "getChangeRequestActivity", `${pullPath(input)}/commits`, Json.Commit),
          ],
          { concurrency: 4 },
        );
        const visibleReviews = reviews.items.flatMap((review) =>
          review.state === "PENDING" || review.submitted_at === null
            ? []
            : [Json.review({ ...review, submitted_at: review.submitted_at })],
        );
        return {
          comments: [...(comments ?? []).map(Json.comment), ...visibleReviews].toSorted((a, b) =>
            a.createdAt.localeCompare(b.createdAt),
          ),
          commentCount: Math.max(pr.comments ?? 0, comments?.length ?? 0) + visibleReviews.length,
          commentsTruncated:
            reviews.truncated || commits.truncated || (pr.comments ?? 0) > (comments?.length ?? 0),
          // Public API exposes inline writes but no endpoint to read review comments/threads.
          reviewThreads: [],
          reviewThreadsTruncated: (pr.review_comments ?? 0) > 0,
          commits: commits.items.map(Json.commit),
        };
      },
    ),
    getDiff: Effect.fn("GitVersePullRequestProvider.getDiff")(function* (input) {
      if (input.commit !== undefined || input.path !== undefined)
        return yield* unsupported("filtered diffs");
      const page = cursorPage(input.cursor);
      if (page === null) return yield* failure("getDiff", "Invalid GitVerse diff cursor.");
      const result = yield* filesPage(input, page);
      const files = result.value ?? [];
      return {
        patch: files.map(Json.patch).join(""),
        truncated: files.some(
          (file) =>
            file.patch == null &&
            !(file.status === "renamed" && file.additions + file.deletions === 0),
        ),
        nextCursor: result.nextPage === null ? null : String(result.nextPage),
      };
    }),
    getDiffFilePaths: Effect.fn("GitVersePullRequestProvider.getDiffFilePaths")(function* (input) {
      if (input.commit !== undefined) return yield* unsupported("commit diffs");
      const page = cursorPage(input.cursor);
      if (page === null) return yield* failure("getDiffFilePaths", "Invalid GitVerse diff cursor.");
      const result = yield* filesPage(input, page);
      return {
        files: (result.value ?? []).map((file) => ({
          oldPath: file.previous_filename || file.filename,
          newPath: file.filename,
        })),
        nextCursor: result.nextPage === null ? null : String(result.nextPage),
      };
    }),
    getFileStats: Effect.fn("GitVersePullRequestProvider.getFileStats")(function* (input) {
      const result = yield* rows(input, "getFileStats", `${pullPath(input)}/files`, Json.File);
      return {
        files: result.items.map((file) => ({
          path: file.filename,
          additions: file.additions,
          deletions: file.deletions,
        })),
        truncated: result.truncated,
      };
    }),
    runAction: Effect.fn("GitVersePullRequestProvider.runAction")(function* (input) {
      if (!CAPABILITIES.actions.includes(input.action)) return yield* unsupported(input.action);
      if (
        input.action === "update-branch" &&
        input.updateMethod !== undefined &&
        input.updateMethod !== "merge"
      )
        return yield* unsupported("rebase branch updates");
      const [repo, pr, viewer] = yield* Effect.all(
        [getRepo(input), getPull(input), getViewer(input)],
        { concurrency: 3 },
      );
      if (!permissions(repo, pr, viewer).actions.includes(input.action))
        return yield* new PullRequestProviderError({
          provider: KIND,
          operation: "runAction",
          reason: "forbidden",
          detail: "This GitVerse pull request action is not permitted.",
        });
      switch (input.action) {
        case "close":
        case "reopen": {
          const text = yield* api
            .request({
              host: input.host,
              operation: "runAction",
              path: pullPath(input),
              method: "PATCH",
              body: { state: input.action === "close" ? "closed" : "open" },
            })
            .pipe(Effect.mapError(mapError("runAction")));
          return summary(yield* decode("runAction", text, Json.PullRequest));
        }
        case "update-branch":
          return yield* write(input, "runAction", `${pullPath(input)}/update-branch`, "PUT", {
            expected_head_sha: input.expectedHeadSha ?? pr.head.sha,
          });
        case "delete-branch":
          return yield* write(
            input,
            "runAction",
            `${repoPath(input)}/git/refs/heads/${pr.head.ref.split("/").map(encodeURIComponent).join("/")}`,
            "DELETE",
          );
      }
    }),
    updateChangeRequest: (input) =>
      write(input, "updateChangeRequest", pullPath(input), "PATCH", {
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(input.maintainerCanModify === undefined
          ? {}
          : { maintainer_can_modify: input.maintainerCanModify }),
      }),
    comment: (input) =>
      write(input, "comment", `${issuePath(input)}/comments`, "POST", { body: input.body }),
    updateComment: (input) =>
      input.kind === "issue-comment" && /^[1-9]\d*$/.test(input.commentId)
        ? write(
            input,
            "updateComment",
            `${issuePath(input)}/comments/${input.commentId}`,
            "PATCH",
            { body: input.body },
          )
        : unsupported("editing review comments"),
    submitReview: Effect.fn("GitVersePullRequestProvider.submitReview")(function* (input) {
      if (input.comments.some((comment) => comment.startPosition !== undefined))
        return yield* unsupported("range comments");
      const text = yield* api
        .request({
          host: input.host,
          operation: "submitReview",
          path: `${pullPath(input)}/reviews`,
          method: "POST",
          body: {
            event: "PENDING",
            body: input.body,
            ...(input.expectedHeadSha === undefined ? {} : { commit_id: input.expectedHeadSha }),
            comments: input.comments.map((comment) => {
              const position = comment.position;
              const oldSide =
                position.kind === "deleted" ||
                (position.kind === "context" && position.side === "left");
              return {
                path: comment.path,
                body: comment.body,
                ...(oldSide && "oldLine" in position
                  ? { old_position: position.oldLine }
                  : "newLine" in position
                    ? { new_position: position.newLine }
                    : {}),
              };
            }),
          },
        })
        .pipe(Effect.mapError(mapError("submitReview")));
      const review = yield* decode("submitReview", text, Schema.Struct({ id: Schema.Int }));
      // Creating a review never submits it; only /events publishes the pending review.
      yield* write(
        input,
        "submitReview",
        `${pullPath(input)}/reviews/${review.id}/events`,
        "POST",
        {
          event:
            input.verdict === "approve"
              ? "APPROVED"
              : input.verdict === "request-changes"
                ? "REQUEST_CHANGES"
                : "COMMENT",
          body: input.body,
        },
      );
    }),
    replyToThread: (input) =>
      /^[1-9]\d*$/.test(input.threadId) && Number.isSafeInteger(Number(input.threadId))
        ? write(input, "replyToThread", `${pullPath(input)}/comments`, "POST", {
            body: input.body,
            in_reply_to: Number(input.threadId),
          })
        : Effect.fail(failure("replyToThread", "Invalid GitVerse review comment identifier.")),
    setThreadResolution: () => unsupported("thread resolution"),
    setReaction: () => unsupported("reaction reads and removal"),
    listReviewerCandidates: () => unsupported("reviewer candidates"),
    setReviewerRequest: () => unsupported("reviewer requests"),
    getCheckLogs: Effect.fn("GitVersePullRequestProvider.getCheckLogs")(function* (input) {
      return yield* Effect.forEach(
        input.checks,
        Effect.fn("GitVersePullRequestProvider.readCheckLog")(function* (check) {
          const id = Ci.jobId(check.url, input.repository);
          if (id === null)
            return {
              ...check,
              log: null,
              truncated: false,
              detail: "This check has no GitVerse Actions job log.",
            };
          const log = yield* api
            .request({
              host: input.host,
              operation: "getCheckLogs",
              path: `${repoPath(input)}/actions/jobs/${id}/logs`,
            })
            .pipe(
              Effect.mapError(mapError("getCheckLogs")),
              Effect.catchTags({
                PullRequestProviderError: (error) =>
                  error.reason === "not-found" ? Effect.succeed(null) : Effect.fail(error),
              }),
            );
          if (log === null)
            return {
              ...check,
              log: null,
              truncated: false,
              detail: "GitVerse has no log for this job.",
            };
          return { ...check, ...tailLogLines(log, input.tailLines), detail: null };
        }),
        { concurrency: 3 },
      );
    }),
    rerunChecks: Effect.fn("GitVersePullRequestProvider.rerunChecks")(function* (input) {
      return yield* Effect.forEach(
        input.checks,
        Effect.fn("GitVersePullRequestProvider.rerunCheck")(function* (check) {
          const id = Ci.jobId(check.url, input.repository);
          if (id === null)
            return {
              name: check.name,
              rerun: false,
              detail: "This check has no GitVerse Actions job to retry.",
            };
          yield* write(input, "rerunChecks", `${repoPath(input)}/actions/jobs/${id}/rerun`, "POST");
          return { name: check.name, rerun: true, detail: null };
        }),
        { concurrency: 3 },
      );
    }),
  };
  return provider;
});
