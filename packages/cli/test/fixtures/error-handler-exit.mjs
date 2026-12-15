import { withErrorHandling } from "../../dist/error-handler.js";

const message = process.argv[2] === "large" ? "x".repeat(1024 * 1024) : "fixture boom";
// A retained handle must not keep a failed command alive once it reports.
setInterval(() => {}, 1000);

await withErrorHandling(async () => {
  throw new Error(message);
})();
