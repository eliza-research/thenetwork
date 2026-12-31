import type { Clock } from "./clock.ts";
import { hasDeadline } from "./generated/chatRetry.ts";
import { LLMError, type ChatMessage, type ChatOptions, type LLM } from "./llm.ts";

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const UTF8 = new TextEncoder();

function sha256Hex(input: string): string {
  const bytes = UTF8.encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, "0")).join("");
}

export interface LLMCacheOptions {
  readonly clock: Clock;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly keyFn?: (messages: readonly ChatMessage[], opts?: ChatOptions) => string;
}

export interface LLMCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly coalesced: number;
  readonly size: number;
}

export type CachedLLM = LLM & {
  cacheStats(): LLMCacheStats;
  clearCache(): void;
};

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_TTL_MS = 15 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function defaultLLMCacheKey(messages: readonly ChatMessage[], opts?: ChatOptions): string {
  const payload = JSON.stringify([
    messages.map(m => [m.role, m.content]),
    opts?.json === true,
    opts?.maxTokens ?? null,
    opts?.temperature ?? null,
    opts?.reasoningEffort ?? null,
    opts?.promptCacheKey ?? null,
    // fallback permission changes the answer, so it is part of the key
    opts?.fallback ?? null,
    opts?.singleRequest === true,
  ]);
  return sha256Hex(payload);
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal, deadlineMs?: number): Promise<T> {
  const timed = deadlineMs !== undefined && Number.isFinite(deadlineMs) && hasDeadline(true, deadlineMs);
  if (!signal && !timed) return promise;
  if (signal?.aborted) {
    return Promise.reject(new LLMError("aborted", "llm cache call aborted by caller"));
  }
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new LLMError("aborted", "llm cache call aborted by caller"));
    };
    if (timed) {
      const expire = () => {
        cleanup();
        reject(new LLMError("deadline", `llm cache call exceeded its ${deadlineMs}ms deadline while coalesced`));
      };
      const schedule = (left: number) => {
        const delay = Math.min(left, MAX_TIMER_DELAY_MS);
        timer = setTimeout(left > delay ? () => schedule(left - delay) : expire, delay);
      };
      schedule(Math.ceil(deadlineMs));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        cleanup();
        resolve(value);
      },
      err => {
        cleanup();
        reject(err);
      },
    );
  });
}

export function withLLMCache(llm: LLM, opts: LLMCacheOptions): CachedLLM {
  const clock = opts.clock;
  const maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_MAX_ENTRIES));
  const ttlMs = Math.max(1, Math.floor(opts.ttlMs ?? DEFAULT_TTL_MS));
  const keyFn = opts.keyFn ?? defaultLLMCacheKey;

  const entries = new Map<string, { value: string; storedAt: number; expiresAt: number }>();
  const inFlight = new Map<string, Promise<string>>();

  let hits = 0;
  let misses = 0;
  let coalesced = 0;
  let generation = 0;

  const pruneExpired = (now: number) => {
    for (const [k, entry] of entries) {
      if (now >= entry.expiresAt) entries.delete(k);
    }
  };

  return {
    async chat(messages: ChatMessage[], chatOpts?: ChatOptions): Promise<string> {
      if (chatOpts?.signal?.aborted) {
        throw new LLMError("aborted", "llm cache call aborted by caller");
      }
      const key = keyFn(messages, chatOpts);
      const now = clock.now();
      const existing = entries.get(key);
      if (existing) {
        const rewound = now < existing.storedAt;
        if (!rewound && now < existing.expiresAt) {
          entries.delete(key);
          entries.set(key, existing);
          hits += 1;
          return existing.value;
        }
        if (!rewound) entries.delete(key);
      }

      const pending = inFlight.get(key);
      if (pending) {
        coalesced += 1;
        return awaitWithSignal(pending, chatOpts?.signal, chatOpts?.deadlineMs);
      }

      misses += 1;
      const forwardOpts = chatOpts ? { ...chatOpts } : undefined;
          // The shared call is not bound by one caller's signal or deadline: a joiner with a later
      // (or no) deadline must not fail on the originator's budget, and the result still caches.
      // Each caller enforces its own signal/deadline in awaitWithSignal below; the underlying
      // client's own default deadline still bounds the shared call.
      if (forwardOpts) { delete forwardOpts.signal; delete forwardOpts.deadlineMs; }

      const runGeneration = generation;
      const run = Promise.resolve()
        .then(() => llm.chat(messages, forwardOpts))
        .then(value => {
          if (runGeneration === generation && value.trim().length > 0) {
            const doneAt = clock.now();
            if (entries.has(key)) {
              entries.delete(key);
            } else if (entries.size >= maxEntries) {
              pruneExpired(doneAt);
              while (entries.size >= maxEntries) {
                const oldest = entries.keys().next().value;
                if (oldest === undefined) break;
                entries.delete(oldest);
              }
            }
            entries.set(key, { value, storedAt: doneAt, expiresAt: doneAt + ttlMs });
          }
          return value;
        })
        .finally(() => {
          if (inFlight.get(key) === run) inFlight.delete(key);
        });

      inFlight.set(key, run);
      return awaitWithSignal(run, chatOpts?.signal, chatOpts?.deadlineMs);
    },

    cacheStats(): LLMCacheStats {
      return {
        hits,
        misses,
        coalesced,
        size: entries.size,
      };
    },

    clearCache(): void {
      generation += 1;
      entries.clear();
      inFlight.clear();
    },
  };
}
