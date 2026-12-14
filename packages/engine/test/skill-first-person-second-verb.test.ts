import { describe, expect, it } from "vitest";
import { skillFirstPerson } from "../src/packs/network/vocabulary.ts";

describe("skillFirstPerson coordinated verbs", () => {
  it("conjugates the verb after and as well as the first verb", () => {
    expect(skillFirstPerson("director_writer")).toBe("I write and direct indie film");
    expect(skillFirstPerson("bike_mechanic")).toBe("I repair and build bicycles");
    expect(skillFirstPerson("producer_mixer")).toBe("I produce and mix music");
    expect(skillFirstPerson("illustrator_animator")).toBe("I illustrate and animate");
  });

  it("leaves a coordinated noun phrase alone", () => {
    expect(skillFirstPerson("songwriter")).toBe("I write lyrics and melodies");
    expect(skillFirstPerson("moving_help")).toBe("I have a truck and strong arms");
    expect(skillFirstPerson("civic_organizer")).toBe("I organize local housing and civic drives");
    expect(skillFirstPerson("guitar")).toBe("I play guitar");
    expect(skillFirstPerson("ml_engineering")).toBe("I'm an ML engineer");
  });
});
