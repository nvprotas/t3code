import * as NodeEvents from "node:events";
import * as Effect from "effect/Effect";
import * as Updater from "../electron/ElectronUpdater.ts";
import { cleanForkDownload, checkForkRelease, downloadForkDmg, installForkDmg } from "./forkMac.ts";

// Adapt GitHub DMGs to the existing poller, progress UI and controlled backend shutdown.
export function forkMacUpdater(
  base: Updater.ElectronUpdater["Service"],
  current: string,
  resources: string,
): Updater.ElectronUpdater["Service"] {
  const events = new NodeEvents.EventEmitter();
  let offer: Awaited<ReturnType<typeof checkForkRelease>>;
  let download: Awaited<ReturnType<typeof downloadForkDmg>> | undefined;
  const channel = "latest";
  return {
    ...base,
    on: (name, listener) => {
      const notify = listener as unknown as (...args: unknown[]) => void;
      return Effect.acquireRelease(
        Effect.sync(() => events.on(name, notify)),
        () =>
          Effect.promise(async () => {
            events.off(name, notify);
            if (name === "update-downloaded" && download) await cleanForkDownload(download);
          }),
      ).pipe(Effect.asVoid);
    },
    checkForUpdates: () =>
      Effect.tryPromise({
        try: async (signal) => {
          events.emit("checking-for-update");
          offer = await checkForkRelease(current, signal);
          if (offer) events.emit("update-available", offer);
          else events.emit("update-not-available");
        },
        catch: (cause) => new Updater.ElectronUpdaterCheckForUpdatesError({ channel, cause }),
      }),
    downloadUpdate: Effect.tryPromise({
      try: async (signal) => {
        if (!offer) throw new Error("Check for a fork update first.");
        const previous = download;
        download = await downloadForkDmg(offer, signal, (percent) =>
          events.emit("download-progress", { percent }),
        );
        events.emit("update-downloaded", download);
        if (previous) await cleanForkDownload(previous);
      },
      catch: (cause) => new Updater.ElectronUpdaterDownloadUpdateError({ channel, cause }),
    }),
    // The fork stages a DMG in quitAndInstall. Electron prepares only its own ZIP feed.
    prepareInstall: Effect.void,
    quitAndInstall: (options) =>
      Effect.tryPromise({
        try: async () => {
          if (!download || download.digest !== offer?.digest) {
            throw new Error("The release changed. Check for updates again.");
          }
          const electron = await import("electron");
          await installForkDmg(resources, download);
          await cleanForkDownload(download);
          electron.autoUpdater.emit("before-quit-for-update");
          electron.app.quit();
        },
        catch: (cause) =>
          new Updater.ElectronUpdaterQuitAndInstallError({ ...options, channel, cause }),
      }),
  };
}
