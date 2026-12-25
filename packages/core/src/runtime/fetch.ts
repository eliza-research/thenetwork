import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { nodeReadable } from "./streams.ts";

/** Exercise a named virtual host on the HTTP server listening at the given URL. */
export function fetchWithHost(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError(`Unsupported protocol ${url.protocol}`);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  if (!request.headers.has("accept-encoding")) request.headers.set("accept-encoding", "identity");

  if (request.signal.aborted) {
    return Promise.reject(request.signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (res: Response) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const outgoing = send(url, {
      method: request.method,
      signal: request.signal,
      headers: Object.fromEntries(request.headers),
    }, incoming => {
      try {
        const status = incoming.statusCode;
        if (typeof status !== "number" || status < 200 || status > 599) {
          throw new RangeError(`Invalid HTTP response status: ${String(status)}`);
        }
        const headers = new Headers();
        const raw = incoming.rawHeaders;
        for (let i = 0; i + 1 < raw.length; i += 2) headers.append(raw[i]!, raw[i + 1]!);
        const noBody = request.method === "HEAD" || status === 204 || status === 205 || status === 304;
        const body = noBody ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array<ArrayBuffer>>;
        if (noBody) {
          incoming.once("error", finishReject);
          incoming.resume();
        }
        finishResolve(new Response(body, { status, headers }));
      } catch (err) {
        incoming.destroy();
        finishReject(err);
      }
    });
    outgoing.once("error", finishReject);
    if (request.body) void pipeline(nodeReadable(request.body), outgoing).catch(finishReject);
    else outgoing.end();
  });
}
