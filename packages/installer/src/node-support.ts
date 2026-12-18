// The Node support contract shared with install.sh's shell preflight, which
// cannot read this file before it downloads the repository. The parity test
// in install-sh-bootstrap.test.ts runs the same versions through both.

const NODE_FLOOR_24 = "24.24.0";
const NODE_FLOOR_26 = "26.15.0";

const SUPPORTS =
  `Orcy supports Node.js 24 (LTS) from ${NODE_FLOOR_24} and 26 (Current) from ${NODE_FLOOR_26}`;

/** The Node version running this process; the one seam tests replace. */
export function runningNodeVersion(): string {
  return process.version;
}

/**
 * The refusal sentence for `version`, or null when it may proceed. Mirrors
 * install.sh: only an exact `v<major>.<minor>.<patch>` parses, and a
 * supported major must reach its floor.
 */
export function nodeVersionRefusal(version: string): string | null {
  if (!version) return `Node.js not found. ${SUPPORTS}: https://nodejs.org`;
  const match = /^v0*([0-9]+)\.0*([0-9]+)\.0*([0-9]+)$/.exec(version);
  const floor =
    match?.[1] === "24" ? NODE_FLOOR_24 : match?.[1] === "26" ? NODE_FLOOR_26 : null;
  if (floor) {
    const [, , minor, patch] = match!;
    const [floorMinor, floorPatch] = floor.split(".").slice(1).map(Number);
    if (Number(minor) > floorMinor || (Number(minor) === floorMinor && Number(patch) >= floorPatch)) {
      return null;
    }
  }
  return `Unsupported Node.js version: ${version}. ${SUPPORTS}.`;
}
