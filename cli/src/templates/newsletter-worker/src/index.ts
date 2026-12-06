// Worker entry. The runtime accepts only handlers as exports from this
// module, so the logic and its testable helpers live in newsletter.ts.
import { handleRequest } from "./newsletter";

export default {
  fetch: (request: Request, env: Parameters<typeof handleRequest>[1], ctx: { waitUntil(promise: Promise<unknown>): void }) =>
    handleRequest(request, env, ctx),
};
