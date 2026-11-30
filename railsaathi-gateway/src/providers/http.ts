// One bounded upstream call. Fixed URLs only (built by the provider modules, never from request data), one attempt
// (no retry: a retried request may be billed twice), a hard timeout that also covers reading the body, and no
// upstream detail in any thrown error.
import { GatewayError, upstreamError } from "../errors";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface Upstream {
  response: Response;
  /** Stop the timeout once the body has been read. */
  done(): void;
}

export async function callUpstream(fetcher: FetchLike, url: string, init: RequestInit, timeoutMs: number): Promise<Upstream> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetcher(url, { ...init, signal: controller.signal, redirect: "manual" });
  } catch {
    clearTimeout(timer);
    throw new GatewayError(controller.signal.aborted ? "provider_timeout" : "provider_unavailable");
  }
  if (!response.ok) {
    clearTimeout(timer);
    await response.body?.cancel().catch(() => undefined); // discarded: the upstream body is never forwarded
    throw upstreamError(response.status);
  }
  return { response, done: () => clearTimeout(timer) };
}

async function read<T>(up: Upstream, reader: (r: Response) => Promise<T>): Promise<T> {
  try {
    return await reader(up.response);
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw new GatewayError("provider_timeout");
    throw new GatewayError("invalid_provider_response");
  } finally {
    up.done();
  }
}

export const jsonOf = (up: Upstream): Promise<unknown> => read(up, (r) => r.json());
export const bytesOf = (up: Upstream): Promise<ArrayBuffer> => read(up, (r) => r.arrayBuffer());
