import { expect, it } from "@effect/vitest";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { makeSshCredentialStore } from "./credentialStore";
import { makeSshProfiles } from "./profileStore";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItemAsync: async (key: string) => values.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
      values.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
      values.delete(key);
    },
  };
}

function memoryStore() {
  return makeSshCredentialStore(memoryStorage());
}

it("reopens offline profiles without registering credentials or storing key material", async () => {
  const storage = memoryStorage();
  const registry = AtomRegistry.make();
  const saved = makeSshProfiles(storage);
  const key = { keyRef: "key", publicKey: "ssh-ed25519 public", encrypted: false };
  const profile = {
    id: "local",
    label: "Lab",
    target: { alias: "dev@lab", hostname: "lab", username: "dev", port: null },
    key,
    bastionKey: null,
  };
  const input = {
    ...profile,
    key: { ...key, privateKey: "not-for-storage" },
    bearerToken: "secret",
  };
  try {
    await registry.get(saved).save(input);
    expect([...storage.values.values()].join("")).not.toMatch(/not-for-storage|secret/);
    expect(await makeSshCredentialStore(storage).readSshCredentials(profile.target)).toBeNull();
    const reopened = makeSshProfiles(storage);
    await expect(registry.get(reopened).save({ ...profile, id: "duplicate" })).rejects.toThrow(
      "Duplicate",
    );
    expect(registry.get(reopened).profiles).toEqual([profile]);
    await registry.get(reopened).remove(profile.id);
    expect(registry.get(reopened).profiles).toEqual([]);
  } finally {
    registry.dispose();
  }
});

it("keeps bastion trust while updating target credentials and separates storage by route", async () => {
  const target = { alias: "dev", hostname: "127.0.0.1", username: "dev", port: 22002 };
  const bastion = { alias: "jump", hostname: "jump-a.test", username: "access", port: null };
  const routed = { ...target, bastion };
  const credentials = {
    keyRef: "target-key",
    hostKey: "target-pin",
    bearerToken: null,
    bastion: { keyRef: "bastion-key", hostKey: "bastion-pin" },
  };
  const { readSshCredentials, writeSshCredentials, updateSshCredentials } = memoryStore();
  await writeSshCredentials(routed, credentials);
  expect(await readSshCredentials(routed)).toEqual(credentials);
  await updateSshCredentials(routed, { bearerToken: "new-token" });
  expect(await readSshCredentials(routed)).toEqual({ ...credentials, bearerToken: "new-token" });
  expect(await readSshCredentials(target)).toBeNull();
  await writeSshCredentials(target, credentials);
  const other = { ...target, bastion: { ...bastion, hostname: "jump-b.test" } };
  expect(await readSshCredentials(other)).toBeNull();
});

it("reads legacy direct credentials but rejects a bastion profile without its key", async () => {
  const target = { alias: "dev", hostname: "server.test", username: "dev", port: null };
  const credentials = { keyRef: "target-key", hostKey: "target-pin", bearerToken: "cached" };
  const { readSshCredentials, writeSshCredentials } = memoryStore();
  const routed = { ...target, bastion: { ...target, hostname: "jump.test" } };
  await writeSshCredentials(target, credentials);
  await writeSshCredentials(routed, credentials);
  expect(await readSshCredentials(target)).toEqual(credentials);
  expect(await readSshCredentials(routed)).toBeNull();
});
