import { sshTargetKey, type ConnectionAttemptError } from "@t3tools/client-runtime/connection";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";

/**
 * Error codes the native module rejects with (`error.code`). Authentication and
 * host-key codes need the user; the rest are transport failures worth retrying.
 */
const SSH_NATIVE_ERROR_CODES = [
  "SSH_OPEN_FAILED",
  "SSH_TIMEOUT",
  "SSH_CANCELLED",
  "SSH_AUTH_FAILED",
  "SSH_PASSPHRASE_REQUIRED",
  "SSH_KEY_INVALID",
  "SSH_HOST_KEY_CHANGED",
  "SSH_HOST_KEY_REJECTED",
  "SSH_SESSION_CLOSED",
  "SSH_EXEC_FAILED",
  "SSH_FORWARD_FAILED",
] as const;
export type SshNativeErrorCode = (typeof SSH_NATIVE_ERROR_CODES)[number];

export function sshNativeErrorCode(error: unknown): SshNativeErrorCode {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { readonly code: unknown }).code
      : null;
  return SSH_NATIVE_ERROR_CODES.find((candidate) => candidate === code) ?? "SSH_OPEN_FAILED";
}

export type SshStage =
  | "credentials"
  | "bastion SSH"
  | "bastion forwarding"
  | "target SSH"
  | "discovery"
  | "T3 forwarding"
  | "environment identity"
  | "T3 authentication"
  | "pairing"
  | "connection";

const attempts = new Map<string, string[]>();

export function startSshDiagnostics(target: DesktopSshEnvironmentTarget) {
  const key = sshTargetKey(target);
  const lines: string[] = [];
  attempts.delete(key);
  attempts.set(key, lines);
  if (attempts.size > 20) attempts.delete(attempts.keys().next().value!);
  return (
    stage: SshStage,
    status: "started" | "ok" | "failed" | "closed",
    code?: SshNativeErrorCode | ConnectionAttemptError["reason"],
  ) => {
    // Only stages and machine codes belong here; native messages and script output may contain secrets.
    const current = attempts.get(key);
    if (current === undefined) return;
    current.push(`${new Date().toISOString()} ${stage}: ${status}${code ? ` (${code})` : ""}`);
    if (current.length > 64) current.shift();
  };
}

export function sshDiagnosticsText(target: DesktopSshEnvironmentTarget): string {
  const lines = attempts.get(sshTargetKey(target));
  if (lines === undefined) return "";
  const endpoint = (value: DesktopSshEnvironmentTarget) =>
    `${value.username ?? ""}@${value.hostname}:${value.port ?? 22}`;
  return [
    `SSH target: ${endpoint(target)}`,
    `Bastion: ${target.bastion ? endpoint(target.bastion) : "none"}`,
    ...lines,
  ].join("\n");
}
