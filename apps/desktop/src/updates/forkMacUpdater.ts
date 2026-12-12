import { EventEmitter } from "node:events";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import * as Effect from "effect/Effect";
import * as Updater from "../electron/ElectronUpdater.ts";
import { checkForkRelease, downloadForkDmg, installForkDmg } from "./forkMac.ts";

// Adapt GitHub DMGs to the existing poller, progress UI and controlled backend shutdown.
export function forkMacUpdater(
  base: Updater.ElectronUpdater["Service"],
  current: string,
  resources: string,
): Updater.ElectronUpdater["Service"] {
  const events = new EventEmitter();
  let offer: Awaited<ReturnType<typeof checkForkRelease>>;
  let download: Awaited<ReturnType<typeof downloadForkDmg>> | undefined;
  const channel = "latest";
  const clean = async (item: NonNullable<typeof download>) =>
    rm(dirname(item.downloadedFile), { recursive: true, force: true }).catch(() => undefined);
  return {
    ...base,
    on: (name, listener) => {
      const notify = listener as unknown as (...args: unknown[]) => void;
      return Effect.acquireRelease(
        Effect.sync(() => events.on(name, notify)),
        () =>
          Effect.promise(async () => {
            events.off(name, notify);
            if (name === "update-downloaded" && download) await clean(download);
          }),
      ).pipe(Effect.asVoid);
    },
    checkForUpdates: Effect.tryPromise({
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
        if (previous) await clean(previous);
      },
      catch: (cause) => new Updater.ElectronUpdaterDownloadUpdateError({ channel, cause }),
    }),
    quitAndInstall: (options) =>
      Effect.tryPromise({
        try: async () => {
          if (!download || download.digest !== offer?.digest) {
            throw new Error("The release changed. Check for updates again.");
          }
          const electron = await import("electron");
          await installForkDmg(resources, download);
          await clean(download);
          electron.autoUpdater.emit("before-quit-for-update");
          electron.app.quit();
        },
        catch: (cause) =>
          new Updater.ElectronUpdaterQuitAndInstallError({ ...options, channel, cause }),
      }),
  };
}
