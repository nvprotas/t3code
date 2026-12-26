import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  defineSourceControl,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseCommitPath,
  parseIssuePath,
  projectChangeRequestHost,
  repositoryUrlFromPagePath,
} from "@t3tools/source-control-core/shared/definition";

const HOST = "gitverse.ru";
const isPublicUrl = (url: URL) =>
  url.origin === `https://${HOST}` && !url.username && !url.password;
const CHANGE_REQUEST_PATH = /^\/([^/]+\/[^/]+)\/pulls?\/(\d+)(?:\/|$)/u;
const COMMIT_PATH = /^\/([^/]+\/[^/]+)\/commit\/([0-9a-f]+)\/?$/iu;
const REPOSITORY_PAGE_PATH = /^\/([^/]+\/[^/]+)\/content\/[^/]/u;

function parseChangeRequestUrl(url: URL) {
  return isPublicUrl(url) ? parseChangeRequestPath(url, CHANGE_REQUEST_PATH) : null;
}

const KIND = SourceControlProviderKind.make("gitverse");

export const settings = makeProviderSettingsSchema({
  token: SettingsSecretValue.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      title: "Token",
      description:
        "A GitVerse personal access token for repositories, pull requests, issues, and Actions.",
      providerSettingsForm: { control: "password" },
    }),
  ),
});

export const definition = defineSourceControl({
  kind: KIND,
  label: "GitVerse",
  pickerLabel: "GitVerse",
  icon: null,
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "owner/repo",
  publicHost: "gitverse.ru",
  publishDescription: "gitverse.ru",
  publishHost: () => "gitverse.ru",
  newRepositoryOwner: (account) => (account ? { owner: account } : null),
  defaultCloneTransport: "ssh",
  changeRequestUrl: ({ host, repository, number, webUrl }) =>
    webUrl
      ? changeRequestUrlBelow(webUrl, `pulls/${number}`)
      : `https://${host}/${repository}/pulls/${number}`,
  parseChangeRequestUrl,
  parseIssueUrl: (url) =>
    isPublicUrl(url)
      ? parseIssuePath(url, /^\/([^/]+\/[^/]+)\/(?:issues|tasktracker)\/(\d+)(?:\/|$)/u)
      : null,
  commitUrl: (input) => buildCommitUrl(input, "commit"),
  parseCommitUrl: (url) => (isPublicUrl(url) ? parseCommitPath(url, COMMIT_PATH) : null),
  repositoryUrlFromPage: (url) =>
    isPublicUrl(url) ? repositoryUrlFromPagePath(url, REPOSITORY_PAGE_PATH) : null,
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set(["close", "reopen", "update-branch", "delete-branch"] as const),
  checkoutCommand: () => null,
  authorProfileUrl: () => null,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: (value) => {
    const url = URL.parse(value);
    return url !== null && parseChangeRequestUrl(url) !== null;
  },
  checkoutChangeRequestHost: () => null,
  recognizeRemote: ({ host }) =>
    host === HOST ? { kind: KIND, name: "GitVerse", baseUrl: `https://${HOST}` } : null,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestInProjectRepository(projectChangeRequestHost(identity, KIND), identity, link),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link),
  settings,
});
