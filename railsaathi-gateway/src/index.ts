// Cloudflare Workers entry point. Wires real dependencies (Durable Object quota store, global fetch, console log)
// into the request pipeline in app.ts. Exposes exactly three endpoints: POST /api/v1/stt, /api/v1/llm, /api/v1/tts.
import { handle } from "./app";
import { loadConfig, loadSecrets } from "./config";
import { quotaClient } from "./quota/budget";
import type { Env } from "./types";

export { QuotaGuard } from "./quota/budget";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, {
      config: loadConfig(env),
      secrets: loadSecrets(env),
      quota: quotaClient(env),
      fetch: (input, init) => fetch(input, init),
      now: () => Date.now(),
      log: (fields) => console.log(JSON.stringify(fields)),
    });
  },
} satisfies ExportedHandler<Env>;
