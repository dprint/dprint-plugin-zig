/**
 * Checks for a new stable Zig release. When there is one, it downloads that Zig,
 * bumps the version and runs the checks with it, but doesn't commit anything.
 * It's run locally by the daily maintenance automation, which does any fixing,
 * the review, the PR and the release itself.
 *
 * The formatter is part of Zig's std, so updating means building the plugin with
 * the new Zig. The version is the `minimum_zig_version` in build.zig.zon, which
 * build.zig requires exactly and CI's setup-zig installs.
 */
import { $, semver } from "automation";

const rootDirPath = $.path(import.meta.dirname!).parentOrThrow();
const manifestPath = rootDirPath.join("build.zig.zon");
const zigLicensePath = rootDirPath.join("third_party/zig/LICENSE");
const minimumZigVersionRe = /^(\s*\.minimum_zig_version = ")([^"]+)(",)$/m;

interface ZigRelease {
  src: ZigTarball;
  [target: string]: unknown;
}

interface ZigTarball {
  tarball: string;
  shasum: string;
}

if (import.meta.main) {
  await main();
}

async function main() {
  const currentVersion = getZigVersion();

  $.logStep("Getting latest version...");
  const releases = await $.request("https://ziglang.org/download/index.json")
    .json<Record<string, ZigRelease>>();
  const latestVersion = getLatestStableVersion(releases);
  if (semver.compare(semver.parse(currentVersion), semver.parse(latestVersion)) >= 0) {
    $.log("No new update found. Exiting.");
    Deno.exit(0);
  }

  $.log(`Found new version: ${currentVersion} -> ${latestVersion}`);
  const isPatchBump = semver.parse(currentVersion).major === semver.parse(latestVersion).major
    && semver.parse(currentVersion).minor === semver.parse(latestVersion).minor;

  $.logStep(`Installing Zig ${latestVersion}...`);
  const zigDirPath = await installZig(releases[latestVersion], latestVersion);

  $.logStep("Updating build.zig.zon...");
  setZigVersion(latestVersion);
  // the plugin's license text includes zig's license, since its std is compiled in
  zigLicensePath.writeTextSync(zigDirPath.join("LICENSE").readTextSync());

  // fixing a failure, reviewing a minor bump, and the commit, PR and release
  // are done by the maintenance automation that runs this script.
  $.logStep("Running checks (zig build test + wasm build)...");
  const pathSeparator = Deno.build.os === "windows" ? ";" : ":";
  const env = { PATH: `${zigDirPath}${pathSeparator}${Deno.env.get("PATH")}` };
  const checks = await runChecks(env);
  const summary = `Updated Zig ${currentVersion} -> ${latestVersion} (${isPatchBump ? "patch" : "minor"}).`;
  $.log(`Zig ${latestVersion} is in ${zigDirPath} (source: ${releases[latestVersion].src.tarball}).`);
  if (!checks.passed) {
    $.log(checks.output);
    $.logError(`${summary} Checks failed.`);
    Deno.exit(1);
  }
  $.log(`${summary} Checks passed.`);
}

/** Gets the newest Zig release that isn't a development build. */
function getLatestStableVersion(releases: Record<string, ZigRelease>) {
  const versions = Object.keys(releases)
    .map((key) => semver.tryParse(key))
    .filter((version) => version != null && version.prerelease?.length === 0)
    .sort((a, b) => semver.compare(b!, a!));
  if (versions.length === 0) {
    throw new Error("Could not find a stable Zig release in https://ziglang.org/download/index.json.");
  }
  const version = semver.format(versions[0]!);
  $.logLight("Latest Zig version:", version);
  return version;
}

/** Downloads and extracts the Zig release for this machine, returning its directory. */
async function installZig(release: ZigRelease, version: string) {
  const os = Deno.build.os === "darwin" ? "macos" : Deno.build.os;
  const tarball = release[`${Deno.build.arch}-${os}`] as ZigTarball | undefined;
  if (tarball == null) {
    throw new Error(`Zig ${version} has no release for ${Deno.build.arch}-${os}.`);
  }

  // extracted into an empty directory of its own
  const tempDirPath = $.path(await Deno.makeTempDir({ prefix: "zig-" }));
  const archivePath = tempDirPath.join(tarball.tarball.split("/").pop()!);
  await $.request(tarball.tarball).showProgress().pipeToPath(archivePath);
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(archivePath.readBytesSync()));
  const shasum = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (shasum !== tarball.shasum) {
    throw new Error(`Checksum mismatch for ${tarball.tarball}. Expected ${tarball.shasum}, but got ${shasum}.`);
  }

  const extractDirPath = tempDirPath.join("extracted");
  extractDirPath.mkdirSync();
  if (archivePath.toString().endsWith(".zip")) {
    await $`unzip -q ${archivePath} -d ${extractDirPath}`;
  } else {
    await $`tar -xJf ${archivePath} -C ${extractDirPath}`;
  }
  const zigDirPath = Array.from(extractDirPath.readDirSync())[0].path;
  $.logLight(`Installed Zig ${version} to`, zigDirPath.toString());
  return zigDirPath;
}

// the spec tests compare the plugin's output to the new Zig's `zig fmt`.
// `inheritPiped` + `captureCombined` streams the output live while also
// capturing it, so a failure can be printed again with the summary.
async function runChecks(env: Record<string, string>): Promise<{ passed: boolean; output: string }> {
  const results = [];
  for (const command of checkCommands(env)) {
    results.push(await capture(command()));
  }
  const failures = results.filter((r) => r.code !== 0);
  return {
    passed: failures.length === 0,
    output: failures.map((r) => r.combined).join("\n\n"),
  };
}

function capture(command: ReturnType<typeof $>) {
  return command
    .stdout("inheritPiped")
    .stderr("inheritPiped")
    .captureCombined()
    .noThrow();
}

// a function (not a top-level const) so it is hoisted -- `runChecks` is called
// from `main` before a const declared here would be initialized.
function checkCommands(env: Record<string, string>) {
  return [
    () => $`zig build test --summary all`.cwd(rootDirPath).env(env),
    () => $`zig build`.cwd(rootDirPath).env(env),
  ];
}

function getZigVersion() {
  const version = manifestPath.readTextSync().match(minimumZigVersionRe)?.[2];
  if (version == null) {
    throw new Error("Could not find the minimum_zig_version in build.zig.zon.");
  }
  $.logLight("Found Zig version in build.zig.zon:", version);
  return version;
}

function setZigVersion(version: string) {
  const text = manifestPath.readTextSync();
  manifestPath.writeTextSync(text.replace(minimumZigVersionRe, `$1${version}$3`));
}
