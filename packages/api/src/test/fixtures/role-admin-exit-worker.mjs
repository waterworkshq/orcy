import { writeSync } from "node:fs";

const mode = process.argv[2];
if (mode !== "exit-code" && mode !== "exit-signal") {
  throw new Error(`unknown exit mode ${mode}`);
}

process.on("message", (message) => {
  if (message?.type !== "GO") return;
  writeSync(2, "forced worker failure\n");
  if (mode === "exit-signal") process.kill(process.pid, "SIGTERM");
  else process.exit(17);
});

process.send?.({ type: "READY" });
