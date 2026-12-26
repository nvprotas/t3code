import { sshTargetKey } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DesktopSshEnvironmentTargetSchema } from "@t3tools/contracts/ipc";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import type * as SecureStore from "expo-secure-store";

const keyInfo = Schema.Struct({
  keyRef: Schema.String,
  publicKey: Schema.NullOr(Schema.String),
  encrypted: Schema.Boolean,
});

// An unpaired host has no server-issued environment ID or bearer token yet.
const profileSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  expectedEnvironmentId: Schema.optionalKey(EnvironmentId),
  target: DesktopSshEnvironmentTargetSchema,
  key: keyInfo,
  bastionKey: Schema.NullOr(keyInfo),
});
export type SavedSshProfile = typeof profileSchema.Type;
const profilesJson = Schema.fromJsonString(Schema.Array(profileSchema));
const decodeProfiles = Schema.decodeUnknownSync(profilesJson);
const encodeProfiles = Schema.encodeSync(profilesJson);
const storageKey = "t3.ssh.profiles.v1";

export function makeSshProfiles(store: Pick<typeof SecureStore, "getItemAsync" | "setItemAsync">) {
  return Atom.make((get) => {
    let profiles: readonly SavedSshProfile[] = [];
    let status: "loading" | "ready" | "error" = "loading";

    function snapshot() {
      return { profiles, status, save, remove };
    }

    async function load() {
      try {
        const raw = await store.getItemAsync(storageKey);
        profiles = raw === null ? [] : decodeProfiles(raw);
        status = "ready";
      } catch {
        status = "error";
      }
      get.setSelf(snapshot());
    }

    let pending = load();
    function change(next: () => readonly SavedSshProfile[]) {
      const write = pending.then(async () => {
        if (status !== "ready") throw new Error("SSH profiles unavailable");
        const updated = next();
        await store.setItemAsync(storageKey, encodeProfiles(updated));
        profiles = updated;
        get.setSelf(snapshot());
      });
      pending = write.catch(() => undefined);
      return write;
    }

    function save(profile: SavedSshProfile) {
      return change(() => {
        const others = profiles.filter((item) => item.id !== profile.id);
        if (others.some((item) => sshTargetKey(item.target) === sshTargetKey(profile.target))) {
          throw new Error("Duplicate SSH profile");
        }
        return [...others, profile];
      });
    }

    function remove(id: string) {
      return change(() => profiles.filter((item) => item.id !== id));
    }

    return snapshot();
  }).pipe(Atom.keepAlive, Atom.withLabel("saved-ssh-profiles"));
}
