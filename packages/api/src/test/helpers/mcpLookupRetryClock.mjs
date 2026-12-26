// Loaded only in MCP fixture children that call the lookup-fault proxy.
// Preserve the HTTP response and the client's retry calculation. Advance
// only the next timer scheduled while consuming a marked 503 response body.
import { AsyncLocalStorage } from "node:async_hooks";

const proxyOrigin = new URL(process.env.ORCY_API_URL).origin;
const retryClock = new AsyncLocalStorage();
const fetch = globalThis.fetch;
const setTimeout = globalThis.setTimeout;

globalThis.fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (init?.method !== "GET" || response.status !== 503 ||
      response.headers.get("x-orcy-test-advance-lookup-retry") !== "1") {
    return response;
  }
  const url = new URL(response.url);
  if (url.origin !== proxyOrigin || !/^\/api\/agents\/[^/]+$/.test(url.pathname)) {
    return response;
  }

  const readText = response.text.bind(response);
  response.text = () => {
    const body = readText();
    // The caller awaits this body before scheduling its retry. Starting the
    // scope here leaves fetch and its per-attempt deadline on the real clock.
    retryClock.enterWith({ pending: true });
    return body;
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
