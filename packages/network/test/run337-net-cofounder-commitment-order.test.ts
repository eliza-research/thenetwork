import { describe, expect, test } from "vitest";
import { extractCofounderDetails } from "../src/classify.ts";

describe("net-cofounder-commitment-order", () => {
  test("net-cofounder-commitment-order", () => {
    expect(extractCofounderDetails("part-time now, full-time later").commitment).toBe("nights_and_weekends");
    expect(extractCofounderDetails("full-time now, part-time later").commitment).toBe("full_time");
    expect(extractCofounderDetails("nights and weekends for now").commitment).toBe("nights_and_weekends");
    expect(extractCofounderDetails("exploring for now, full-time later").commitment).toBe("exploring"); expect(extractCofounderDetails("full-time now, exploring later").commitment).toBe("full_time");
    expect(extractCofounderDetails("part\u2013time now, full-time later").commitment).toBe("nights_and_weekends"); expect(extractCofounderDetails("full\u2013time now, part-time later").commitment).toBe("full_time");
  });
});
