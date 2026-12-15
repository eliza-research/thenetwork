import { describe, expect, it } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

describe("pet-care provider aliases", () => {
  it("canonicalizes pet sitter phrasings to the pet_sitting service tag", () => {
    for (const phrase of ["pet sitter", "pet sitters", "petsitter", "petsitters", "dog sitters", "cat sitters"]) {
      expect(canonicalizeTagInput(phrase)).toEqual({ tagId: "service_type:pet_sitting" });
      expect(canonicalizeTagInput(phrase, "service_type")).toEqual({ tagId: "service_type:pet_sitting" });
    }
  });
  it("canonicalizes the plural dog walkers to the dog_walking service tag", () => {
    expect(canonicalizeTagInput("dog walkers")).toEqual({ tagId: "service_type:dog_walking" });
    expect(canonicalizeTagInput("dog walkers", "service_type")).toEqual({ tagId: "service_type:dog_walking" });
  });
  it("extracts pet sitter seeks and offers for matching", () => {
    const seeks = extractTagsDeterministic("looking for a pet sitter this weekend", { lane: "Gig", isMinor: false });
    expect(seeks.tags).toContainEqual(expect.objectContaining({ tagId: "service_type:pet_sitting", polarity: "seeks" }));
    const offers = extractTagsDeterministic("I am a pet sitter available weekends", { lane: "Gig", isMinor: false });
    expect(offers.tags).toContainEqual(expect.objectContaining({ tagId: "service_type:pet_sitting", polarity: "offers" }));
  });
  it("keeps the existing singular and service-name forms", () => {
    expect(canonicalizeTagInput("dog walker")).toEqual({ tagId: "service_type:dog_walking" });
    expect(canonicalizeTagInput("dog sitter")).toEqual({ tagId: "service_type:pet_sitting" });
    expect(canonicalizeTagInput("pet sitting")).toEqual({ tagId: "service_type:pet_sitting" });
  });
});
