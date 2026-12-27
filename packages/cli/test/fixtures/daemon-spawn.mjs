import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs';
// The launcher owns one 15 s startup deadline. With ORCY_TEST_DEADLINE_BARRIER
// set, that deadline fires as soon as the named file exists, and otherwise at
// the shipped time, so a case proves one transition at a barrier the child has
// reached instead of waiting out the shipped duration. A deadline the barrier
// releases rewrites the file to "released", so a case can tell that from the clock.
if (process.env.ORCY_TEST_DEADLINE_BARRIER && process.env.ORCY_DAEMON_DETACHED_START !== '1') {
  const barrier = process.env.ORCY_TEST_DEADLINE_BARRIER;
  const schedule = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms !== 15_000) return schedule(fn, ms, ...rest);
    const expires = Date.now() + ms;
    // clearTimeout() also stops this handle, so the launcher's cleanup is unchanged.
    const poll = setInterval(() => {
      const reached = fs.existsSync(barrier);
      if (!reached && Date.now() < expires) return;
      clearInterval(poll);
      if (reached) fs.writeFileSync(barrier, 'released');
      fn();
    }, 5);
    return poll;
  };
}
// Each fault that parks the child releases the deadline once it has parked.
const reachedBarrier = () => { if (process.env.ORCY_TEST_DEADLINE_BARRIER) fs.writeFileSync(process.env.ORCY_TEST_DEADLINE_BARRIER, ''); };
if (process.env.ORCY_TEST_FAIL_CANDIDATE_UNLINK) {
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (...args) => {
    if (String(args[0]).includes('/daemon.start.lock.')) {
      const error = new Error('synthetic candidate unlink failure');
      error.code = 'EACCES';
      throw error;
    }
    return unlink(...args);
  };
}
if (process.env.ORCY_TEST_DELAY_LOCK && process.env.ORCY_DAEMON_DETACHED_START === '1') {
  const link = fs.linkSync;
  const mkdir = fs.mkdirSync;
  fs.mkdirSync = (...args) => {
    const result = mkdir(...args);
    if (String(args[0]).endsWith('/daemon.start.lock')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
    return result;
  };
  fs.linkSync = (...args) => {
    const result = link(...args);
    reachedBarrier();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
    return result;
  };
}
if (process.env.ORCY_TEST_DELAY_RESERVED && process.send) {
  const send = process.send.bind(process);
  process.send = (message, ...args) => {
    if (message === 'orcy-daemon-reserved') {
      reachedBarrier();
      setTimeout(() => send(message, ...args), 16000);
      return true;
    }
    return send(message, ...args);
  };
}
const original = childProcess.spawn;
if (process.env.ORCY_TEST_RECORD_INTERVALS) {
  const origSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms, ...rest) => {
    fs.appendFileSync(process.env.ORCY_TEST_RECORD_INTERVALS, `${ms}\n`);
    return origSetInterval(fn, ms, ...rest);
  };
}
childProcess.spawn = (command, args, options) => {
  if (process.env.ORCY_TEST_SPAWN === 'error') return original('/nonexistent/orcy-test-node', args, options);
  if (process.env.ORCY_TEST_SPAWN === 'exit') return original(command, ['-e', 'process.exit(23)'], options);
  if (process.env.ORCY_TEST_SPAWN === 'hang') {
    // The synthetic child writes its PID file first and the barrier second, so a
    // deadline the barrier releases never kills it before the PID file is complete.
    const barrier = process.env.ORCY_TEST_DEADLINE_BARRIER;
    return original(command, ['-e', "require('fs').writeFileSync(process.env.HOME + '/synthetic-child.pid', String(process.pid));"
      + (barrier ? `require('fs').writeFileSync(${JSON.stringify(barrier)}, '');` : '') + "setInterval(() => {}, 1000)"], options);
  }
  const child = original(command, args, options);
  if (process.env.ORCY_TEST_RECORD_CHILD && child.pid) writeFileSync(process.env.ORCY_TEST_RECORD_CHILD, String(child.pid));
  return child;
};
syncBuiltinESMExports();
