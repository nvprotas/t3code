import * as SecureStore from "expo-secure-store";

import { makeSshCredentialStore } from "./credentialStore";

export const {
  readSshCredentials,
  writeSshCredentials,
  updateSshCredentials,
  deleteSshCredentials,
} = makeSshCredentialStore(SecureStore);
