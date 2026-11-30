import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";

import { definition } from "../shared/definition.ts";

import * as GitVerseApi from "./GitVerseApi.ts";
import * as GitVerseIssueTracker from "./GitVerseIssueTracker.ts";
import * as GitVersePullRequestProvider from "./GitVersePullRequestProvider.ts";
import * as GitVerseSourceControlProvider from "./GitVerseSourceControlProvider.ts";

const services = GitVerseApi.layer;

const makeInstance = Effect.all({
  sourceControl: GitVerseSourceControlProvider.make,
  discovery: GitVerseSourceControlProvider.makeDiscovery,
  pullRequests: GitVersePullRequestProvider.make,
  issues: GitVerseIssueTracker.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, services),
});
