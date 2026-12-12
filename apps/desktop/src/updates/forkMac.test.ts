// oxlint-disable effecttsgo/node-builtin-import -- Exercise real filesystem replacements and the same detached shell script used on macOS.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { makeHarness, flushCallbacks } from "./updatesTestHarness.ts";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vi } from "vite-plus/test";
import {
  downloadForkDmg,
  replaceAfterExit,
  selectForkRelease,
  stageForkDmg,
  usesForkMacUpdates,
} from "./forkMac.ts";

const digest = `sha256:${NodeCrypto.createHash("sha256").update("dmg").digest("hex")}`;
function release(version: string) {
  const name = `T3-Code-${version}-macos-arm64.dmg`;
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: true,
    published_at: "2026-12-11T00:00:00Z",
    assets: [
      {
        name,
        digest,
        state: "uploaded",
        size: 3,
        browser_download_url: `https://github.com/nvprotas/t3code/releases/download/v${version}/${name}`,
      },
    ],
  };
}

it("isolates packaged Apple Silicon fork builds and picks the highest usable fork version", () => {
  const env = {
    platform: "darwin",
    processArch: "arm64",
    isPackaged: true,
    isDevelopment: false,
    appVersion: "0.1.15-fork.3",
  };
  expect(usesForkMacUpdates(env)).toBe(true);
  expect(usesForkMacUpdates({ ...env, platform: "linux" })).toBe(false);
  expect(usesForkMacUpdates({ ...env, appVersion: "0.1.15" })).toBe(false);
  expect(usesForkMacUpdates({ ...env, isPackaged: false })).toBe(false);
  const wrong = release("0.1.17-fork.1");
  wrong.assets[0]!.browser_download_url = "https://example.com/other.dmg";
  const invalid = release("0.1.18-fork.1");
  invalid.assets[0]!.digest = "";
  const releases = [
    release("0.1.15-fork.10"),
    release("0.1.15-fork.9"),
    release("0.1.16"),
    release("0.1.16-nightly.1"),
    { ...release("0.1.16-fork.1"), draft: true },
    wrong,
    invalid,
  ];
  expect(selectForkRelease(releases, env.appVersion)?.version).toBe("0.1.15-fork.10");
  expect(selectForkRelease(releases, "0.1.15-fork.10")).toBeUndefined();
});

it("rejects a damaged download", async () => {
  const info = selectForkRelease([release("0.1.15-fork.4")], "0.1.15-fork.3")!;
  vi.stubGlobal("fetch", async () => new Response("bad"));
  try {
    await expect(downloadForkDmg(info, new AbortController().signal, () => {})).rejects.toThrow(
      "does not match",
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "replaces a bundle and restores it if launch fails",
  async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3 test-"));
    const app = NodePath.join(dir, "T3 Code (Beta).app");
    try {
      await NodeFSP.mkdir(app);
      await NodeFSP.writeFile(NodePath.join(app, "version"), "old");
      for (const fail of [true, false]) {
        const stage = await NodeFSP.mkdtemp(NodePath.join(dir, "stage-"));
        await NodeFSP.mkdir(NodePath.join(stage, "new.app"));
        await NodeFSP.writeFile(NodePath.join(stage, "new.app/version"), "new");
        const run = NodeUtil.promisify(NodeChildProcess.execFile)("/bin/bash", [
          "-c",
          replaceAfterExit,
          "test",
          "2147483647",
          app,
          stage,
          fail ? "/usr/bin/false" : "/usr/bin/true",
        ]);
        if (fail) await expect(run).rejects.toThrow();
        else await run;
        expect(await NodeFSP.readFile(NodePath.join(app, "version"), "utf8")).toBe(
          fail ? "old" : "new",
        );
      }
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  },
);

const dmg = process.env.T3_FORK_TEST_DMG;
it.skipIf(!dmg)("stages the real release DMG and verifies the replacement bundle", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-stage-test-"));
  try {
    const version = process.env.T3_FORK_TEST_VERSION!;
    const hash = NodeCrypto.createHash("sha256");
    for await (const chunk of NodeFS.createReadStream(dmg!)) hash.update(chunk);
    const stage = await stageForkDmg(NodePath.join(dir, "T3 Code.app"), {
      version,
      digest: `sha256:${hash.digest("hex")}`,
      downloadedFile: dmg!,
      size: (await NodeFSP.stat(dmg!)).size,
      releaseDate: "",
      releaseNotes: "",
      url: "",
    });
    expect((await NodeFSP.stat(NodePath.join(stage, "new.app/Contents/Info.plist"))).isFile()).toBe(
      true,
    );
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

it.live("checks the fork and downloads through the desktop UI without an Electron feed", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      processArch: "arm64",
      appVersion: "0.1.15-fork.4",
      env: { T3CODE_DESKTOP_MOCK_UPDATES: "false" },
    });
    const next = release("0.1.16-fork.1");
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === "https://api.github.com/repos/nvprotas/t3code/releases?per_page=100")
        return Response.json([next]);
      if (url === next.assets[0]!.browser_download_url) return new Response("dmg");
      throw new Error("Unexpected URL");
    });
    try {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          yield* updates.check("poll");
          yield* flushCallbacks;
          expect((yield* updates.getState).availableVersion).toBe("0.1.16-fork.1");
          yield* updates.download;
          yield* flushCallbacks;
          expect((yield* updates.getState).downloadedVersion).toBe("0.1.16-fork.1");
          expect(harness.checkCount()).toBe(0);
        }),
      ).pipe(Effect.provide(harness.layer));
    } finally {
      vi.unstubAllGlobals();
    }
  }),
);
