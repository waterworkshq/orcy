import fs from "node:fs";
import path from "node:path";

/**
 * Serialize journal users for one home. This sits outside .orcy so taking
 * the lock can't suppress legacy migration. Bootstrap holds its own staging
 * lock and its installer child acquires this lock like any other CLI run.
 */
export async function withInstallTransaction<T>(home: string, work: () => Promise<T>): Promise<T> {
  const lockPath = path.join(home, ".orcy-install.lock");
  let owner: number;
  try {
    owner = fs.openSync(lockPath, "wx", 0o600);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Another Orcy installer transaction may be in progress. Lock: ${lockPath}\n` +
          "Remove an interrupted transaction's lock only after verifying that its installer and any child processes have stopped. Then retry.",
        { cause },
      );
    }
    throw new Error(`Cannot acquire the Orcy installer transaction lock at ${lockPath}.`, { cause });
  }

  let result: T;
  try {
    // Informational only. A missing marker or reused PID is never permission
    // to take over a lock left by an interrupted process.
    fs.writeFileSync(owner, `${process.pid}\n`);
    result = await work();
  } catch (failure) {
    try {
      releaseLock(lockPath, owner);
    } catch (cleanup) {
      throw new AggregateError([failure, cleanup], "Installer transaction and lock cleanup both failed.", {
        cause: cleanup,
      });
    }
    throw failure;
  }
  releaseLock(lockPath, owner);
  return result;
}

function releaseLock(lockPath: string, owner: number): void {
  try {
    const acquired = fs.fstatSync(owner);
    const current = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!current || acquired.dev !== current.dev || acquired.ino !== current.ino) {
      throw new Error(`Orcy installer transaction lock changed during the operation: ${lockPath}`);
    }
    fs.unlinkSync(lockPath);
  } finally {
    fs.closeSync(owner);
  }
}
