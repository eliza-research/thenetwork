import { describe, expect, test } from "vitest";
import { makeCandidate } from "../src/genkit.ts";

const candidateWith = (participants: string[]) =>
  makeCandidate({ generator: "g", kind: "k", participants, objective: "x" } as never);

describe("makeCandidate key", () => {
  test("a comma inside one participant id does not forge another candidate's key", () => {
    expect(candidateWith(["a,b", "c"]).key).not.toBe(candidateWith(["a", "b,c"]).key);
  });

  test("the same participants in either order keep one key", () => {
    expect(candidateWith(["b", "a"]).key).toBe(candidateWith(["a", "b"]).key);
    expect(candidateWith(["a", "b"]).key).toBe("g:k:-:a,b");
  });
});
