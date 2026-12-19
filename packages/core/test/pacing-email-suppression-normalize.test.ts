import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { normalizeContactValue, SuppressionSync } from "../src/pacing/index.ts";

describe("email suppression normalization", () => {
  test("gmail dot, +tag and googlemail spellings are the same suppressed contact", () => {
    expect(normalizeContactValue("email", "John.Doe@gmail.com")).toBe("johndoe@gmail.com");
    expect(normalizeContactValue("email", "johndoe+promo@googlemail.com")).toBe("johndoe@gmail.com");
    expect(normalizeContactValue("email", "j.o.h.n.d.o.e+news@gmail.com")).toBe("johndoe@gmail.com");
    // Other domains keep dots and tags: they may be distinct mailboxes there.
    expect(normalizeContactValue("email", "John.Doe+promo@example.com")).toBe("john.doe+promo@example.com");

    const sync = new SuppressionSync({
      clock: new SimClock(Date.UTC(2026, 11, 19)),
      keys: [{ version: "v1", secret: "first-secret-key-at-least-32-bytes-long!" }],
    });
    sync.suppress({ kind: "email", value: "John.Doe@gmail.com", scope: "global", reason: "stop_keyword", source: "email_gateway" });
    const hit = sync.check({ kind: "email", value: "johndoe+promo@googlemail.com", scope: "email" });
    expect(hit.suppressed).toBe(true);
    expect(hit.failClosed).toBe(false);
  });
});
