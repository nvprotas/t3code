import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { sshTargetKey } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, useMessages } from "gt-react-native";
import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import type { MessageResolver } from "../../i18n/messages";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import {
  readSshCredentials,
  savedSshProfiles,
  writeSshCredentials,
} from "../../connection/ssh/credentials";
import { isSshSupported, type SshKeyInfo } from "../../connection/ssh/native";
import type { SavedSshProfile } from "../../connection/ssh/profileStore";
import { uuidv4 } from "../../lib/uuid";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { leaveSettingsPage } from "../settings/settings-navigation";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { ConnectionFormField } from "./ConnectionFormField";
import { makeSshConnectionDraft } from "./sshConnectionDraft";
import { cleanupSshAttempt, cleanupUnusedSshKey, currentSshTargets } from "./sshCredentialsCleanup";
import { parseSshTarget } from "./sshTarget";
import { SshKeyPicker } from "./SshKeyPicker";
import { sshDiagnosticsText, sshNativeErrorCode } from "../../connection/ssh/diagnostics";
import { useConnectionController } from "./useConnectionController";

const sshConnectionDraft = makeSshConnectionDraft(cleanupUnusedSshKey, cleanupSshAttempt);

function sshErrorMessage(error: unknown, m: MessageResolver): string {
  if (sshNativeErrorCode(error) === "SSH_KEY_INVALID") {
    return m(msg("This private key could not be read. Use an OpenSSH, PEM, or PuTTY private key."));
  }
  return error instanceof Error ? error.message : m(msg("Could not connect over SSH. Try again."));
}

export function SshConnectionForm({
  expectedEnvironmentId,
  profileId,
}: {
  readonly expectedEnvironmentId: EnvironmentId | undefined;
  readonly profileId: string | undefined;
}) {
  const gt = useGT();
  const { profiles, status } = useAtomValue(savedSshProfiles);
  const retry = useAtomRefresh(savedSshProfiles);
  const profile = profiles.find((item) => item.id === profileId);
  if (status === "loading" || (profileId !== undefined && !profile)) {
    return (
      <SettingsScreen title={gt`Connect over SSH`}>
        <AppText>{status === "loading" ? gt`Loading…` : gt`Could not load SSH profiles.`}</AppText>
        {status === "error" ? <Button label={gt`Retry`} onPress={retry} /> : null}
      </SettingsScreen>
    );
  }
  return (
    <SshEditor
      profile={profile}
      expectedEnvironmentId={profile ? profile.expectedEnvironmentId : expectedEnvironmentId}
    />
  );
}

