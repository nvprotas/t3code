import {
  SourceControlProviderError,
  SourceControlProviderKind,
  type ChangeRequest,
} from "@t3tools/contracts/sourceControl";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  providerAuth,
  type SourceControlApiDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as GitVerseApi from "./GitVerseApi.ts";
import { definition } from "../shared/definition.ts";
import {
  checkoutUrl,
  cloneUrls,
  gitVerseHost,
  Pull,
  Repository,
  RepositoryName,
  repositoryPath,
  sourceSelector,
  toChangeRequest,
  User,
} from "./gitVerseSource.ts";

const kind = SourceControlProviderKind.make("gitverse");
const decodeRepository = Schema.decodeUnknownEffect(RepositoryName);
const decodePull = Schema.decodeEffect(Schema.fromJsonString(Pull));
const decodePulls = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Pull)));
const decodeRepositoryResponse = Schema.decodeEffect(Schema.fromJsonString(Repository));
const decodeUser = Schema.decodeEffect(Schema.fromJsonString(User));
const isSourceControlProviderError = Schema.is(SourceControlProviderError);
const invalidInput = (operation: string, cwd: string) =>
  new SourceControlProviderError({
    provider: kind,
    operation,
    cwd,
    detail: "Invalid GitVerse repository or change request reference.",
  });
const mapError = (operation: string, cwd: string) =>
  Effect.mapError((cause: unknown) =>
    isSourceControlProviderError(cause)
      ? cause
      : new SourceControlProviderError({
          provider: kind,
          operation,
          cwd,
          detail: "GitVerse source control operation failed.",
          cause,
        }),
  );

