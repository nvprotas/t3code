import { registerRootComponent } from "expo";
import { createElement, useEffect, useState, type ComponentType } from "react";
import { AppRegistry, LogBox } from "react-native";

import { installGlobalErrorCapture, startupFailure, withStartupGuard } from "./src/startupGuard";

let loadedApp: ComponentType | null = null;

async function loadApp(): Promise<ComponentType> {
  try {
    require("./src/features/development/render-counter-entry");
    require("./src/features/development/behavior-probe-entry");
    // Crash reporting loads preferences, which can load GT and capture Hermes's Intl constructors.
    require("./src/i18n/intl-polyfills");
    require("./src/features/files/text-decoder-polyfill");
    require("./src/features/observability/observe");
    installGlobalErrorCapture();
    const { waitForEarlyStartup } = require("./src/startup") as typeof import("./src/startup");
    const { sshNative } =
      require("./src/connection/ssh/native") as typeof import("./src/connection/ssh/native");

    // Android can start the headless service before the UI finishes loading.
    AppRegistry.registerHeadlessTask(
      "T3SshConnection",
      () =>
        ({ leaseId }: { leaseId: string }) =>
          sshNative?.waitForBackgroundSession(leaseId) ?? Promise.resolve(),
    );

    if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
      LogBox.ignoreAllLogs();
    }

    await waitForEarlyStartup();
    require("react-native-gesture-handler");
    const { featureFlags } =
      require("react-native-screens") as typeof import("react-native-screens");
    // Enables iOS FormSheet sizing for nested native stacks in non-fitToContents sheets.
    featureFlags.experiment.synchronousScreenUpdatesEnabled = true;
    const App = (require("./src/App") as typeof import("./src/App")).default;
    loadedApp = withStartupGuard(App);
  } catch (error) {
    loadedApp = startupFailure(error);
  }
  return loadedApp;
}

const loadAppPromise = loadApp();

function LaunchRoot() {
  const [App, setApp] = useState<ComponentType | null>(() => loadedApp);
  useEffect(() => {
    if (App !== null) return;
    let active = true;
    void loadAppPromise.then((resolved) => {
      if (active) setApp(() => resolved);
    });
    return () => {
      active = false;
    };
  }, [App]);
  return App === null ? null : createElement(App);
}

registerRootComponent(LaunchRoot);
