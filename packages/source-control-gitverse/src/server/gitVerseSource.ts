import { GitRefName } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind, type ChangeRequest } from "@t3tools/contracts/sourceControl";
import type { SourceControlRefSelector } from "@t3tools/source-control-core/server/SourceControlProvider";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const gitVerseHost = "gitverse.ru";
const Name = Schema.String.check(Schema.isPattern(/^[\w.-]+$/u));
export const RepositoryName = Schema.String.check(
  Schema.isPattern(/^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/u),
);
export const Repository = Schema.Struct({
  full_name: RepositoryName,
  clone_url: Schema.NonEmptyString,
  ssh_url: Schema.NonEmptyString,
  default_branch: Schema.optional(Schema.NullOr(Schema.String)),
});
export const User = Schema.Struct({ login: Name });
const RefRepository = Schema.Struct({
  full_name: RepositoryName,
  owner: User,
});
const Ref = Schema.Struct({
  ref: GitRefName,
  sha: Schema.NonEmptyString,
  repo: Schema.NullOr(RefRepository),
});
export const Pull = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.NonEmptyString,
  html_url: Schema.NonEmptyString,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.Literals(["open", "closed"]),
  merged: Schema.Boolean,
  draft: Schema.optional(Schema.Boolean),
  base: Ref,
  head: Ref,
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.OptionFromNullOr(Schema.DateTimeUtcFromString)),
});

export function repositoryPath(repository: string): string {
  return `/repos/${repository.split("/").map(encodeURIComponent).join("/")}`;
}

export function sourceSelector(input: {
  readonly headSelector: string;
  readonly source?: SourceControlRefSelector;
}): SourceControlRefSelector {
  if (input.source) {
    const owner =
      input.source.owner ??
      (input.source.repository?.includes("/") ? input.source.repository.split("/")[0] : undefined);
    return { ...input.source, ...(owner ? { owner } : {}) };
  }
  const parts = input.headSelector.trim().split(":");
  return parts.length === 3
    ? { owner: parts[0]!, repository: `${parts[0]}/${parts[1]}`, refName: parts[2]! }
    : parts.length === 2
      ? { owner: parts[0]!, refName: parts[1]! }
      : { refName: input.headSelector.trim() };
}

export function cloneUrls(repository: typeof Repository.Type) {
  return {
    nameWithOwner: repository.full_name,
    url: repository.clone_url,
    sshUrl: repository.ssh_url,
  };
}

export function checkoutUrl(remoteUrl: string | null, repository: string): string {
  if (remoteUrl?.startsWith("ssh://")) {
    const remote = new URL(remoteUrl);
    return `ssh://git@${gitVerseHost}${remote.port ? `:${remote.port}` : ""}/${repository}.git`;
  }
  return remoteUrl?.startsWith("https://") || remoteUrl?.startsWith("http://")
    ? `https://${gitVerseHost}/${repository}.git`
    : `git@${gitVerseHost}:${repository}.git`;
}

export function toChangeRequest(raw: typeof Pull.Type): ChangeRequest {
  return {
    provider: SourceControlProviderKind.make("gitverse"),
    number: raw.number,
    title: raw.title,
    url: raw.html_url,
    baseRefName: raw.base.ref,
    headRefName: raw.head.ref,
    headSha: raw.head.sha,
    state: raw.merged ? "merged" : raw.state,
    isDraft: raw.draft ?? false,
    closedAt: raw.closed_at ?? null,
    mergedAt: raw.merged_at ?? null,
    updatedAt: raw.updated_at ?? Option.none(),
    isCrossRepository:
      raw.head.repo !== null &&
      raw.base.repo !== null &&
      raw.head.repo.full_name !== raw.base.repo.full_name,
    headRepositoryNameWithOwner: raw.head.repo?.full_name ?? null,
    headRepositoryOwnerLogin: raw.head.repo?.owner.login ?? null,
  };
}
