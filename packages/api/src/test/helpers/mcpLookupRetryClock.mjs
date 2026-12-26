// Loaded only in MCP fixture children that call the lookup-fault proxy.
// Preserve the HTTP response and the client's retry calculation. Advance
// only the first timer scheduled after the client consults Retry-After on a
// marked 503: the shared API client does that solely on its retry branch.
import { AsyncLocalStorage } from "node:async_hooks";

const proxyOrigin = new URL(process.env.ORCY_API_URL).origin;
const retryClock = new AsyncLocalStorage();
const fetch = globalThis.fetch;
const setTimeout = globalThis.setTimeout;

globalThis.fetch = async (input, init) => {
  const response = await fetch(input, init);
  const method = String(init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "GET" || response.status !== 503 ||
      response.headers.get("x-orcy-test-advance-lookup-retry") !== "1") {
    return response;
  }
  const url = new URL(response.url);
  if (url.origin !== proxyOrigin || !/^\/api\/agents\/[^/]+$/.test(url.pathname)) {
    return response;
  }

  const readHeader = response.headers.get.bind(response.headers);
  response.headers.get = (name) => {
    const value = readHeader(name);
    if (String(name).toLowerCase() !== "retry-after") return value;
    // The client schedules its retry sleep next, in this same turn. The scope
    // ends with that turn whether or not a timer consumes it.
    const clock = { pending: true };
    retryClock.enterWith(clock);
    setImmediate(() => { clock.pending = false; });
    return value;
  };
  return response;
};

globalThis.setTimeout = (callback, delay, ...args) => {
  const clock = retryClock.getStore();
  if (clock?.pending) {
    clock.pending = false;
    return setTimeout(callback, 1, ...args);
  }
  return setTimeout(callback, delay, ...args);
};
