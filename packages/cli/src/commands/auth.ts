import type { Command } from "commander";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { withErrorHandling } from "../error-handler.js";
import { signIn, signOut } from "../human-session.js";

async function readPassword(fromStdin: boolean): Promise<string> {
  const terminal = process.stdin.isTTY === true;
  if (!fromStdin && !terminal) {
    throw new Error("Use a terminal or provide one password line on stdin with --password-stdin.");
  }
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const reader = createInterface({ input: process.stdin, output: silent, terminal });
  try {
    if (terminal) process.stderr.write("Password: ");
    for await (const line of reader) return line;
    return "";
  } finally {
    reader.close();
    if (terminal) process.stderr.write("\n");
  }
}

export function registerAuthCommands(program: Command): void {
  const auth = program.command("auth").description("Manage human CLI sessions for the configured Orcy API");

  auth.command("login")
    .description("Sign in as a human using your Orcy username and password")
    .argument("<username>", "Orcy username")
    .option("--password-stdin", "Read one password line from stdin")
    .action(withErrorHandling(async (username: string, options: { passwordStdin?: boolean }) => {
      const password = await readPassword(options.passwordStdin === true);
      if (!password) throw new Error("A password is required.");
      await signIn(username, password);
      console.log("Signed in. Pass --as <username> to an operator command.");
    }));

  auth.command("logout")
    .description("Remove the local human session for this API and username")
    .argument("<username>", "Orcy username")
    .action(withErrorHandling(async (username: string) => {
      signOut(username);
      console.log("Signed out locally. Other copies of the token expire on the server at their original expiry.");
    }));
}
