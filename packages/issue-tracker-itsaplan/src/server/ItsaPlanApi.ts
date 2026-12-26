import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { IsoDateTime, NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { ITSAPLAN_KIND, isItsaPlanUrl } from "../shared/issueUrl.ts";

const workItemPermissions = Schema.Record(Schema.String, Schema.Boolean);
const Permissions = Schema.Struct({ work_items: Schema.optional(workItemPermissions) });

const User = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  username: Schema.NullOr(Schema.String),
});

export const Me = Schema.Union([
  Schema.Struct({ authenticated: Schema.Literal(false) }),
  Schema.Struct({ authenticated: Schema.Literal(true), user: User }),
]);

const Project = Schema.Struct({
  id: Schema.Number,
  ref: Schema.String,
  key: Schema.String,
  teamRef: Schema.String,
  teamName: Schema.String,
  name: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
});

export const Projects = Schema.Array(
  Schema.Struct({ ...Project.fields, permissions: Schema.optional(Permissions) }),
);

const ColumnState = Schema.Struct({ name: Schema.String, stateType: Schema.String });
export type ColumnState = typeof ColumnState.Type;

export const Board = Schema.Struct({
  project: Project,
  columns: Schema.Array(
    Schema.Struct({ ...ColumnState.fields, id: Schema.Number, position: Schema.Number }),
  ),
  labels: Schema.Array(
    Schema.Struct({ id: Schema.Number, name: Schema.String, color: Schema.String }),
  ),
  assignees: Schema.Array(
    Schema.Struct({
      userId: Schema.String,
      name: Schema.String,
      username: Schema.NullOr(Schema.String),
      image: Schema.NullOr(Schema.String),
      kind: Schema.String,
      canAssign: Schema.Boolean,
    }),
  ),
  permissions: Permissions,
});
export type Board = typeof Board.Type;

const Summary = Schema.Struct({
  id: Schema.Number,
  identifier: Schema.String,
  title: Schema.String,
  columnId: Schema.Number,
  assigneeUserId: Schema.NullOr(Schema.String),
  labelIds: Schema.Array(Schema.Number),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  statusSince: IsoDateTime,
});

export const Detail = Schema.Struct({
  ...Summary.fields,
  projectId: Schema.Number,
  description: Schema.String,
  createdByUserId: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.String),
});
export type Detail = typeof Detail.Type;
export const BoardIssues = Schema.Struct({ issues: Schema.Array(Detail) });
export const Search = Schema.Array(Schema.Struct({ ...Summary.fields, archived: Schema.Boolean }));
export type IssueSummary = typeof Summary.Type;

export const FeedPage = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      kind: Schema.String,
      actorUserId: Schema.NullOr(Schema.String),
      actorName: Schema.NullOr(Schema.String),
      body: Schema.NullOr(Schema.String),
      createdAt: IsoDateTime,
    }),
  ),
  nextCursor: Schema.NullOr(Schema.Struct({ ts: Schema.String, id: Schema.Number })),
});
export type FeedPage = typeof FeedPage.Type;

export const FeedCounts = Schema.Struct({ comments: NonNegativeInt });
export const CommentIdentity = Schema.Struct({ id: Schema.Number });
export const IssueIdentity = Schema.Struct({ identifier: Schema.String });

export const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  retryAt?: number,
) =>
  new IssueTrackerError({
    tracker: ITSAPLAN_KIND,
    operation,
    reason,
    detail,
    ...(retryAt === undefined ? {} : { retryAt }),
  });

const decodeErrorBody = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ message: Schema.String })),
);

function baseUrl(input: string | undefined): string | null {
  const url = URL.parse(input?.trim() ?? "");
  if (!url || !isItsaPlanUrl(url) || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

function readConnection(operation: string, credential: IssueTrackerCredential) {
  const webUrl = baseUrl(credential.fields["webUrl"]);
  const apiUrl = baseUrl(credential.fields["apiUrl"]);
  if (webUrl === null || apiUrl === null) {
    return Effect.fail(
      fail(operation, "unauthenticated", "Enter the web URL and the API base URL as HTTPS URLs."),
    );
  }
  return Effect.succeed({ webUrl, apiUrl, token: credential.token });
}

export type Connection = Effect.Success<ReturnType<typeof readConnection>>;

type Request = {
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
} & ({ readonly method?: "GET" } | { readonly method: "POST" | "PATCH"; readonly body: unknown });

export const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;

  const connection = Effect.fn("ItsaPlanApi.connection")(function* (
    operation: string,
    credential?: IssueTrackerCredential,
  ) {
    const saved =
      credential ??
      (yield* host.credentials
        .get(ITSAPLAN_KIND)
        .pipe(
          Effect.flatMap(
            Effect.fromOption(() =>
              fail(operation, "unauthenticated", "It's a Plan is not connected on this server."),
            ),
          ),
        ));
    return yield* readConnection(operation, saved);
  });

  const send = Effect.fn("ItsaPlanApi.send")(function* <S extends Schema.Top>(
    connection: Connection,
    operation: string,
    request: Request,
    schema: S,
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    const base = HttpClientRequest.make(request.method ?? "GET")(
      `${connection.apiUrl}${request.path}`,
      {
        urlParams: Object.entries(request.query ?? {}).flatMap(([key, value]) =>
          value === undefined ? [] : [[key, String(value)] as const],
        ),
      },
    ).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.setHeader("x-api-key", connection.token),
    );
    const unreachable = () =>
      fail(operation, "failed", "The It's a Plan API could not be reached.");
    return yield* Effect.gen(function* () {
      const response = yield* http
        .execute(
          "body" in request ? base.pipe(HttpClientRequest.bodyJsonUnsafe(request.body)) : base,
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.mapError(unreachable),
        );
      if (response.status === 401) {
        return yield* fail(operation, "unauthenticated", "It's a Plan rejected the API key.");
      }
      if (response.status === 429) {
        const now = yield* Clock.currentTimeMillis;
        const retryAfter = response.headers["retry-after"]?.trim() ?? "";
        const retryAt = /^\d+$/u.test(retryAfter)
          ? now + Number(retryAfter) * 1_000
          : Date.parse(retryAfter);
        return yield* fail(
          operation,
          "rate-limited",
          "The It's a Plan API rate limit was reached.",
          Number.isFinite(retryAt) ? retryAt : undefined,
        );
      }
      if (response.status < 200 || response.status >= 300) {
        const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        const detail = Option.getOrUndefined(decodeErrorBody(body))?.message;
        return yield* fail(
          operation,
          response.status === 404 ? "not-found" : "failed",
          detail?.trim() || `It's a Plan returned HTTP ${response.status}.`,
        );
      }
      return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError(() =>
          fail(operation, "failed", "It's a Plan returned an unexpected response."),
        ),
      );
    }).pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError((error) => (Cause.isTimeoutError(error) ? unreachable() : error)),
    );
  });

  return { connection, send };
});
