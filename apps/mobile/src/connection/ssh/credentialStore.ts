import { sshTargetKey } from "@t3tools/client-runtime/connection";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import type * as SecureStore from "expo-secure-store";

/**
 * What the phone keeps per SSH target. The private key itself lives in the
 * native module (Keystore-encrypted); this only references it. Never synced.
 */
export interface SshTargetCredentials {
  readonly keyRef: string;
  /** Pinned host public key, set once the user accepts its fingerprint. */
  readonly hostKey: string | null;
  /** Cached bearer token so reconnects do not pair a new session every time. */
  readonly bearerToken: string | null;
  readonly bastion?: {
    readonly keyRef: string;
    readonly hostKey: string | null;
  };
}

// SecureStore keys allow only [A-Za-z0-9._-].
function storageKey(target: DesktopSshEnvironmentTarget): string {
  let hash = 0x811c9dc5;
  for (const char of sshTargetKey(target)) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  }
  return `t3.ssh.target.${hash.toString(16)}.${target.hostname.replace(/[^A-Za-z0-9._-]/gu, "_")}`;
}

function parseCredentials(
  target: DesktopSshEnvironmentTarget,
  raw: string | null,
): SshTargetCredentials | null {
  if (raw === null) return null;
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.keyRef !== "string") return null;
  const bastion = record.bastion;
  if (
    target.bastion !== undefined &&
    (typeof bastion !== "object" ||
      bastion === null ||
      !("keyRef" in bastion) ||
      typeof bastion.keyRef !== "string")
  )
    return null;
  return {
    keyRef: record.keyRef,
    hostKey: typeof record.hostKey === "string" ? record.hostKey : null,
    bearerToken: typeof record.bearerToken === "string" ? record.bearerToken : null,
    ...(typeof bastion === "object" &&
    bastion !== null &&
    "keyRef" in bastion &&
    typeof bastion.keyRef === "string"
      ? {
          bastion: {
            keyRef: bastion.keyRef,
            hostKey:
              "hostKey" in bastion && typeof bastion.hostKey === "string" ? bastion.hostKey : null,
          },
        }
      : {}),
  };
}

export function makeSshCredentialStore(
  store: Pick<typeof SecureStore, "getItemAsync" | "setItemAsync" | "deleteItemAsync">,
) {
  async function readSshCredentials(target: DesktopSshEnvironmentTarget) {
    return parseCredentials(target, await store.getItemAsync(storageKey(target)));
  }

  async function writeSshCredentials(
    target: DesktopSshEnvironmentTarget,
    credentials: SshTargetCredentials,
  ): Promise<void> {
    await store.setItemAsync(storageKey(target), JSON.stringify(credentials));
  }

  async function updateSshCredentials(
    target: DesktopSshEnvironmentTarget,
    patch: Partial<SshTargetCredentials>,
  ): Promise<void> {
    const current = await readSshCredentials(target);
    if (current === null) return;
    await writeSshCredentials(target, { ...current, ...patch });
  }

  async function deleteSshCredentials(target: DesktopSshEnvironmentTarget): Promise<void> {
    await store.deleteItemAsync(storageKey(target));
  }

  return { readSshCredentials, writeSshCredentials, updateSshCredentials, deleteSshCredentials };
}
