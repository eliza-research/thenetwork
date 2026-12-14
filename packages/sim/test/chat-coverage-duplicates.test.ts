import { describe, expect, test } from "vitest";
import { Rng } from "@thenetwork/core";
import { chatCoverage } from "../src/sources.ts";
import type { Persona } from "../src/persona.ts";

describe("chatCoverage duplicate stated tags", () => {
  test("mentions each stated interest and skill once, in first-seen order", () => {
    const persona = {
      public: {
        statedInterests: ["chess", "hiking", "chess", "chess", "jazz"],
        statedSkills: ["typescript", "typescript", "rust"],
        statedIntents: [],
      },
      hidden: { boundaries: new Map(), privateDisclosure: undefined },
    } as unknown as Persona;
    const coverage = chatCoverage(persona, "very_rich", new Rng(7));
    expect(coverage.interests).toEqual(["chess", "hiking", "jazz"]);
    expect(coverage.skills).toEqual(["typescript", "rust"]);
  });
});
