import * as Schema from "effect/Schema";
import type {
  IssueComment,
  IssueEvent,
  IssueLinkedPullRequest,
  IssueState,
} from "@t3tools/contracts/issue";
import { toIsoUtc } from "@t3tools/source-control-core/server/pullRequestUtils";
import type { TrackerIssueSummary } from "@t3tools/source-control-core/server/IssueTracker";

export const GitVerseIssueUser = Schema.Struct({
  login: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
});
export const GitVerseIssueLabel = Schema.Struct({
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});
export const GitVerseIssue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.String,
  user: Schema.NullOr(GitVerseIssueUser),
  state: Schema.Literals(["open", "closed"]),
  created_at: Schema.String,
  updated_at: Schema.String,
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
  assignees: Schema.optional(Schema.NullOr(Schema.Array(GitVerseIssueUser))),
  labels: Schema.optional(Schema.NullOr(Schema.Array(GitVerseIssueLabel))),
  comments: Schema.optional(Schema.Int),
  locked: Schema.optional(Schema.Boolean),
  pull_request: Schema.optional(Schema.NullOr(Schema.Struct({}))),
});
export const GitVerseIssueRepository = Schema.Struct({
  archived: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
  permissions: Schema.optional(
    Schema.Struct({
      push: Schema.Boolean,
      admin: Schema.Boolean,
    }),
  ),
});
export const GitVerseIssueComment = Schema.Struct({
  id: Schema.Int,
  body: Schema.String,
  user: Schema.NullOr(GitVerseIssueUser),
  created_at: Schema.String,
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
});
export const GitVerseIssueEvent = Schema.Struct({
  id: Schema.Int,
  type: Schema.String,
  user: Schema.optional(Schema.NullOr(GitVerseIssueUser)),
  created_at: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  new_title: Schema.optional(Schema.NullOr(Schema.String)),
  assignee: Schema.optional(Schema.NullOr(GitVerseIssueUser)),
  removed_assignee: Schema.optional(Schema.Boolean),
  label: Schema.optional(Schema.NullOr(GitVerseIssueLabel)),
  ref_issue: Schema.optional(Schema.NullOr(Schema.Struct({ number: Schema.Int }))),
});
export const GitVerseIssueDevelopment = Schema.Struct({
  pulls: Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      title: Schema.String,
      html_url: Schema.String,
      state: Schema.Literals(["open", "closed"]),
      merged: Schema.Boolean,
      draft: Schema.optional(Schema.Boolean),
      base: Schema.Struct({ repo: Schema.Struct({ full_name: Schema.String }) }),
    }),
  ),
});

export const ISSUE_STATES: ReadonlyArray<IssueState> = [
  { category: "open", name: "Open" },
  { category: "closed", name: "Closed" },
];

export function gitVerseIssueActor(user: typeof GitVerseIssueUser.Type | null | undefined) {
  return user?.login
    ? { login: user.login, name: user.name || null, avatarUrl: user.avatar_url || null }
    : null;
}

export function gitVerseIssue(issue: typeof GitVerseIssue.Type): TrackerIssueSummary {
  return {
    key: String(issue.number),
    displayKey: `#${issue.number}`,
    title: issue.title,
    url: issue.html_url,
    author: gitVerseIssueActor(issue.user),
    state: { category: issue.state, name: issue.state === "closed" ? "Closed" : "Open" },
    createdAt: toIsoUtc(issue.created_at),
    updatedAt: toIsoUtc(issue.updated_at),
    closedAt: issue.closed_at ? toIsoUtc(issue.closed_at) : null,
    assignees: (issue.assignees ?? []).flatMap((user) => gitVerseIssueActor(user) ?? []),
    labels: (issue.labels ?? []).map((label) => ({ name: label.name, color: label.color ?? null })),
    commentCount: Math.max(0, issue.comments ?? 0),
  };
}

export function gitVerseIssueComment(comment: typeof GitVerseIssueComment.Type): IssueComment {
  return {
    id: String(comment.id),
    author: gitVerseIssueActor(comment.user),
    body: comment.body,
    createdAt: toIsoUtc(comment.created_at),
    url: comment.html_url || null,
  };
}

export function gitVerseIssueEvent(entry: typeof GitVerseIssueEvent.Type): IssueEvent | null {
  const event = (kind: IssueEvent["kind"], detail: string | null = null): IssueEvent => ({
    id: String(entry.id),
    kind,
    detail,
    actor: gitVerseIssueActor(entry.user),
    createdAt: toIsoUtc(entry.created_at),
  });
  switch (entry.type) {
    case "close":
      return event("closed");
    case "reopen":
      return event("reopened");
    case "assignees":
      return event(
        entry.removed_assignee ? "unassigned" : "assigned",
        entry.assignee?.login ?? null,
      );
    case "assigned":
      return event("assigned", entry.assignee?.login ?? null);
    case "unassigned":
      return event("unassigned", entry.assignee?.login ?? null);
    case "change_title":
      return event("renamed", entry.new_title ?? null);
    case "label":
      return event(entry.body === "1" ? "labeled" : "unlabeled", entry.label?.name ?? null);
    case "referenced":
    case "issue_ref":
    case "commit_ref":
    case "comment_ref":
    case "pull_ref":
      return event("referenced", entry.ref_issue ? `#${entry.ref_issue.number}` : null);
    default:
      return null;
  }
}

export function gitVerseIssuePullRequests(
  development: typeof GitVerseIssueDevelopment.Type,
): ReadonlyArray<IssueLinkedPullRequest> {
  return development.pulls.map((pull) => ({
    repository: pull.base.repo.full_name,
    number: pull.number,
    title: pull.title,
    url: pull.html_url,
    state: pull.merged ? "merged" : pull.state,
    isDraft: pull.draft ?? false,
    // Development links do not say whether merging closes the task.
    closesIssue: false,
  }));
}
