import { IssueTrackerKind } from "@t3tools/contracts/issue";

export const ITSAPLAN_KIND = IssueTrackerKind.make("itsaplan");
export const ITSAPLAN_HOST = "itsaplan";
export const ITSAPLAN_NAME = "It's a Plan";

const issuePath = /^(.*)\/([a-z0-9][a-z0-9-]*)\/issue\/([A-Z][A-Z0-9_]*)-([1-9]\d*)\/?$/iu;

export function isItsaPlanUrl(url: URL): boolean {
  const localHttp =
    url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return (url.protocol === "https:" || localHttp) && !url.username && !url.password;
}

export function parseItsaPlanIssueUrl(url: URL) {
  if (!isItsaPlanUrl(url)) return null;
  const match = issuePath.exec(url.pathname);
  if (match === null) return null;
  const [, prefix = "", team, project, sequence] = match;
  if (!team || !project || !sequence) return null;
  const scope = `${team}.${project.toUpperCase()}`;
  return {
    host: ITSAPLAN_HOST,
    workspace: `${url.origin}${prefix}`,
    scope,
    key: `${scope}-${sequence}`,
  };
}
