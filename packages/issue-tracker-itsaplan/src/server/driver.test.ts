import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { ITSAPLAN_HOST } from "../shared/issueUrl.ts";
import { make } from "./driver.ts";

const user = { id: "alice-id", name: "Alice", username: "alice" };
const project = {
  id: 8,
  ref: "acme.PLAN",
  key: "PLAN",
  teamRef: "acme",
  teamName: "Acme",
  name: "Roadmap",
  archivedAt: null,
};
const board = {
  project,
  columns: [
    { id: 1, name: "Inbox", stateType: "backlog", position: 0 },
    { id: 2, name: "Done", stateType: "completed", position: 1 },
  ],
  labels: [{ id: 42, name: "Bug", color: "#b84462" }],
  assignees: [
    {
      userId: user.id,
      name: user.name,
      username: user.username,
      image: null,
      kind: "member",
      canAssign: true,
    },
  ],
  permissions: { work_items: { read: true, edit: true } },
};
const timestamp = "2026-12-01T10:00:00.000Z";
const issue = {
  id: 819,
  identifier: "PLAN-19",
  title: "Handle imports",
  description: "Handle **Markdown** imports",
  projectId: project.id,
  assigneeUserId: user.id,
  createdByUserId: user.id,
  columnId: 1,
  labelIds: [42],
  createdAt: timestamp,
  updatedAt: timestamp,
  statusSince: timestamp,
  archivedAt: null,
};
const comment = {
  id: 803,
  kind: "comment",
  actorUserId: user.id,
  actorName: user.name,
  body: "Looks good",
  createdAt: timestamp,
};
const target = { scope: project.ref, host: ITSAPLAN_HOST, cwd: "/tmp/example", key: "PLAN-19" };
const firstPage = {
  ...target,
  limit: 1,
  state: "all",
  involvement: "all",
  sort: "updated",
} as const;

interface SeenRequest {
  readonly method: string;
  readonly url: URL;
  readonly key: string | undefined;
  readonly body: unknown;
}

function fakeTracker(overrides: Readonly<Record<string, unknown>> = {}) {
  const credential = {
    token: "fake-api-key",
    fields: {
      webUrl: "https://plan.example.test/work",
      apiUrl: "https://api.example.test/backend/",
    },
  };
  const seen: SeenRequest[] = [];
  const responses: Record<string, unknown> = {
    "GET /backend/me": { authenticated: true, user },
    "GET /backend/projects": [
      { ...project, permissions: board.permissions },
      {
        ...project,
        id: 9,
        ref: "other.PLAN",
        teamRef: "other",
        permissions: { work_items: { read: false } },
      },
    ],
    "GET /backend/projects/acme.PLAN": board,
    "GET /backend/projects/acme.PLAN/issues/board": {
      issues: [{ ...issue, id: 818, identifier: "PLAN-18", columnId: 2 }, issue],
    },
    "GET /backend/projects/acme.PLAN/issues/search": [{ ...issue, archived: false }],
    "GET /backend/projects/acme.PLAN/issues/19": issue,
    "GET /backend/issues/819/feed": { items: [comment], nextCursor: null },
    "GET /backend/issues/819/feed/counts": { comments: 1 },
    "POST /backend/projects/acme.PLAN/issues": { identifier: "PLAN-20" },
    "PATCH /backend/issues/819": { identifier: "PLAN-19" },
    "POST /backend/issues/819/comments": { id: 804 },
    ...overrides,
  };
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        for (const [key, value] of request.urlParams.params) {
          if (typeof value === "string") url.searchParams.append(key, value);
        }
        seen.push({
          method: request.method,
          url,
          key: request.headers["x-api-key"],
          body:
            request.body._tag === "Uint8Array"
              ? JSON.parse(new TextDecoder().decode(request.body.body))
              : undefined,
        });
        const response = responses[`${request.method} ${url.pathname}`];
        return HttpClientResponse.fromWeb(
          request,
          response instanceof Response
            ? response
            : response === undefined
              ? new Response(null, { status: 404 })
              : Response.json(response),
        );
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: { get: () => Effect.succeedSome(credential) },
    }),
  );
  const tracker = make.pipe(
    Effect.provide(Layer.merge(http, host)),
    Effect.map(
      (api) =>
        api as StandaloneIssueTrackerApi &
          Required<Pick<StandaloneIssueTrackerApi, "create" | "update" | "comment" | "setState">>,
    ),
  );
  return { tracker, credential, seen };
}

