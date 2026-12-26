import * as Schema from "effect/Schema";
import type { PullRequestComment, PullRequestCommit } from "@t3tools/contracts/pullRequest";
import type { ProviderChangeRequest } from "@t3tools/source-control-core/server/PullRequestProvider";
import { toIsoUtc } from "@t3tools/source-control-core/server/pullRequestUtils";

export const User = Schema.Struct({
  login: Schema.String,
  full_name: Schema.optional(Schema.NullOr(Schema.String)),
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
});
export const Repository = Schema.Struct({
  full_name: Schema.String,
  default_branch: Schema.optional(Schema.String),
  archived: Schema.optional(Schema.Boolean),
  permissions: Schema.optional(Schema.Struct({ push: Schema.Boolean, admin: Schema.Boolean })),
});
const Branch = Schema.Struct({
  ref: Schema.String,
  sha: Schema.String,
  repo: Schema.NullOr(Repository),
});
export const PullRequest = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  html_url: Schema.String,
  user: Schema.NullOr(User),
  state: Schema.String,
  draft: Schema.Boolean,
  merged: Schema.Boolean,
  mergeable: Schema.NullOr(Schema.Boolean),
  locked: Schema.optional(Schema.Boolean),
  maintainer_can_modify: Schema.optional(Schema.Boolean),
  head: Branch,
  base: Branch,
  created_at: Schema.String,
  updated_at: Schema.String,
  closed_at: Schema.NullOr(Schema.String),
  merged_at: Schema.NullOr(Schema.String),
  merged_by: Schema.optional(Schema.NullOr(User)),
  merge_commit_sha: Schema.optional(Schema.NullOr(Schema.String)),
  additions: Schema.Int,
  deletions: Schema.Int,
  changed_files: Schema.Int,
  comments: Schema.optional(Schema.Int),
  review_comments: Schema.optional(Schema.Int),
  requested_reviewers: Schema.NullOr(Schema.Array(User)),
});
export const Comment = Schema.Struct({
  id: Schema.Int,
  body: Schema.String,
  user: Schema.NullOr(User),
  created_at: Schema.String,
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
});
export const Review = Schema.Struct({
  id: Schema.Int,
  body: Schema.String,
  user: Schema.NullOr(User),
  state: Schema.String,
  dismissed: Schema.optional(Schema.Boolean),
  submitted_at: Schema.NullOr(Schema.String),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  comments_count: Schema.Int,
});
export const Commit = Schema.Struct({
  sha: Schema.String,
  author: Schema.NullOr(User),
  commit: Schema.Struct({
    message: Schema.String,
    committer: Schema.Struct({ date: Schema.String }),
  }),
});
export const File = Schema.Struct({
  filename: Schema.String,
  previous_filename: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  additions: Schema.Int,
  deletions: Schema.Int,
  sha: Schema.String,
  patch: Schema.optional(Schema.NullOr(Schema.String)),
});

export const actor = (user: typeof User.Type | null | undefined) =>
  user?.login
    ? { login: user.login, name: user.full_name || null, avatarUrl: user.avatar_url || null }
    : null;

export function changeRequest(pr: typeof PullRequest.Type): ProviderChangeRequest {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    author: actor(pr.user),
    headBranch: pr.head.ref,
    headRepositoryNameWithOwner: pr.head.repo?.full_name ?? null,
    baseBranch: pr.base.ref,
    state: pr.merged ? "merged" : pr.state === "closed" ? "closed" : "open",
    isDraft: pr.draft,
    mergeability: pr.mergeable === true ? "mergeable" : "unknown",
    additions: pr.additions,
    deletions: pr.deletions,
    createdAt: toIsoUtc(pr.created_at),
    updatedAt: toIsoUtc(pr.updated_at),
    closedAt: pr.closed_at === null ? null : toIsoUtc(pr.closed_at),
    mergedAt: pr.merged_at === null ? null : toIsoUtc(pr.merged_at),
    reviewRequestLogins: (pr.requested_reviewers ?? []).map((user) => user.login),
    // GitVerse's public API does not support labels on pull requests.
    labels: [],
  };
}

export function comment(row: typeof Comment.Type): PullRequestComment {
  const createdAt = toIsoUtc(row.created_at);
  return {
    id: String(row.id),
    kind: "issue-comment",
    author: actor(row.user),
    body: row.body,
    createdAt,
    ...(row.updated_at && toIsoUtc(row.updated_at) !== createdAt
      ? { editedAt: toIsoUtc(row.updated_at) }
      : {}),
    url: row.html_url || null,
    path: null,
    reviewState: null,
  };
}

export function review(
  row: typeof Review.Type & { readonly submitted_at: string },
): PullRequestComment {
  return {
    id: `review:${row.id}`,
    kind: "review",
    author: actor(row.user),
    body: row.body,
    createdAt: toIsoUtc(row.submitted_at),
    url: row.html_url || null,
    path: null,
    reviewState: row.dismissed ? "DISMISSED" : row.state,
  };
}

export function commit(row: typeof Commit.Type): PullRequestCommit {
  const author = actor(row.author);
  return {
    oid: row.sha,
    messageHeadline: row.commit.message.split("\n")[0] ?? "",
    committedDate: toIsoUtc(row.commit.committer.date),
    authors: author ? [author] : [],
  };
}

export function patch(file: typeof File.Type): string {
  const old = file.previous_filename || file.filename;
  const quote = (value: string) => (/[\s"\\]/u.test(value) ? JSON.stringify(value) : value);
  return [
    `diff --git ${quote(`a/${old}`)} ${quote(`b/${file.filename}`)}`,
    ...(file.status === "added" ? ["new file mode 100644"] : []),
    ...(file.status === "removed" ? ["deleted file mode 100644"] : []),
    ...(file.status === "renamed"
      ? [`rename from ${quote(old)}`, `rename to ${quote(file.filename)}`]
      : []),
    `--- ${file.status === "added" ? "/dev/null" : quote(`a/${old}`)}`,
    `+++ ${file.status === "removed" ? "/dev/null" : quote(`b/${file.filename}`)}`,
    file.patch ?? "",
    "",
  ].join("\n");
}
