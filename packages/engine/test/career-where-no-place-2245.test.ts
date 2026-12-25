import { describe, expect, test } from "vitest";
import { careerWhere, gigWhere } from "../src/packs/career/copy.ts";

describe("career place phrases", () => {
  test("a role with no area or market names only its mode", () => {
    expect(careerWhere({ mode: "hybrid" } as never)).toBe("hybrid");
    expect(careerWhere({} as never)).toBe("onsite");
    expect(gigWhere({ mode: "hybrid", area: "_" } as never)).toBe("hybrid");
  });

  test("a stated place and remote still read as before", () => {
    expect(careerWhere({ mode: "hybrid", area: "fort_greene" } as never)).toBe("hybrid in fort greene");
    expect(gigWhere({ mode: "remote", area: "fort_greene" } as never)).toBe("remote");
  });
});
