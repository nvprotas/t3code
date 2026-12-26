import * as Schema from "effect/Schema";
import type { PullRequestCheck, PullRequestCheckStatus } from "@t3tools/contracts/pullRequest";

export const Run = Schema.Struct({
  id: Schema.Int,
  index: Schema.Int,
  name: Schema.String,
  commit_sha: Schema.String,
  status: Schema.String,
  ref: Schema.optional(Schema.String),
  started: Schema.String,
  need_approval: Schema.optional(Schema.Boolean),
});
export const Job = Schema.Struct({
  id: Schema.Int,
  run_id: Schema.Int,
  head_sha: Schema.String,
  name: Schema.String,
  status: Schema.String,
  workflow_name: Schema.optional(Schema.String),
  started_at: Schema.optional(Schema.NullOr(Schema.String)),
  completed_at: Schema.optional(Schema.NullOr(Schema.String)),
});
export const Runs = Schema.Struct({ workflow_runs: Schema.Array(Run), total_count: Schema.Int });
export const Jobs = Schema.Struct({ jobs: Schema.Array(Job), total_count: Schema.Int });

function checkStatus(status: string): PullRequestCheckStatus {
  switch (status.toLowerCase()) {
    case "success":
      return "success";
    case "failure":
    case "failed":
    case "error":
      return "failure";
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "skipped":
      return "skipped";
    // Public API examples use `completed` without a conclusion: it cannot prove success.
    case "completed":
    case "neutral":
      return "neutral";
    case "action_required":
      return "action-required";
    default:
      return "pending";
  }
}

export function check(job: typeof Job.Type, repository: string): PullRequestCheck {
  return {
    name: job.name || "check",
    status: checkStatus(job.status),
    description: null,
    url: `https://api.gitverse.ru/repos/${repository.split("/").map(encodeURIComponent).join("/")}/actions/jobs/${job.id}`,
  };
}

export function runCheck(run: typeof Run.Type, repository: string): PullRequestCheck {
  return {
    name: run.name || "workflow",
    status: run.need_approval ? "action-required" : checkStatus(run.status),
    description: run.need_approval ? "This workflow requires approval on GitVerse." : null,
    url: `https://api.gitverse.ru/repos/${repository.split("/").map(encodeURIComponent).join("/")}/actions/runs/${run.id}`,
  };
}

export function jobId(url: string | null, repository: string): string | null {
  if (url === null) return null;
  const parsed = URL.parse(url);
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    parsed.host !== "api.gitverse.ru" ||
    parsed.username ||
    parsed.password
  )
    return null;
  const prefix = `/repos/${repository.split("/").map(encodeURIComponent).join("/")}/actions/jobs/`;
  if (!parsed.pathname.startsWith(prefix)) return null;
  return /^([1-9]\d*)\/?$/.exec(parsed.pathname.slice(prefix.length))?.[1] ?? null;
}
