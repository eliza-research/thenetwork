// Persistence for the NC ledger (audit capital-5). The ledger's state is a pure function of the
// events it accepted, so the store keeps only those events (append-only) plus the staff-read audit
// trail. On start, `new CapitalLedger(cfg, { store })` replays the log and then appends every newly
// accepted event before it changes any state. Replay is idempotent: duplicate ids are skipped.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, truncateSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { StaffRead } from "./ledger.ts";
import type { CapitalEvent } from "./types.ts";

export interface CapitalStore {
  /** Everything appended so far, in append order. */
  load(): { events: CapitalEvent[]; reads: StaffRead[] };
  /** Called with each accepted event before the ledger applies it. Throwing leaves the ledger unchanged. */
  appendEvent(e: CapitalEvent): void;
  appendRead(r: StaffRead): void;
}

/** In-memory store (tests, simulations). */
export class MemoryCapitalStore implements CapitalStore {
  private readonly events: CapitalEvent[] = [];
  private readonly reads: StaffRead[] = [];
  load() { return { events: this.events.map(e => structuredClone(e)), reads: this.reads.map(r => ({ ...r })) }; }
  appendEvent(e: CapitalEvent) { this.events.push(structuredClone(e)); }
  appendRead(r: StaffRead) { this.reads.push({ ...r }); }
}

/**
 * Append-only JSON Lines file: one `{"event": ...}` or `{"read": ...}` per line, appended and
 * fsynced so a line is on disk before the ledger changes. A torn last line (a crash
 * during the append) is cut off on load: that event was never applied. Any other bad line throws.
 */
export class JsonlCapitalStore implements CapitalStore {
  constructor(readonly path: string) {}

  load() {
    const events: CapitalEvent[] = [], reads: StaffRead[] = [];
    if (!existsSync(this.path)) return { events, reads };
    let text = readFileSync(this.path, "utf8");
    if (text && !text.endsWith("\n")) {
      // Torn tail: cut it off so the next append starts on a clean line.
      text = text.slice(0, text.lastIndexOf("\n") + 1);
      truncateSync(this.path, Buffer.byteLength(text));
    }
    const lines = text.split("\n");
    lines.pop();
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      let rec: unknown;
      try { rec = JSON.parse(line); } catch (err) {
        throw new Error(`capital store ${this.path}: bad line ${i + 1}: ${(err as Error).message}`);
      }
      if (typeof rec === "object" && rec !== null && !Array.isArray(rec)) {
        const obj = rec as { event?: CapitalEvent; read?: StaffRead };
        const keys = Object.keys(obj);
        const payload = obj.event ?? obj.read;
        const plain = typeof payload === "object" && payload !== null && !Array.isArray(payload);
        if (keys.length === 1 && plain && obj.event) { events.push(obj.event); return; }
        if (keys.length === 1 && plain && obj.read) { reads.push(obj.read); return; }
      }
      throw new Error(`capital store ${this.path}: line ${i + 1} is neither an event nor a read`);
    });
    return { events, reads };
  }

  appendEvent(e: CapitalEvent) { this.append({ event: e }); }
  appendRead(r: StaffRead) { this.append({ read: r }); }

  private append(rec: object) {
    mkdirSync(dirname(this.path), { recursive: true });
    // appendFileSync only reaches the OS page cache: a power loss after it returns would drop an
    // event the ledger has already applied. Write the whole line, then fsync before returning
    // (and fsync the directory when this append creates the file, so its entry survives too).
    const existed = existsSync(this.path);
    const fd = openSync(this.path, "a");
    try {
      const buf = Buffer.from(`${JSON.stringify(rec)}\n`, "utf8");
      for (let at = 0; at < buf.length;) at += writeSync(fd, buf, at, buf.length - at);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!existed) {
      const dirFd = openSync(dirname(this.path), "r");
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    }
  }
}
