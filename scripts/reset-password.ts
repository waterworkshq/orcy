import { emitKeypressEvents } from 'node:readline';

const MAX_PASSWORD_LENGTH = 1024;
const MAX_UTF16_UNITS = MAX_PASSWORD_LENGTH * 2 + 1;
const PASSWORD_REQUIRED = 'New password is required.';
const PASSWORD_TOO_SHORT = 'New password must be at least 4 characters.';
const PASSWORD_TOO_LONG = `New password is too long (maximum ${MAX_PASSWORD_LENGTH} characters).`;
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

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function readLineFromStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;

    const cleanup = (): void => {
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      try {
        process.stdin.pause();
      } catch {
        // Ignore cleanup errors so settlement still runs.
      }
      try {
        process.stdin.destroy();
      } catch {
        // Ignore cleanup errors so settlement still runs.
      }
    };

    const settle = (error: Error | null, line?: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(line ?? '');
    };

    const onData = (chunk: string): void => {
      if (settled) return;
      const newlineIndex = chunk.indexOf('\n');
      if (newlineIndex === -1) {
        const combined = buffer + chunk;
        if (combined.length > MAX_UTF16_UNITS) {
          settle(new Error(PASSWORD_TOO_LONG));
          return;
        }
        const body = combined.endsWith('\r') ? combined.slice(0, -1) : combined;
        if (codePointLength(body) > MAX_PASSWORD_LENGTH) {
          settle(new Error(PASSWORD_TOO_LONG));
          return;
        }
        buffer = combined;
        return;
      }
      if (buffer.length + newlineIndex > MAX_UTF16_UNITS) {
        settle(new Error(PASSWORD_TOO_LONG));
        return;
      }
      const line = (buffer + chunk.slice(0, newlineIndex)).replace(/\r$/, '');
      if (codePointLength(line) > MAX_PASSWORD_LENGTH) {
        settle(new Error(PASSWORD_TOO_LONG));
        return;
      }
      settle(null, line);
    };

    const onEnd = (): void => {
      if (settled) return;
      const line = buffer.replace(/\r$/, '');
      if (codePointLength(line) > MAX_PASSWORD_LENGTH) {
        settle(new Error(PASSWORD_TOO_LONG));
      } else if (line.length > 0) {
        settle(null, line);
      } else {
        settle(new Error(PASSWORD_REQUIRED));
      }
    };

    const onError = (): void => settle(new Error(PASSWORD_REQUIRED));

    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onError);
    process.stdin.resume();
  });
}

function isPrintableKeyText(str: string): boolean {
  return [...str].every((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code >= 0x20 && (code < 0x7f || code > 0x9f);
  });
}

function safely(action: () => void): void {
  try {
    action();
  } catch {
    // Ignore cleanup errors so settlement still runs.
  }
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
      try {
        safely(() => input.removeListener('keypress', onKeypress));
        safely(() => input.removeListener('end', onEnd));
        safely(() => process.removeListener('SIGINT', onSignal));
        safely(() => process.removeListener('SIGTERM', onSignal));
        safely(() => output.write('\n'));
        safely(() => input.setRawMode(wasRaw));
        safely(() => input.pause());
      } finally {
        if (error) reject(error);
        else resolve(secret ?? '');
      }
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
        value = Array.from(value).slice(0, -1).join('');
        return;
      }
      if (str && !key?.ctrl && !key?.meta && !str.startsWith('\x1b') && isPrintableKeyText(str)) {
        if (codePointLength(value) + codePointLength(str) > MAX_PASSWORD_LENGTH) {
          finish(new Error(PASSWORD_TOO_LONG));
          return;
        }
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
  const { initDb, getDb } = await import('../packages/api/src/db/index.js');
  const { resetPassword } = await import('../packages/api/src/lib/reset-password.js');
  await initDb();
  const db = getDb();
  const message = await resetPassword(parsed.username, password, db);
  console.log(message);
})().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('Error:', message);
  process.exitCode = 1;
});