export const make = Effect.gen(function* () {
  const api = yield* GitVerseApi.GitVerseApi;
  const { git } = yield* SourceControlHost.SourceControlHost;
  const fs = yield* FileSystem.FileSystem;
  const request = <A>(
    path: string,
    decode: (text: string) => Effect.Effect<A, Schema.SchemaError>,
    operation: string,
  ) => api.request({ host: gitVerseHost, operation, path }).pipe(Effect.flatMap(decode));

  const resolveRepository = Effect.fn("GitVerseSourceControlProvider.resolveRepository")(
    function* (input: {
      readonly cwd: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
    }) {
      const remoteName =
        input.context?.remoteName ?? (yield* git.resolvePrimaryRemoteName(input.cwd));
      const url =
        input.context?.remoteUrl ??
        (yield* git.readConfigValue(input.cwd, `remote.${remoteName}.url`));
      const host = url ? parseGitRemoteHost(url) : null;
      if (
        !host ||
        host.hostname !== gitVerseHost ||
        (input.context?.requestedHost && input.context.requestedHost !== gitVerseHost)
      ) {
        return yield* invalidInput("resolveRepository", input.cwd);
      }
      const repository = yield* decodeRepository(
        SourceControlProvider.repositoryPathFromRemoteUrl(url),
      );
      return { repository, url: url!, remoteName };
    },
  );

  const resolvePull = Effect.fn("GitVerseSourceControlProvider.resolvePull")(function* (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly reference: string;
  }) {
    const reference = input.reference.trim();
    if (/^#?[1-9]\d*$/u.test(reference)) {
      const number = Number(reference.replace(/^#/u, ""));
      if (!Number.isSafeInteger(number)) return yield* invalidInput("resolvePull", input.cwd);
      return { ...(yield* resolveRepository(input)), number };
    }
    const url = yield* Effect.try({
      try: () => new URL(reference),
      catch: () => invalidInput("resolvePull", input.cwd),
    });
    const parsed = definition.parseChangeRequestUrl(url);
    if (!parsed) return yield* invalidInput("resolvePull", input.cwd);
    return { repository: yield* decodeRepository(parsed.repository), number: parsed.number };
  });

  const getPull = Effect.fn("GitVerseSourceControlProvider.getPull")(function* (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly reference: string;
  }) {
    const ref = yield* resolvePull(input);
    return yield* request(
      `${repositoryPath(ref.repository)}/pulls/${ref.number}`,
      decodePull,
      "getChangeRequest",
    );
  });

  return SourceControlProvider.SourceControlProvider.of({
    kind,
    createsDraftChangeRequests: true,
    resolveLink: (input) => {
      const parsed = definition.parseChangeRequestUrl(input.url);
      return parsed
        ? getPull({ cwd: input.cwd, reference: input.url.href }).pipe(
            Effect.map((pull) => ({ title: pull.title, body: pull.body ?? null })),
            mapError("resolveLink", input.cwd),
          )
        : undefined;
    },
    listChangeRequests: Effect.fn("GitVerseSourceControlProvider.listChangeRequests")(
      function* (input) {
        const repo = yield* resolveRepository(input);
        const source = sourceSelector(input);
        const branch = source.refName;
        const limit = input.limit ?? 100;
        const result: ChangeRequest[] = [];
        let page: number | null = 1;
        while (page !== null && result.length < limit) {
          const query = new URLSearchParams({
            state: input.state === "merged" ? "closed" : input.state,
            per_page: "100",
            page: String(page),
            sort: "updated",
            direction: "desc",
          });
          const response = yield* api.page({
            host: gitVerseHost,
            operation: "listChangeRequests",
            path: `${repositoryPath(repo.repository)}/pulls?${query}`,
          });
          const pulls = yield* decodePulls(response.text);
          for (const raw of pulls) {
            const pull = toChangeRequest(raw);
            if (
              pull.headRefName !== branch ||
              (input.state !== "all" && pull.state !== input.state)
            )
              continue;
            if (source?.owner && pull.headRepositoryOwnerLogin !== source.owner) continue;
            if (
              source?.repository &&
              raw.head.repo?.full_name !==
                (source.repository.includes("/")
                  ? source.repository
                  : `${source.owner ?? repo.repository.split("/")[0]}/${source.repository}`)
            )
              continue;
            result.push(pull);
            if (result.length >= limit) break;
          }
          page = response.nextPage;
        }
        return result;
      },
      (effect, input) => effect.pipe(mapError("listChangeRequests", input.cwd)),
    ),
    getChangeRequest: Effect.fn("GitVerseSourceControlProvider.getChangeRequest")((input) =>
      getPull(input).pipe(Effect.map(toChangeRequest), mapError("getChangeRequest", input.cwd)),
    ),
    createChangeRequest: Effect.fn("GitVerseSourceControlProvider.createChangeRequest")(
      function* (input) {
        const repo = yield* resolveRepository(input);
        const repository = yield* decodeRepository(
          input.target?.repository
            ? input.target.repository.includes("/")
              ? input.target.repository
              : `${input.target.owner ?? repo.repository.split("/")[0]}/${input.target.repository}`
            : input.target?.owner
              ? `${input.target.owner}/${repo.repository.split("/")[1]}`
              : repo.repository,
        );
        const source = sourceSelector(input);
        const body = yield* fs.readFileString(input.bodyFile);
        yield* api.request({
          host: gitVerseHost,
          operation: "createChangeRequest",
          method: "POST",
          path: `${repositoryPath(repository)}/pulls`,
          body: {
            title: input.title,
            body,
            base: input.target?.refName ?? input.baseRefName,
            head: source.owner ? `${source.owner}:${source.refName}` : source.refName,
            ...(source?.repository ? { head_repo: source.repository.split("/").at(-1) } : {}),
            draft: input.draft ?? false,
          },
        });
      },
      (effect, input) => effect.pipe(mapError("createChangeRequest", input.cwd)),
    ),
    getRepositoryCloneUrls: Effect.fn("GitVerseSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        if (input.host && input.host !== gitVerseHost)
          return yield* invalidInput("getRepositoryCloneUrls", input.cwd);
        const repository = yield* decodeRepository(input.repository);
        return cloneUrls(
          yield* request(
            repositoryPath(repository),
            decodeRepositoryResponse,
            "getRepositoryCloneUrls",
          ),
        );
      },
      (effect, input) => effect.pipe(mapError("getRepositoryCloneUrls", input.cwd)),
    ),
    createRepository: Effect.fn("GitVerseSourceControlProvider.createRepository")(
      function* (input) {
        const repository = yield* decodeRepository(input.repository);
        const [owner, name] = repository.split("/");
        const user = yield* request("/user", decodeUser, "createRepository");
        const text = yield* api.request({
          host: gitVerseHost,
          operation: "createRepository",
          method: "POST",
          path: owner === user.login ? "/user/repos" : `/orgs/${encodeURIComponent(owner!)}/repos`,
          body: { name, private: input.visibility === "private", auto_init: false },
        });
        return cloneUrls(yield* decodeRepositoryResponse(text));
      },
      (effect, input) => effect.pipe(mapError("createRepository", input.cwd)),
    ),
    getDefaultBranch: Effect.fn("GitVerseSourceControlProvider.getDefaultBranch")(
      function* (input) {
        const repo = yield* resolveRepository(input);
        return (
          (yield* request(
            repositoryPath(repo.repository),
            decodeRepositoryResponse,
            "getDefaultBranch",
          )).default_branch || null
        );
      },
      (effect, input) => effect.pipe(mapError("getDefaultBranch", input.cwd)),
    ),
    checkoutChangeRequest: Effect.fn("GitVerseSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        const pull = yield* getPull(input);
        if (!pull.head.repo) return yield* invalidInput("checkoutChangeRequest", input.cwd);
        if (input.force && !/^[0-9a-f]{7,64}$/iu.test(pull.head.sha))
          return yield* invalidInput("checkoutChangeRequest", input.cwd);
        const repository = yield* decodeRepository(pull.head.repo.full_name);
        const remoteUrl =
          input.context?.remoteUrl ??
          (yield* git.readConfigValue(
            input.cwd,
            `remote.${yield* git.resolvePrimaryRemoteName(input.cwd)}.url`,
          ));
        const url = checkoutUrl(remoteUrl, repository);
        yield* git.execute({
          cwd: input.cwd,
          operation: "checkoutChangeRequest",
          args: ["check-ref-format", "--branch", pull.head.ref],
        });
        const remoteName = yield* git.ensureRemote({
          cwd: input.cwd,
          preferredName: `gitverse-pr-${pull.number}`,
          url,
        });
        const remoteBranch = pull.head.ref;
        const localBranch = `pulls/${pull.number}`;
        const branches = yield* git.listLocalBranchNames(input.cwd);
        if (!branches.includes(localBranch)) {
          yield* git.fetchRemoteBranch({ cwd: input.cwd, remoteName, remoteBranch, localBranch });
        } else {
          yield* git.fetchRemoteTrackingBranch({ cwd: input.cwd, remoteName, remoteBranch });
        }
        yield* git.setBranchUpstream({
          cwd: input.cwd,
          branch: localBranch,
          remoteName,
          remoteBranch,
        });
        yield* git.switchRef({ cwd: input.cwd, refName: localBranch });
        if (input.force) {
          yield* git.execute({
            cwd: input.cwd,
            operation: "checkoutChangeRequest",
            args: ["reset", "--keep", pull.head.sha],
          });
        }
      },
      (effect, input) => effect.pipe(mapError("checkoutChangeRequest", input.cwd)),
    ),
  });
});

export const makeDiscovery = Effect.gen(function* () {
  const api = yield* GitVerseApi.GitVerseApi;
  return {
    type: "api",
    kind,
    label: "GitVerse",
    installHint: "Add a GitVerse token in Settings → Source control & issues.",
    probeAuth: api.request({ host: gitVerseHost, operation: "probeAuth", path: "/user" }).pipe(
      Effect.flatMap(decodeUser),
      Effect.map((user) =>
        providerAuth({ status: "authenticated", account: user.login, host: gitVerseHost }),
      ),
      Effect.catch((cause) =>
        Effect.succeed(
          providerAuth({
            status:
              "reason" in cause && cause.reason === "unauthenticated"
                ? "unauthenticated"
                : "unknown",
            host: gitVerseHost,
          }),
        ),
      ),
    ),
  } satisfies SourceControlApiDiscoverySpec;
});
