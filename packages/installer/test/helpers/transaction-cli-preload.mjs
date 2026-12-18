// Control external commands and stop the compiled CLI at a known filesystem
// boundary. All installer code and writes to the disposable home are real.
import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

// Report a version far above any floor, so the update preflight passes on
// whatever Node a runner or developer has (as install.sh's stub does).
Object.defineProperty(process, "version", { value: "v24.9999.999" });

const { HOME, FIXTURE_RELEASE, FIXTURE_PAUSE, FIXTURE_BARRIER, FIXTURE_VANISH_AFTER_CHECK } = process.env;
const journalPath = path.join(HOME, ".orcy", "install-journal.json");

function pauseAt(stage) {
  if (FIXTURE_PAUSE !== stage) return;
  fs.writeFileSync(FIXTURE_BARRIER + ".ready", stage);
  const delay = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 12_000;
  while (!fs.existsSync(FIXTURE_BARRIER + ".resume")) {
    if (Date.now() >= deadline) throw new Error("fixture barrier timed out");
    Atomics.wait(delay, 0, 0, 10);
  }
}

const unlink = fs.unlinkSync;
const exists = fs.existsSync;
let vanished = false;
fs.existsSync = function (file) {
  const present = exists(file);
  if (present && !vanished && FIXTURE_VANISH_AFTER_CHECK && file === FIXTURE_VANISH_AFTER_CHECK) {
    vanished = true;
    unlink(file);
  }
  return present;
};
fs.unlinkSync = function (file) {
  if (file === journalPath) {
    pauseAt("unlink");
    if (FIXTURE_PAUSE === "fail-unlink") throw new Error("fixture interrupted after commit");
  }
  return unlink(file);
};

childProcess.execSync = function (command) {
  const download = command.match(/^curl .* -o "([^"]+)"$/);
  if (download) {
    pauseAt("download");
    fs.writeFileSync(download[1], "fixture archive placeholder");
    return Buffer.alloc(0);
  }
  const extract = command.match(/^tar .* -C "([^"]+)"/);
  if (extract) {
    const root = extract[1];
    fs.writeFileSync(path.join(root, "package.json"), '{"packageManager":"pnpm@10.0.0"}');
    for (const name of ["api", "cli"]) {
      const pkg = path.join(root, "packages", name);
      fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
      fs.writeFileSync(path.join(pkg, "dist", "index.js"), `console.log("${FIXTURE_RELEASE}");\n`);
      fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({
        name: "@orcy/" + name,
        type: "module",
        dependencies: { "fixture-runtime": FIXTURE_RELEASE },
      }));
    }
    return Buffer.alloc(0);
  }
  throw new Error("unexpected fixture command: " + command);
};

childProcess.execFileSync = function (command) {
  if (command === "corepack") return Buffer.alloc(0);
  throw new Error("unexpected fixture command: " + command);
};
globalThis.fetch = async () => { throw new Error("network is unavailable in the fixture"); };
syncBuiltinESMExports();
