import * as Effect from "effect/Effect";
import type {
  IssueActor,
  IssueState,
  StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts/issue";
import type {
  IssueScopeTarget,
  IssueTarget,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import {
  ITSAPLAN_HOST,
  ITSAPLAN_KIND,
  ITSAPLAN_NAME,
  parseItsaPlanIssueUrl,
} from "../shared/issueUrl.ts";
import * as Api from "./ItsaPlanApi.ts";

const descriptor: StandaloneIssueTrackerDescriptor = {
  tracker: ITSAPLAN_KIND,
  displayName: ITSAPLAN_NAME,
  host: ITSAPLAN_HOST,
  scopeNoun: "project",
  credential: {
    label: "Personal API key",
    helpUrl: null,
    fields: [
      { key: "webUrl", label: "Web URL", placeholder: "https://plan.example.com" },
      { key: "apiUrl", label: "API base URL", placeholder: "https://plan.example.com/api" },
    ],
  },
};

const projectPath = (scope: string) => `/projects/${encodeURIComponent(scope)}`;
const issuePath = (id: number) => `/issues/${id}`;
const issueUrl = (connection: Api.Connection, board: Api.Board, identifier: string) =>
  `${connection.webUrl}/${encodeURIComponent(board.project.teamRef)}/issue/${encodeURIComponent(identifier)}`;

function toState(column: Api.ColumnState): IssueState {
  return column.stateType === "completed" || column.stateType === "canceled"
    ? { name: column.name, category: "closed", closeReason: column.stateType }
    : { name: column.name, category: "open" };
}

function actor(
  board: Api.Board,
  id: string | null,
  fallbackName: string | null = null,
): IssueActor | null {
  const login = id ?? fallbackName;
  if (!login) return null;
  const person = board.assignees.find((person) => person.userId === id);
  return {
    login,
    name: person?.name ?? fallbackName,
    avatarUrl: person?.image ?? null,
    ...(person?.kind === "agent" ? { isBot: true } : {}),
  };
}

function summary(
  connection: Api.Connection,
  board: Api.Board,
  row: Api.IssueSummary & { readonly createdByUserId?: string | null },
  commentCount = 0,
): TrackerIssueSummary {
  const column = board.columns.find(({ id }) => id === row.columnId);
  const state = column ? toState(column) : { name: "Unknown", category: "open" as const };
  const assignee = actor(board, row.assigneeUserId);
  return {
    key: `${board.project.teamRef}.${row.identifier}`,
    displayKey: row.identifier,
    title: row.title,
    url: issueUrl(connection, board, row.identifier),
    author: actor(board, row.createdByUserId ?? null),
    state,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    closedAt: state.category === "closed" ? row.statusSince : null,
    assignees: assignee === null ? [] : [assignee],
    labels: board.labels
      .filter(({ id }) => row.labelIds.includes(id))
      .map(({ name, color }) => ({ name, color })),
    commentCount,
  };
}

function sequenceNumber(target: Pick<IssueTarget, "scope" | "key">): string | undefined {
  const match = /^(?:([a-z0-9][a-z0-9-]*)\.)?([a-z][a-z0-9_]*)-([1-9]\d*)$/iu.exec(
    target.key.trim(),
  );
  if (!match) return undefined;
  const [, team, projectKey, sequence] = match;
  const scope = target.scope.toLowerCase();
  return projectKey?.toLowerCase() === scope.split(".").at(-1) &&
    (team === undefined || scope === `${team}.${projectKey}`.toLowerCase())
    ? sequence
    : undefined;
}

function commentsPage(board: Api.Board, url: string, page: Api.FeedPage) {
  return {
    comments: page.items
      .filter((item) => item.kind === "comment")
      .map((item) => ({
        id: String(item.id),
        author: actor(board, item.actorUserId, item.actorName),
        body: item.body ?? "",
        createdAt: item.createdAt,
        url: `${url}#comment-${item.id}`,
      })),
    nextCursor: page.nextCursor === null ? null : JSON.stringify(page.nextCursor),
  };
}

const matchingPerson = (board: Api.Board, value: string) => {
  const id = board.assignees.find((person) => person.userId === value);
  if (id !== undefined) return id;
  const named = value.trim().replace(/^@/u, "").toLowerCase();
  return board.assignees.find((person) => person.username?.toLowerCase() === named);
};

const assignable = (person: Api.Board["assignees"][number]) =>
  person.kind === "member" && person.canAssign;

const writeFields = Effect.fn("ItsaPlan.writeFields")(function* (
  board: Api.Board,
  operation: string,
  input: {
    readonly title?: string | undefined;
    readonly body?: string | undefined;
    readonly labels?: ReadonlyArray<string> | undefined;
    readonly assignees?: ReadonlyArray<string> | undefined;
  },
) {
  const labelIds = yield* Effect.forEach(input.labels ?? [], (label) => {
    const found = board.labels.find(
      ({ name }) => name.toLowerCase() === label.trim().toLowerCase(),
    );
    return found
      ? Effect.succeed(found.id)
      : Effect.fail(Api.fail(operation, "failed", `No label named “${label}” in this project.`));
  });
  const [name, ...extra] = input.assignees ?? [];
  if (extra.length > 0) {
    return yield* Api.fail(operation, "failed", "An It's a Plan issue can have one assignee.");
  }
  let assigneeUserId: string | null = null;
  if (name !== undefined) {
    const eligible = board.assignees.filter(assignable);
    const byName = eligible.filter(
      (person) => person.name.toLowerCase() === name.trim().toLowerCase(),
    );
    const exact = matchingPerson(board, name);
    const person = exact ?? (byName.length === 1 ? byName[0] : undefined);
    if (!person || !assignable(person)) {
      return yield* Api.fail(
        operation,
        "failed",
        `“${name}” does not identify an assignable project member.`,
      );
    }
    assigneeUserId = person.userId;
  }
  return {
    title: input.title,
    description: input.body,
    labelIds: input.labels === undefined ? undefined : [...new Set(labelIds)],
    assigneeUserId: input.assignees === undefined ? undefined : assigneeUserId,
  };
});

export const make: Effect.Effect<
  StandaloneIssueTrackerApi,
  never,
  Effect.Services<typeof Api.make>
> = Effect.gen(function* () {
  const api = yield* Api.make;

  const requireUser = Effect.fn("ItsaPlan.requireUser")(function* (
    connection: Api.Connection,
    operation: string,
  ) {
    const me = yield* api.send(connection, operation, { path: "/me" }, Api.Me);
    if (!me.authenticated) {
      return yield* Api.fail(operation, "unauthenticated", "It's a Plan rejected the API key.");
    }
    return me.user;
  });

  const requireProject = Effect.fn("ItsaPlan.requireProject")(function* (
    operation: string,
    target: IssueScopeTarget,
  ) {
    const connection = yield* api.connection(operation);
    // Project refs are service identifiers, not paths supplied to the API.
    if (!/^[a-z0-9][a-z0-9-]*\.[a-z][a-z0-9_]*$/iu.test(target.scope)) {
      return yield* Api.fail(operation, "not-found", "Pick an It's a Plan project in Settings.");
    }
    const board = yield* api.send(
      connection,
      operation,
      { path: projectPath(target.scope) },
      Api.Board,
    );
    return { connection, board };
  });

  const requireIssue = Effect.fn("ItsaPlan.requireIssue")(function* (
    operation: string,
    target: IssueTarget,
  ) {
    const sequence = sequenceNumber(target);
    if (sequence === undefined) {
      return yield* Api.fail(
        operation,
        "not-found",
        "This issue key does not belong to the project.",
      );
    }
    const project = yield* requireProject(operation, target);
    const row = yield* api.send(
      project.connection,
      operation,
      {
        path: `${projectPath(project.board.project.ref)}/issues/${sequence}`,
      },
      Api.Detail,
    );
    // It's a Plan resolves old issue numbers after moves, even across project boundaries.
    if (row.projectId !== project.board.project.id) {
      return yield* Api.fail(operation, "not-found", "This issue moved to another project.");
    }
    return { ...project, row };
  });

  const feed = (connection: Api.Connection, board: Api.Board, row: Api.Detail, cursor?: string) =>
    api
      .send(
        connection,
        "comments",
        {
          path: `${issuePath(row.id)}/feed`,
          query: { filter: "comments", order: "desc", limit: 50, cursor },
        },
        Api.FeedPage,
      )
      .pipe(
        Effect.map((page) =>
          commentsPage(board, issueUrl(connection, board, row.identifier), page),
        ),
      );

  const tracker: StandaloneIssueTrackerApi = {
    kind: ITSAPLAN_KIND,
    standalone: descriptor,
    parseIssueUrl: parseItsaPlanIssueUrl,
    canonicalIssueKey: (scope, key) => {
      const sequence = sequenceNumber({ scope, key });
      return sequence === undefined ? undefined : `${scope}-${sequence}`;
    },
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      reactions: false,
      templates: false,
      linkedPullRequests: false,
      events: false,
      search: true,
    },

    probeCredential: Effect.fn("ItsaPlan.probeCredential")(function* (credential) {
      const connection = yield* api.connection("connect", credential);
      const [me, projects] = yield* Effect.all(
        [
          requireUser(connection, "connect"),
          api.send(
            connection,
            "connect",
            { path: "/projects", query: { permissions: "true" } },
            Api.Projects,
          ),
        ],
        { concurrency: 2 },
      );
      return {
        account: me.name.trim() || me.username || me.id,
        workspace: connection.webUrl,
        scopes: projects
          .filter(
            (project) =>
              project.archivedAt === null && project.permissions?.work_items?.["read"] !== false,
          )
          .map((project) => ({ key: project.ref, name: `${project.teamName} / ${project.name}` })),
      };
    }),

    getViewer: () =>
      api.connection("viewer").pipe(
        Effect.flatMap((connection) => requireUser(connection, "viewer")),
        Effect.map((user) => user.id),
      ),

    listIssues: Effect.fn("ItsaPlan.listIssues")(function* (input) {
      const { connection, board } = yield* requireProject("list", input);
      const path = `${projectPath(board.project.ref)}/issues`;
      const mentioned =
        input.involvement === "mentioned" ? matchingPerson(board, input.viewer)?.username : null;
      if (input.involvement === "mentioned" && !mentioned) return { items: [], nextCursor: null };
      const q = [input.query?.trim(), mentioned ? `@${mentioned}` : undefined]
        .filter(Boolean)
        .join(" ");
      // The board route supplies authors and has no hard result limit. Text search is a
      // separate endpoint and also searches comments and fields that the board does not expose.
      if (q.length > 200) {
        return yield* Api.fail("search", "failed", "Shorten the query to fit the mention filter.");
      }
      const searchLimit = 500;
      const readBoard = api
        .send(connection, "list", { path: `${path}/board` }, Api.BoardIssues)
        .pipe(Effect.map((batch) => batch.issues));
      const needBoard = !q || input.involvement === "authored";
      const [rows, matches] = yield* Effect.all(
        [
          needBoard ? readBoard : Effect.succeed([]),
          q
            ? api.send(
                connection,
                "search",
                { path: `${path}/search`, query: { q, limit: searchLimit } },
                Api.Search,
              )
            : Effect.succeed([]),
        ],
        { concurrency: 2 },
      );
      const matchingIds = new Set(matches.filter((row) => !row.archived).map((row) => row.id));
      // Search has no continuation token. Retain remote hits and recover additional
      // literal matches from every active card, before applying filters and paging.
      const capped = matches.length >= searchLimit;
      const cards = capped && !needBoard ? yield* readBoard : rows;
      if (capped) {
        const words = q.toLowerCase().split(/\s+/u);
        for (const card of cards) {
          if (card.archivedAt !== null) continue;
          const text = [card.identifier, card.title, card.description].join(" ").toLowerCase();
          if (words.every((word) => text.includes(word))) matchingIds.add(card.id);
        }
      }
      const source = needBoard
        ? rows
        : capped
          ? [...new Map([...matches, ...cards].map((row) => [row.id, row] as const)).values()]
          : matches;
      const labelIds = (input.labels ?? []).map(
        (name) => board.labels.find((label) => label.name.toLowerCase() === name.toLowerCase())?.id,
      );
      const assignee =
        input.assignee === undefined
          ? undefined
          : (matchingPerson(board, input.assignee)?.userId ?? input.assignee);
      const date = input.sort === "created" ? "createdAt" : "updatedAt";
      const cursor = input.cursor?.split("/");
      const after = cursor?.[0];
      const lastId = Number(cursor?.[1]);
      const page = source
        .filter((row) => !q || matchingIds.has(row.id))
        .filter(
          (row) =>
            input.involvement !== "authored" ||
            ("createdByUserId" in row && row.createdByUserId === input.viewer),
        )
        .filter((row) => input.involvement !== "assigned" || row.assigneeUserId === input.viewer)
        .filter((row) => assignee === undefined || row.assigneeUserId === assignee)
        .filter((row) => labelIds.every((id) => id !== undefined && row.labelIds.includes(id)))
        .filter(
          (row) =>
            after === undefined || row[date] < after || (row[date] === after && row.id < lastId),
        )
        .map((row) => ({ row, item: summary(connection, board, row) }))
        .filter(({ item }) => input.state === "all" || item.state.category === input.state)
        .sort((a, b) => b.row[date].localeCompare(a.row[date]) || b.row.id - a.row.id);
      const items = page.slice(0, input.limit);
      const last = items.at(-1)?.row;
      return {
        ...(capped
          ? {
              warning:
                "It's a Plan returned 500 hits. Board text was also searched. Narrow the query for complete comment, custom field and fuzzy matches.",
            }
          : {}),
        items: items.map(({ item }) => item),
        nextCursor: last && page.length > items.length ? `${last[date]}/${last.id}` : null,
      };
    }),

    getIssue: Effect.fn("ItsaPlan.getIssue")(function* (target) {
      const { connection, board, row } = yield* requireIssue("read", target);
      const [viewer, comments, counts] = yield* Effect.all(
        [
          requireUser(connection, "viewer"),
          feed(connection, board, row).pipe(Effect.result),
          api
            .send(
              connection,
              "comments",
              { path: `${issuePath(row.id)}/feed/counts` },
              Api.FeedCounts,
            )
            .pipe(Effect.orElseSucceed(() => null)),
        ],
        { concurrency: 3 },
      );
      const editable = row.archivedAt === null && board.permissions.work_items?.["edit"] !== false;
      return {
        ...summary(
          connection,
          board,
          row,
          counts?.comments ?? (comments._tag === "Success" ? comments.success.comments.length : 0),
        ),
        body: row.description,
        viewer: viewer.id,
        viewerPermissions: {
          setState: editable,
          comment: editable,
          edit: editable,
          labels: editable,
          assignees: editable,
        },
        states: board.columns.toSorted((a, b) => a.position - b.position).map(toState),
        comments: comments._tag === "Success" ? comments.success.comments : [],
        commentsCursor: comments._tag === "Success" ? comments.success.nextCursor : null,
        ...(comments._tag === "Failure" ? { commentsUnavailable: true } : {}),
        events: [],
        linkedPullRequests: [],
      };
    }),

    getIssueLink: (target) =>
      requireIssue("read", target).pipe(
        Effect.map(({ connection, board, row }) => ({
          title: row.title,
          url: issueUrl(connection, board, row.identifier),
          displayKey: row.identifier,
        })),
      ),

    getComments: (target) =>
      requireIssue("comments", target).pipe(
        Effect.flatMap(({ connection, board, row }) => feed(connection, board, row, target.cursor)),
      ),

    create: Effect.fn("ItsaPlan.create")(function* (input) {
      const { connection, board } = yield* requireProject("create", input);
      const columns = board.columns.toSorted((a, b) => a.position - b.position);
      const column = columns.find((column) => toState(column).category === "open");
      if (column === undefined) {
        return yield* Api.fail(
          "create",
          "failed",
          "This project has no open column for new issues.",
        );
      }
      const fields = yield* writeFields(board, "create", input);
      const created = yield* api.send(
        connection,
        "create",
        {
          method: "POST",
          path: `${projectPath(board.project.ref)}/issues`,
          body: { ...fields, columnId: column.id },
        },
        Api.IssueIdentity,
      );
      return {
        url: issueUrl(connection, board, created.identifier),
        key: `${board.project.teamRef}.${created.identifier}`,
        displayKey: created.identifier,
      };
    }),

    update: Effect.fn("ItsaPlan.update")(function* (input) {
      const { connection, board, row } = yield* requireIssue("update", input);
      const fields = yield* writeFields(board, "update", input);
      yield* api.send(
        connection,
        "update",
        {
          method: "PATCH",
          path: issuePath(row.id),
          body: fields,
        },
        Api.IssueIdentity,
      );
    }),

    setState: Effect.fn("ItsaPlan.setState")(function* (input) {
      const { connection, board, row } = yield* requireIssue("setState", input);
      const states = board.columns.filter(
        (column) => column.name.toLowerCase() === input.state.trim().toLowerCase(),
      );
      if (states.some((column) => column.id === row.columnId)) return;
      const [column] = states;
      if (column === undefined || states.length !== 1) {
        return yield* Api.fail(
          "setState",
          "failed",
          `“${input.state}” does not identify one state in this project.`,
        );
      }
      yield* api.send(
        connection,
        "setState",
        {
          method: "PATCH",
          path: issuePath(row.id),
          body: { columnId: column.id },
        },
        Api.IssueIdentity,
      );
    }),

    comment: Effect.fn("ItsaPlan.comment")(function* (input) {
      const { connection, row } = yield* requireIssue("comment", input);
      yield* api.send(
        connection,
        "comment",
        {
          method: "POST",
          path: `${issuePath(row.id)}/comments`,
          body: { body: input.body },
        },
        Api.CommentIdentity,
      );
    }),

    listCandidates: (input) =>
      requireProject("candidates", input).pipe(
        Effect.map(({ board }) => {
          const query = input.query?.trim().toLowerCase() ?? "";
          return {
            labels: board.labels.map(({ name, color }) => ({ name, color, description: null })),
            assignees: board.assignees
              .filter(assignable)
              .filter(
                (person) =>
                  !query ||
                  [person.name, person.username, person.userId].some((value) =>
                    value?.toLowerCase().includes(query),
                  ),
              )
              .map((person) => ({
                id: person.userId,
                login: person.userId,
                name: person.name,
                avatarUrl: person.image,
              })),
            truncated: false,
          };
        }),
      ),
  };
  return tracker;
});
