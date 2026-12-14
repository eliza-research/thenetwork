import { describe, expect, test } from "vitest";
import { sanitizeArrivalCue } from "../src/meetup-coord.ts";

describe("sanitizeArrivalCue surnames", () => {
  test("accented surnames are removed like plain ones", () => {
    expect(sanitizeArrivalCue("wearing a red hat near Garc\u00eda", ["Garc\u00eda"])).toBe("wearing a red hat near");
    expect(sanitizeArrivalCue("standing with Jos\u00e9 by the door", ["Jos\u00e9"])).toBe("standing with by the door");
    expect(sanitizeArrivalCue("next to N\u00fa\u00f1ez at the bar", ["N\u00fa\u00f1ez"])).toBe("next to at the bar");
    expect(sanitizeArrivalCue("wearing a red hat near Smith", ["Smith"])).toBe("wearing a red hat near");
  });

  test("a longer word containing the surname is kept", () => {
    expect(sanitizeArrivalCue("near the Garc\u00edano mural", ["Garc\u00eda"])).toBe("near the Garc\u00edano mural");
    expect(sanitizeArrivalCue("by the Smithsonian sign", ["Smith"])).toBe("by the Smithsonian sign");
    expect(sanitizeArrivalCue("wearing a red hat", ["Garc\u00eda"])).toBe("wearing a red hat");
  });
});
