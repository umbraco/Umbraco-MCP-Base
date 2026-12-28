/**
 * Print an Umbraco version to stdout.
 *
 * Used by CI to pin a run to a version (and key its NuGet cache on it)
 * without hardcoding a version string that rots.
 *
 *   npx tsx scripts/resolve-umbraco-version.ts latest          # latest stable — what the new-instance E2E uses by default
 *   npx tsx scripts/resolve-umbraco-version.ts 17              # latest 17.x stable
 *   npx tsx scripts/resolve-umbraco-version.ts 18 --prerelease # latest 18.x incl. prerelease
 */
import { getLatestStableVersion, getLatestVersionForMajor } from "../src/init/nuget-versions.js";

const arg = process.argv[2] ?? "";

let version: string | undefined;
if (arg === "latest") {
  version = await getLatestStableVersion();
  if (!version) {
    console.error("No stable Umbraco version found on NuGet");
    process.exit(1);
  }
} else {
  const major = parseInt(arg, 10);
  if (Number.isNaN(major)) {
    console.error("Usage: resolve-umbraco-version.ts <latest | major> [--prerelease]");
    process.exit(2);
  }

  const includePrerelease = process.argv.includes("--prerelease");

  version = await getLatestVersionForMajor(major, { includePrerelease });
  if (!version) {
    console.error(
      `No Umbraco ${major}.x version found on NuGet (includePrerelease=${includePrerelease})`,
    );
    process.exit(1);
  }
}

process.stdout.write(version);
