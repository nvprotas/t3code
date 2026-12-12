// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Stream the DMG with a native AbortSignal and stage it outside the Effect runtime.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { compareSemverVersions } from "@t3tools/shared/semver";

const exec = promisify(execFile);
const repo = "nvprotas/t3code";
const releases = `https://github.com/${repo}/releases/download`;
const forkVersion = /^\d+\.\d+\.\d+-fork\.\d+$/u;
const bundleName = "T3 Code (Beta).app";

export function usesForkMacUpdates(env: {
  platform: string;
  processArch: string;
  appVersion: string;
  isPackaged: boolean;
  isDevelopment: boolean;
}) {
  return (
    env.platform === "darwin" &&
    env.processArch === "arm64" &&
    env.isPackaged &&
    !env.isDevelopment &&
    forkVersion.test(env.appVersion)
  );
}

interface ForkRelease {
  version: string;
  releaseNotes: string;
  releaseDate: string;
  url: string;
  digest: string;
  size: number;
}

export function selectForkRelease(input: unknown, current: string): ForkRelease | undefined {
  if (!Array.isArray(input)) throw new Error("Invalid GitHub releases response.");
  let best: ForkRelease | undefined;
  for (const release of input) {
    if (release?.draft !== false || typeof release.tag_name !== "string") continue;
    const version = release.tag_name.slice(1);
    if (
      !release.tag_name.startsWith("v") ||
      !forkVersion.test(version) ||
      compareSemverVersions(version, best?.version ?? current) <= 0
    )
      continue;
    const name = `T3-Code-${version}-macos-arm64.dmg`;
    const url = `${releases}/v${version}/${name}`;
    if (!Array.isArray(release.assets)) continue;
    const asset = release.assets.find((item: { name?: string }) => item?.name === name);
    if (
      asset?.browser_download_url !== url ||
      asset.state !== "uploaded" ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 ||
      typeof asset.digest !== "string" ||
      !/^sha256:[a-f0-9]{64}$/u.test(asset.digest)
    )
      continue;
    best = {
      version,
      url,
      size: asset.size,
      digest: asset.digest,
      releaseNotes: typeof release.body === "string" ? release.body : "",
      releaseDate: release.published_at,
    };
  }
  return best;
}

export async function checkForkRelease(current: string, signal: AbortSignal) {
  // GitHub's /latest excludes the fork's prereleases.
  const response = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100`, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) throw new Error(`GitHub release check failed (${response.status}).`);
  return selectForkRelease(await response.json(), current);
}

export async function downloadForkDmg(
  release: ForkRelease,
  signal: AbortSignal,
  progress: (percent: number) => void,
) {
  const response = await fetch(release.url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]),
  });
  if (!response.ok || !response.body) throw new Error(`DMG download failed (${response.status}).`);
  const dir = await mkdtemp(join(tmpdir(), "t3-fork-download-"));
  const file = join(dir, "update.dmg");
  try {
    const handle = await open(file, "wx", 0o600);
    const hash = createHash("sha256");
    let bytes = 0;
    let last = -1;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > release.size) {
          await reader.cancel();
          throw new Error("DMG exceeds the published size.");
        }
        hash.update(value);
        await handle.writeFile(value);
        const percent = Math.floor((bytes * 100) / release.size);
        if (percent !== last) {
          last = percent;
          progress(percent);
        }
      }
    } finally {
      await handle.close();
    }
    if (bytes !== release.size || `sha256:${hash.digest("hex")}` !== release.digest)
      throw new Error("The DMG does not match the GitHub release.");
    return { ...release, downloadedFile: file };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

// All paths are positional arguments. Keep the previous application until Launch Services
// accepts the replacement. Never request elevation or write into the user's T3 data.
export const replaceAfterExit = `
set -eu
pid=$1 app=$2 stage=$3 launcher=$4
for ((i=0; i<120; i++)); do
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  sleep 1
done
if kill -0 "$pid" 2>/dev/null; then exit 1; fi
cd /
/bin/mv "$app" "$stage/previous.app" || { "$launcher" "$app"; exit 1; }
if /bin/mv "$stage/new.app" "$app"; then
  if "$launcher" "$app"; then
    /bin/rm -rf "$stage"
    exit 0
  fi
  /bin/mv "$app" "$stage/new.app"
fi
/bin/mv "$stage/previous.app" "$app"
"$launcher" "$app"
exit 1
`;

export async function stageForkDmg(app: string, update: ForkRelease & { downloadedFile: string }) {
  if (!app.endsWith(".app") || app.startsWith("/Volumes/") || app.includes("/AppTranslocation/"))
    throw new Error("Move T3 Code to a writable Applications folder before updating.");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(update.downloadedFile)) hash.update(chunk);
  if (`sha256:${hash.digest("hex")}` !== update.digest)
    throw new Error("The downloaded DMG changed.");
  const stage = await mkdtemp(join(dirname(app), ".t3-fork-install-"));
  const mount = join(stage, "image");
  const next = join(stage, "new.app");
  let mounted = false;
  try {
    await exec("/usr/bin/hdiutil", [
      "attach",
      "-readonly",
      "-nobrowse",
      "-mountpoint",
      mount,
      update.downloadedFile,
    ]);
    mounted = true;
    try {
      await exec("/usr/bin/ditto", [join(mount, bundleName), next]);
    } finally {
      await exec("/usr/bin/hdiutil", ["detach", mount, "-force"]);
      mounted = false;
    }
    const value = async (key: string) =>
      (
        await exec("/usr/bin/plutil", ["-extract", key, "raw", join(next, "Contents/Info.plist")])
      ).stdout.trim();
    const executable = await value("CFBundleExecutable");
    if (
      (await value("CFBundleIdentifier")) !== "com.t3tools.t3code" ||
      (await value("CFBundleShortVersionString")) !== update.version ||
      !executable ||
      basename(executable) !== executable
    )
      throw new Error("Unexpected T3 Code bundle.");
    await exec("/usr/bin/lipo", [
      join(next, "Contents/MacOS", executable),
      "-verify_arch",
      "arm64",
    ]);
    return stage;
  } catch (error) {
    if (!mounted) await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

export async function cleanForkDownload(item: Awaited<ReturnType<typeof downloadForkDmg>>) {
  await rm(dirname(item.downloadedFile), { recursive: true, force: true }).catch(() => undefined);
}

export async function installForkDmg(
  resources: string,
  update: Awaited<ReturnType<typeof downloadForkDmg>>,
) {
  const app = resolve(resources, "../..");
  const stage = await stageForkDmg(app, update);
  const helper = spawn(
    "/bin/bash",
    ["-c", replaceAfterExit, "t3-update", String(process.pid), app, stage, "/usr/bin/open"],
    {
      cwd: "/",
      detached: true,
      stdio: "ignore",
      env: { PATH: "/usr/bin:/bin" },
    },
  );
  await once(helper, "spawn");
  helper.unref();
}
