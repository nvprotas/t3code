import { expect, it } from "@effect/vitest";
import { makeSshCredentialStore } from "./credentialStore";

function memoryStore() {
  const values = new Map<string, string>();
  return makeSshCredentialStore({
    getItemAsync: async (key) => values.get(key) ?? null,
    setItemAsync: async (key, value) => {
      values.set(key, value);
    },
    deleteItemAsync: async (key) => {
      values.delete(key);
    },
  });
}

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
