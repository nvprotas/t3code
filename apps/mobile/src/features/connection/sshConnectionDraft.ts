import { sshTargetKey } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as Atom from "effect/reactivity/Atom";

import type { SavedSshProfile } from "../../connection/ssh/profileStore";
import type { SshKeyInfo } from "../../connection/ssh/native";

const empty = {
  host: "",
  username: "",
  port: "22",
  label: "",
  key: null as SshKeyInfo | null,
  useBastion: false,
  bastionHost: "",
  bastionUsername: "",
  bastionPort: "22",
  bastionKey: null as SshKeyInfo | null,
};

function inputHost(hostname: string) {
  return hostname.includes(":") ? `[${hostname}]` : hostname;
}

function fromProfile({ label, target, key, bastionKey }: SavedSshProfile) {
  return {
    host: inputHost(target.hostname),
    username: target.username ?? "",
    port: String(target.port ?? 22),
    label,
    key,
    useBastion: target.bastion !== undefined,
    bastionHost: inputHost(target.bastion?.hostname ?? ""),
    bastionUsername: target.bastion?.username ?? "",
    bastionPort: String(target.bastion?.port ?? 22),
    bastionKey,
  };
}

// Android removes the settings page on a tab switch. Keep key handles with the draft
// while the user takes the public key to a chat, without persisting form data.
export function makeSshConnectionDraft(
  cleanupUnusedSshKey: (keyRef: string) => Promise<void>,
  cleanupSshAttempt: (target: DesktopSshEnvironmentTarget, keyRef: string) => Promise<void>,
) {
  return Atom.family((scope: EnvironmentId | SavedSshProfile | undefined) =>
    Atom.make((get) => {
      const original = typeof scope === "object" ? scope : undefined;
      let fields = original ? fromProfile(original) : empty;
      let busy = false;
      let disposed = false;
      const targets = new Map<string, DesktopSshEnvironmentTarget>();

      function snapshot() {
        return { fields, busy, targets, update, run, clear };
      }

      function update(patch: Partial<typeof empty>) {
        fields = { ...fields, ...patch };
        if (!disposed) get.setSelf(snapshot());
      }

      async function clear(saved?: DesktopSshEnvironmentTarget, connected = false) {
        const { key, bastionKey } = fields;
        // Registration owns the selected keys even before the catalog atom catches up.
        if (connected && saved) targets.delete(sshTargetKey(saved));
        if (key) {
          for (const target of targets.values()) await cleanupSshAttempt(target, key.keyRef);
        }
        targets.clear();
        if (!saved && key) await cleanupUnusedSshKey(key.keyRef);
        if (!saved?.bastion && bastionKey && bastionKey.keyRef !== key?.keyRef) {
          await cleanupUnusedSshKey(bastionKey.keyRef);
        }
        update(empty);
      }

      async function run(action: () => Promise<void>) {
        if (busy || disposed) return;
        busy = true;
        get.setSelf(snapshot());
        try {
          await action();
        } finally {
          busy = false;
          if (disposed) await clear(original?.target);
          else get.setSelf(snapshot());
        }
      }

      get.addFinalizer(() => {
        disposed = true;
        if (!busy) void clear(original?.target);
      });
      return snapshot();
    }).pipe(Atom.setIdleTTL(30 * 60_000), Atom.withLabel("ssh-connection-draft")),
  );
}
