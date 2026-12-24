import { createInterface, emitKeypressEvents } from 'node:readline';
import { initDb, getDb } from '../packages/api/src/db/index.js';
import { resetPassword } from '../packages/api/src/lib/reset-password.js';

const PASSWORD_REQUIRED = 'New password is required.';
const PASSWORD_TOO_SHORT = 'New password must be at least 4 characters.';
const POSITIONAL_REFUSAL =
  'Passwords must not be passed as command arguments. Pass only the username and supply the password via the interactive prompt or --password-stdin.';
const NO_TTY =
  'No terminal is available for a hidden password prompt. Run the command in an interactive terminal, or pass --password-stdin and write the new password as one line on standard input.';
const UNKNOWN_OPTION =
  'Unknown option. Pass only the username plus --password-stdin or use the interactive prompt.';

interface ParsedArgs {
  username: string | undefined;
  passwordStdin: boolean;
}

function parseArgs(args: string[]): ParsedArgs {
  let passwordStdin = false;
  const positionals: string[] = [];

  for (const arg of args) {
    if (arg === '--') continue;
    if (arg === '--password-stdin') {
      passwordStdin = true;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(UNKNOWN_OPTION);
    }
    positionals.push(arg);
  }

  if (positionals.length >= 2) {
    throw new Error(POSITIONAL_REFUSAL);
  }

  return { username: positionals[0], passwordStdin };
}

function readLineFromStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, terminal: false });
    let settled = false;

    rl.once('line', (line) => {
      if (settled) return;
      settled = true;
      rl.close();
      process.stdin.pause();
      process.stdin.destroy();
      resolve(line.replace(/\r$/, ''));
    });

    rl.once('close', () => {
      if (settled) return;
      settled = true;
      rl.close();
      process.stdin.pause();
      reject(new Error(PASSWORD_REQUIRED));
    });
  });
}

function promptHiddenPassword(): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin as typeof process.stdin & {
      isRaw?: boolean;
      setRawMode: (mode: boolean) => void;
    };
    const output = process.stderr;
    const wasRaw = Boolean(input.isRaw);
    let settled = false;
    let value = '';

    emitKeypressEvents(input);

    const finish = (error: Error | null, secret?: string): void => {
      if (settled) return;
      settled = true;
      input.removeListener('keypress', onKeypress);
      input.removeListener('end', onEnd);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      output.write('\n');
      try {
        input.setRawMode(wasRaw);
      } finally {
        input.pause();
      }
      if (error) reject(error);
      else resolve(secret ?? '');
    };

    const onKeypress = (str: string, key?: { name?: string; ctrl?: boolean; meta?: boolean }): void => {
      const name = key?.name;
      if ((key?.ctrl && name === 'c') || str === '\x03') {
        finish(new Error(PASSWORD_REQUIRED));
        return;
      }
      if (name === 'return' || name === 'enter') {
        finish(null, value);
        return;
      }
      if (key?.ctrl && name === 'd') {
        finish(new Error(PASSWORD_REQUIRED));
        return;
      }
      if (name === 'backspace') {
        value = value.slice(0, -1);
        return;
      }
      if (str && !key?.ctrl && !key?.meta && !str.startsWith('\x1b') && ![...str].some((ch) => ch < ' ' || ch === '\x7f')) {
        value += str;
      }
    };

    const onEnd = (): void => finish(new Error(PASSWORD_REQUIRED));
    const onSignal = (): void => finish(new Error(PASSWORD_REQUIRED));

    input.on('keypress', onKeypress);
    input.once('end', onEnd);
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    input.setRawMode(true);
    output.write('New password: ');
    input.resume();
  });
}

async function admitPassword(parsed: ParsedArgs): Promise<string> {
  let password: string;
  if (parsed.passwordStdin && !process.stdin.isTTY) {
    password = await readLineFromStdin();
  } else if (process.stdin.isTTY) {
    password = await promptHiddenPassword();
  } else {
    throw new Error(NO_TTY);
  }

  if (password.length === 0) {
    throw new Error(PASSWORD_REQUIRED);
  }
  if (password.length < 4) {
    throw new Error(PASSWORD_TOO_SHORT);
  }
  return password;
}

(async () => {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.username) {
    throw new Error('Username is required.');
  }
  const password = await admitPassword(parsed);
  await initDb();
  const db = getDb();
  const message = await resetPassword(parsed.username, password, db);
  console.log(message);
})().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('Error:', message);
  process.exitCode = 1;
});