function SshEditor({
  profile,
  expectedEnvironmentId,
}: {
  readonly profile: SavedSshProfile | undefined;
  readonly expectedEnvironmentId: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { connectSsh } = useConnectionController();
  const saved = useAtomValue(savedSshProfiles);
  const draft = useAtomValue(sshConnectionDraft(profile ?? expectedEnvironmentId));
  const { fields, update, busy, targets } = draft;
  const {
    host,
    username,
    port,
    label,
    key,
    useBastion,
    bastionHost,
    bastionUsername,
    bastionPort,
    bastionKey,
  } = fields;
  const [diagnosticsCopied, setDiagnosticsCopied] = useState(false);
  const [attemptedTarget, setAttemptedTarget] = useState<DesktopSshEnvironmentTarget | null>(null);
  const [error, setError] = useState<string | null>(null);

  const closeForm = () => {
    if (!navigation.isFocused()) return;
    if (navigation.canGoBack())
      leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsEnvironments");
    else navigation.dispatch(StackActions.replace("Home"));
  };

  const discard = () => {
    Dialog.alert(
      profile ? gt`Delete SSH profile?` : gt`Discard changes?`,
      profile
        ? gt`This removes the saved profile and its unused keys from this device.`
        : gt`Your unsaved changes will be lost.`,
      [
        { text: gt`Keep editing`, style: "cancel" },
        {
          text: profile ? gt`Delete SSH profile` : gt`Discard changes`,
          style: "destructive",
          onPress: () => {
            void draft.run(async () => {
              try {
                if (profile) await saved.remove(profile.id);
                await draft.clear();
                closeForm();
              } catch {
                setError(gt`Could not update SSH profiles.`);
              }
            });
          },
        },
      ],
    );
  };

  const chooseKey = (role: "target" | "bastion", action: () => Promise<SshKeyInfo | null>) =>
    draft.run(async () => {
      const slot = role === "target" ? "key" : "bastionKey";
      if (fields[slot] !== null) return;
      setError(null);
      try {
        const next = await action();
        if (next !== null) update({ [slot]: next });
      } catch (cause) {
        setError(sshErrorMessage(cause, m));
      }
    });

  const submit = (action: "connect" | "save") =>
    draft.run(async () => {
      if (key === null || (useBastion && bastionKey === null)) return;
      setError(null);
      setDiagnosticsCopied(false);
      setAttemptedTarget(null);
      try {
        const target = {
          ...parseSshTarget({ host, username, port }),
          ...(useBastion
            ? {
                bastion: parseSshTarget({
                  host: bastionHost,
                  username: bastionUsername,
                  port: bastionPort,
                }),
              }
            : {}),
        };
        setAttemptedTarget(target);
        const id = sshTargetKey(target);
        if (
          currentSshTargets().some((entry) => sshTargetKey(entry) === id) ||
          saved.profiles.some((item) => item.id !== profile?.id && sshTargetKey(item.target) === id)
        ) {
          setError(gt`This SSH destination is already saved. Reconnect it from Environments.`);
          return;
        }
        if (action === "save") {
          try {
            await saved.save({
              id: profile?.id ?? uuidv4(),
              label: label.trim(),
              target,
              key,
              bastionKey: useBastion ? bastionKey : null,
              ...(expectedEnvironmentId === undefined ? {} : { expectedEnvironmentId }),
            });
          } catch {
            setError(gt`Could not update SSH profiles.`);
            return;
          }
          await draft.clear(target);
          closeForm();
          return;
        }
        const previous = targets.has(id) ? await readSshCredentials(target) : null;
        targets.set(id, target);
        if (
          previous?.keyRef !== key.keyRef ||
          previous.bastion?.keyRef !== (useBastion ? bastionKey?.keyRef : undefined)
        ) {
          await writeSshCredentials(target, {
            keyRef: key.keyRef,
            hostKey: null,
            bearerToken: null,
            ...(useBastion && bastionKey !== null
              ? { bastion: { keyRef: bastionKey.keyRef, hostKey: null } }
              : {}),
          });
        }
        if (!navigation.isFocused()) return;
        const result = await connectSsh({
          target,
          ...(label.trim() ? { label: label.trim() } : {}),
          ...(expectedEnvironmentId === undefined ? {} : { expectedEnvironmentId }),
        });
        if (AsyncResult.isFailure(result)) throw Cause.squash(result.cause);
        if (profile) {
          try {
            await saved.remove(profile.id);
          } catch {
            Dialog.alert(gt`Could not update SSH profiles.`);
          }
        }
        await draft.clear(target, true);
        closeForm();
      } catch (cause) {
        setError(sshErrorMessage(cause, m));
      }
    });

  return (
    <SettingsScreen title={gt`Connect over SSH`}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 20, paddingBottom: 40 }}
      >
        {!isSshSupported() ? (
          <AppText>
            <T>SSH connections require an Android build with SSH support.</T>
          </AppText>
        ) : (
          <View collapsable={false} className="gap-4">
            <AppText>
              <T>Connect to a running T3 Code server using an SSH key.</T>
            </AppText>
            <ConnectionFormField
              label={gt`Host`}
              placeholder="user@server.example:22"
              value={host}
              onChangeText={(host) => update({ host })}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
            />
            <AppText className="text-sm text-foreground-muted">
              <T>A username or port in Host overrides the fields below.</T>
            </AppText>
            <ConnectionFormField
              label={gt`Username`}
              placeholder="user"
              value={username}
              onChangeText={(username) => update({ username })}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
            />
            <ConnectionFormField
              label={gt`Port`}
              value={port}
              onChangeText={(port) => update({ port })}
              keyboardType="number-pad"
              editable={!busy}
            />
            <ConnectionFormField
              label={gt`Label (optional)`}
              placeholder={gt`My server`}
              value={label}
              onChangeText={(label) => update({ label })}
              editable={!busy}
            />
            <AppText>
              <T>Target SSH key</T>
            </AppText>
            <SshKeyPicker
              keyInfo={key}
              busy={busy}
              onChoose={(action) => chooseKey("target", action)}
              onError={setError}
            />
            <Button
              label={useBastion ? gt`Remove bastion` : gt`Use bastion`}
              disabled={busy}
              onPress={() => update({ useBastion: !useBastion })}
            />
            {useBastion ? (
              <View className="gap-4">
                <AppText>
                  <T>Bastion</T>
                </AppText>
                <ConnectionFormField
                  label={gt`Bastion host`}
                  placeholder="user@bastion.example:22"
                  value={bastionHost}
                  onChangeText={(bastionHost) => update({ bastionHost })}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!busy}
                />
                <ConnectionFormField
                  label={gt`Bastion username`}
                  value={bastionUsername}
                  onChangeText={(bastionUsername) => update({ bastionUsername })}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!busy}
                />
                <ConnectionFormField
                  label={gt`Bastion port`}
                  value={bastionPort}
                  onChangeText={(bastionPort) => update({ bastionPort })}
                  keyboardType="number-pad"
                  editable={!busy}
                />
                <AppText>
                  <T>
                    The target host is reached from the bastion. For a reverse tunnel, use its
                    assigned loopback address and port.
                  </T>
                </AppText>
                <AppText>
                  <T>Bastion SSH key</T>
                </AppText>
                <SshKeyPicker
                  keyInfo={bastionKey}
                  busy={busy}
                  onChoose={(action) => chooseKey("bastion", action)}
                  onError={setError}
                />
                {bastionKey === null && key !== null ? (
                  <Button
                    label={gt`Use target key for bastion`}
                    disabled={busy}
                    onPress={() => void chooseKey("bastion", async () => key)}
                  />
                ) : null}
              </View>
            ) : null}
            <AppText accessibilityLiveRegion="polite" className="text-danger-foreground">
              {error}
            </AppText>
            {error ? (
              <Button
                label={diagnosticsCopied ? gt`Copied diagnostics` : gt`Copy diagnostics`}
                fullWidth
                onPress={() => {
                  const diagnostics =
                    attemptedTarget === null ? "" : sshDiagnosticsText(attemptedTarget);
                  void Clipboard.setStringAsync(
                    diagnostics || "SSH configuration failed before connecting.",
                  )
                    .then(() => setDiagnosticsCopied(true))
                    .catch(() => setError(gt`Could not copy diagnostics. Try again.`));
                }}
              />
            ) : null}
            <Button
              label={gt`Connect`}
              tone="primary"
              loading={busy}
              disabled={key === null || (useBastion && bastionKey === null)}
              fullWidth
              onPress={() => void submit("connect")}
            />
            <Button
              label={profile ? gt`Save changes` : gt`Save without connecting`}
              fullWidth
              disabled={busy || key === null || (useBastion && bastionKey === null)}
              onPress={() => void submit("save")}
            />
            <Button
              label={profile ? gt`Delete SSH profile` : gt`Discard changes`}
              tone="text"
              disabled={busy}
              fullWidth
              onPress={discard}
            />
          </View>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
