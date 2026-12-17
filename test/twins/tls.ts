import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface LoopbackTlsBundle {
  readonly dir: string;
  readonly caCertPath: string;
  readonly caKeyPath: string;
  readonly certPath: string;
  readonly keyPath: string;
  readonly caCertPem: string;
  readonly certPem: string;
  readonly keyPem: string;
  /** Env vars so Node child processes trust this ephemeral loopback CA without disabling TLS verification. */
  env(): Record<string, string>;
  /** Fetch helper using node:https with this CA trusted for in-process callers that accept a custom fetch. */
  fetch: typeof fetch;
  /** Remove the ephemeral temp directory and key material. */
  cleanup(): void;
}

/**
 * Create an ephemeral self-signed loopback CA and leaf certificate valid for
 * 127.0.0.1 and localhost. Used by HTTPS-only twins (e.g. backup heartbeat,
 * Blooio media hosting, calendar bridge) with NODE_EXTRA_CA_CERTS or caCertPem.
 */
export function createLoopbackTlsBundle(prefix = "ntwrk-twins-tls-"): LoopbackTlsBundle {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const caKeyPath = join(dir, "ca.key.pem");
  const caCertPath = join(dir, "ca.cert.pem");
  const keyPath = join(dir, "server.key.pem");
  const csrPath = join(dir, "server.csr.pem");
  const certPath = join(dir, "server.cert.pem");
  const extPath = join(dir, "server.ext.cnf");

  try {
    // 1. Ephemeral CA certificate (RSA 2048, 2-day validity).
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "2",
        "-subj",
        "/CN=TheNetwork-Twins-Loopback-CA",
        "-addext",
        "basicConstraints=critical,CA:TRUE,pathlen:0",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
        "-keyout",
        caKeyPath,
        "-out",
        caCertPath,
      ],
      { stdio: "pipe" },
    );

    // 2. Leaf key + CSR for 127.0.0.1 and localhost.
    execFileSync(
      "openssl",
      [
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        "/CN=localhost",
        "-keyout",
        keyPath,
        "-out",
        csrPath,
      ],
      { stdio: "pipe" },
    );

    writeFileSync(
      extPath,
      [
        "authorityKeyIdentifier=keyid,issuer",
        "basicConstraints=CA:FALSE",
        "keyUsage=digitalSignature,keyEncipherment",
        "extendedKeyUsage=serverAuth",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
        "",
      ].join("\n"),
      "utf8",
    );

    // 3. Sign leaf cert with the ephemeral CA.
    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-in",
        csrPath,
        "-CA",
        caCertPath,
        "-CAkey",
        caKeyPath,
        "-CAcreateserial",
        "-out",
        certPath,
        "-days",
        "2",
        "-sha256",
        "-extfile",
        extPath,
      ],
      { stdio: "pipe" },
    );
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`Failed to generate loopback TLS bundle with openssl: ${err instanceof Error ? err.message : String(err)}`);
  }

  const caCertPem = readFileSync(caCertPath, "utf8");
  const certPem = readFileSync(certPath, "utf8");
  const keyPem = readFileSync(keyPath, "utf8");

  const tlsFetch = createLoopbackHttpsFetch(caCertPem);

  let cleaned = false;
  return {
    dir,
    caCertPath,
    caKeyPath,
    certPath,
    keyPath,
    caCertPem,
    certPem,
    keyPem,
    env: () => ({ NODE_EXTRA_CA_CERTS: caCertPath }),
    fetch: tlsFetch,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * In-process fetch implementation that trusts `caCertPem` for HTTPS URLs while
 * delegating plain HTTP requests to global `fetch`. Keeps certificate validation
 * enabled (never sets rejectUnauthorized: false).
 *
 * Redirects follow the fetch contract: with the default `follow` mode a 3xx
 * with a Location is re-requested (301/302/303 turn a non-GET/HEAD request
 * into a bodyless GET, 307/308 replay method and body, credential headers
 * are dropped cross-origin, at most 20 hops); `manual` returns the 3xx
 * as-is and `error` rejects. Returning the 3xx under `follow` would hand
 * callers a redirect they asked fetch to resolve for them.
 */
export function createLoopbackHttpsFetch(caCertPem: string): typeof fetch {
  const requestOnce = (
    url: URL,
    method: string,
    headers: Record<string, string>,
    bodyBuf: Buffer | undefined,
    signal: AbortSignal | undefined,
    redirectMode: RequestRedirect,
  ): Promise<Response> =>
    new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        return;
      }

      const clientReq = https.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method,
          headers,
          ca: caCertPem,
          rejectUnauthorized: true,
        },
        (res) => {
          const status = res.statusCode ?? 500;
          if (status >= 300 && status < 400 && redirectMode === "error") {
            res.resume();
            reject(new TypeError(`Unexpected redirect (${status})`));
            return;
          }
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on("error", (err) => {
            cleanupAbort();
            reject(err);
          });
          res.on("end", () => {
            cleanupAbort();
            const resHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) {
                for (const item of v) resHeaders.append(k, item);
              } else if (v !== undefined) {
                resHeaders.set(k, v);
              }
            }
            const raw = Buffer.concat(chunks);
            const noBodyStatus = status === 204 || status === 205 || status === 304;
            resolve(
              new Response(method === "HEAD" || noBodyStatus ? null : new Uint8Array(raw), {
                status,
                statusText: res.statusMessage,
                headers: resHeaders,
              }),
            );
          });
        },
      );

      const onAbort = () => {
        clientReq.destroy(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
      };
      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      clientReq.on("error", (err) => {
        cleanupAbort();
        reject(err);
      });

      if (bodyBuf && bodyBuf.byteLength > 0) {
        clientReq.write(bodyBuf);
      }
      clientReq.end();
    });

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    let url = new URL(req.url);
    if (url.protocol !== "https:") {
      return fetch(req);
    }

    let method = (init?.method ?? req.method ?? "GET").toUpperCase();
    const mergedHeaders = new Headers(req.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => mergedHeaders.set(k, v));
    }
    const hasBody = method !== "GET" && method !== "HEAD";
    let bodyBuf = hasBody ? Buffer.from(await req.arrayBuffer()) : undefined;

    const signal = init?.signal ?? req.signal;
    const redirectMode = init?.redirect ?? req.redirect ?? "follow";

    for (let hop = 0; ; hop++) {
      const headers: Record<string, string> = {};
      mergedHeaders.forEach((v, k) => {
        headers[k] = v;
      });
      if (bodyBuf && !headers["content-length"]) {
        headers["content-length"] = String(bodyBuf.byteLength);
      }
      const res = await requestOnce(url, method, headers, bodyBuf, signal, redirectMode);
      const location = res.headers.get("location");
      const isRedirect = [301, 302, 303, 307, 308].includes(res.status) && location !== null;
      if (!isRedirect || redirectMode !== "follow") return res;
      if (hop >= 20) throw new TypeError("Maximum redirect count exceeded (20)");
      const next = new URL(location, url);
      if (next.protocol !== "https:") {
        // A redirect off HTTPS leaves this helper: hand the remaining
        // request to global fetch with the same method, headers and body.
        return fetch(next, {
          method,
          headers: mergedHeaders,
          body: bodyBuf && bodyBuf.byteLength > 0 ? new Uint8Array(bodyBuf) : undefined,
          signal,
          redirect: redirectMode,
        });
      }
      if (next.origin !== url.origin) {
        mergedHeaders.delete("authorization");
        mergedHeaders.delete("cookie");
        mergedHeaders.delete("proxy-authorization");
      }
      mergedHeaders.delete("host");
      if ((res.status === 303 || res.status === 301 || res.status === 302) && method !== "GET" && method !== "HEAD") {
        method = "GET";
        bodyBuf = undefined;
        mergedHeaders.delete("content-length");
        mergedHeaders.delete("content-type");
      }
      url = next;
    }
  };
}
