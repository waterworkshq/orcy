import childProcess from "node:child_process";
import dns from "node:dns";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

// Resolve the synthetic remote hostname on loopback, without consulting DNS.
const lookup = dns.lookup;
dns.lookup = (hostname, ...args) => {
  if (hostname !== "orcy-daemon.test" && hostname !== "localhost") {
    throw new Error("Unexpected hostname in standalone daemon transport fixture");
  }
  return lookup("127.0.0.1", ...args);
};

const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  const child = spawn(command, args, options);
  if (options?.detached && child.pid) {
    writeFileSync(process.env.ORCY_TEST_DETACHED_PID, String(child.pid));
  }
  return child;
};
syncBuiltinESMExports();
