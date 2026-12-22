import * as SecureStore from "expo-secure-store";

import { makeSshCredentialStore } from "./credentialStore";
import { makeSshProfiles } from "./profileStore";

export const {
  readSshCredentials,
  writeSshCredentials,
  updateSshCredentials,
  deleteSshCredentials,
} = makeSshCredentialStore(SecureStore);

export const savedSshProfiles = makeSshProfiles(SecureStore);