describe("It's a Plan issue tracker", () => {
  it.effect(
    "connects a configured API prefix and pages issues without losing equal timestamps",
    () =>
      Effect.gen(function* () {
        const fake = fakeTracker();
        const tracker = yield* fake.tracker;
        expect(yield* tracker.probeCredential(fake.credential)).toEqual({
          account: "Alice",
          workspace: "https://plan.example.test/work",
          scopes: [{ key: "acme.PLAN", name: "Acme / Roadmap" }],
        });
        const first = yield* tracker.listIssues(firstPage);
        expect(first.items.map((row) => row.displayKey)).toEqual(["PLAN-19"]);
        expect(first.nextCursor).not.toBeNull();
        const second = yield* tracker.listIssues({ ...firstPage, cursor: first.nextCursor ?? "" });
        expect(second.items.map((row) => row.state.category)).toEqual(["closed"]);
        expect(second.nextCursor).toBeNull();
        const search = yield* tracker.listIssues({ ...firstPage, query: "imports", state: "open" });
        expect(search.items.map((row) => row.displayKey)).toEqual(["PLAN-19"]);
        expect(
          fake.seen.find(({ url }) => url.pathname.endsWith("/search"))?.url.searchParams.get("q"),
        ).toBe("imports");
        expect(
          fake.seen.every(
            ({ url, key }) => url.host === "api.example.test" && key === "fake-api-key",
          ),
        ).toBe(true);
      }),
  );

  it.effect(
    "round-trips the web link and writes only the resolved issue and requested fields",
    () =>
      Effect.gen(function* () {
        const fake = fakeTracker();
        const tracker = yield* fake.tracker;
        const detail = yield* tracker.getIssue(target);
        expect(detail.body).toBe(issue.description);
        expect(detail.comments[0]?.url).toBe(
          "https://plan.example.test/work/acme/issue/PLAN-19#comment-803",
        );
        expect(tracker.parseIssueUrl(new URL(detail.url))).toEqual({
          host: "itsaplan",
          workspace: "https://plan.example.test/work",
          scope: "acme.PLAN",
          key: "acme.PLAN-19",
        });
        expect(tracker.canonicalIssueKey?.("other.PLAN", detail.key)).toBeUndefined();
        expect(tracker.canonicalIssueKey?.("acme.PLAN", "PLAN-19")).toBe(detail.key);
        const created = yield* tracker.create({
          ...target,
          title: "New",
          body: "Details",
          labels: ["Bug"],
          assignees: ["alice"],
        });
        expect(created).toEqual({
          key: "acme.PLAN-20",
          displayKey: "PLAN-20",
          url: "https://plan.example.test/work/acme/issue/PLAN-20",
        });
        yield* tracker.update({ ...target, labels: [], assignees: [] });
        yield* tracker.setState({ ...target, state: "Done" });
        yield* tracker.comment({ ...target, body: "Verified" });
        expect(
          fake.seen
            .filter(({ method }) => method !== "GET")
            .map(({ method, url, body }) => [method, url.pathname, body]),
        ).toEqual([
          [
            "POST",
            "/backend/projects/acme.PLAN/issues",
            {
              title: "New",
              description: "Details",
              labelIds: [42],
              assigneeUserId: user.id,
              columnId: 1,
            },
          ],
          ["PATCH", "/backend/issues/819", { labelIds: [], assigneeUserId: null }],
          ["PATCH", "/backend/issues/819", { columnId: 2 }],
          ["POST", "/backend/issues/819/comments", { body: "Verified" }],
        ]);
      }),
  );

  it.effect("recovers board hits past the search cap and flags partial results", () =>
    Effect.gen(function* () {
      const fake = fakeTracker({
        "GET /backend/projects/acme.PLAN/issues/search": Array.from({ length: 500 }, (_, i) => ({
          ...issue,
          id: i + 1,
          identifier: `PLAN-${i + 1000}`,
          archived: false,
        })),
      });
      const tracker = yield* fake.tracker;
      const page = yield* tracker.listIssues({ ...firstPage, query: "imports" });
      expect(page.items[0]?.key).toBe("acme.PLAN-19");
      expect(page.warning).toContain("500");
      expect(page.nextCursor).not.toBeNull();
    }),
  );

  it.effect("refuses a moved issue and an insecure API URL before any write", () =>
    Effect.gen(function* () {
      const fake = fakeTracker({
        "GET /backend/projects/acme.PLAN/issues/19": { ...issue, projectId: 9 },
      });
      const tracker = yield* fake.tracker;
      const moved = yield* tracker.update({ ...target, title: "Wrong project" }).pipe(Effect.flip);
      expect(moved.reason).toBe("not-found");
      const requests = fake.seen.length;
      const unsafe = yield* tracker
        .probeCredential({
          ...fake.credential,
          fields: { ...fake.credential.fields, apiUrl: "http://api.example.test/backend" },
        })
        .pipe(Effect.flip);
      expect(unsafe.reason).toBe("unauthenticated");
      expect(fake.seen).toHaveLength(requests);
      expect(fake.seen.every(({ method }) => method === "GET")).toBe(true);
    }),
  );
});
