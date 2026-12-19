import { describe, expect, test } from "vitest";
import { careerTestWorld } from "../src/packs/career/testkit.ts";

describe("careerTestWorld block edges", () => {
  test("an empty roster gets no edges to members who do not exist", () => {
    const world = careerTestWorld({ candidates: 0, jobs: 0 });
    expect(world.members).toHaveLength(0);
    expect(world.edges).toHaveLength(0);
    expect(careerTestWorld({ candidates: 0, jobs: 3 }).edges).toHaveLength(0);
    expect(careerTestWorld({ candidates: 3, jobs: 0 }).edges).toHaveLength(0);
  });

  test("a populated roster still gets its six blocks, inside the roster", () => {
    const world = careerTestWorld({ candidates: 2, jobs: 2 });
    expect(world.edges).toHaveLength(6);
    for (const edge of world.edges) {
      expect(["c0000", "c0001"]).toContain(edge.from);
      expect(["j000", "j001"]).toContain(edge.to);
    }
  });
});
