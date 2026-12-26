import { sshTargetKey } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";

import { environmentCatalog } from "../../connection/catalog";
import { deleteSshCredentials, readSshCredentials } from "../../connection/ssh/credentials";
import { sshNative } from "../../connection/ssh/native";
import { appAtomRegistry } from "../../state/atom-registry";
import { isSshKeyReferenced, savedSshTargets } from "./sshTarget";

export function currentSshTargets(excludeEnvironmentId?: EnvironmentId) {
  const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  return savedSshTargets(
    [...entries].flatMap(([id, entry]) => (id === excludeEnvironmentId ? [] : [entry])),
  );
}

export async function cleanupUnusedSshKey(keyRef: string): Promise<void> {
  try {
    const credentials = await Promise.all(currentSshTargets().map(readSshCredentials));
    if (!isSshKeyReferenced(keyRef, credentials)) await sshNative?.deleteKey(keyRef);
  } catch {
    // Preserve the key if another saved route's credentials cannot be read.
  }
}

export async function cleanupSshAttempt(target: DesktopSshEnvironmentTarget, keyRef: string) {
  try {
    if (currentSshTargets().some((saved) => sshTargetKey(saved) === sshTargetKey(target))) return;
    if ((await readSshCredentials(target))?.keyRef === keyRef) await deleteSshCredentials(target);
  } catch {
    // Cleanup of a failed attempt must not undo registration.
  }
}

/** Cleanup must never turn a successful catalog removal into a failure. */
export async function cleanupSshCredentials(
  target: DesktopSshEnvironmentTarget,
  removedEnvironmentId?: EnvironmentId,
): Promise<void> {
  try {
    const remaining = currentSshTargets(removedEnvironmentId);
    if (remaining.some((saved) => sshTargetKey(saved) === sshTargetKey(target))) return;
    const credentials = await readSshCredentials(target);
    if (credentials !== null) {
      // A failed read leaves the key intact: another saved route may still need it.
      const savedCredentials = await Promise.all(remaining.map(readSshCredentials));
      for (const keyRef of new Set([credentials.keyRef, credentials.bastion?.keyRef])) {
        if (keyRef !== undefined && !isSshKeyReferenced(keyRef, savedCredentials)) {
          await sshNative?.deleteKey(keyRef).catch(() => undefined);
        }
      }
    }
    await deleteSshCredentials(target);
  } catch {
    // Secure storage can be unavailable while the device is locked.
  }
}
