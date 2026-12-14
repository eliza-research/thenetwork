import { describe, expect, it } from "vitest";
import { decideHostedEventConversion } from "../src/fullAppActors.ts";

const actor = (interests: string[]) => ({
  ageAtStart: 30, isAdversarial: false, interests, skepticism: 0, flakiness: 0, techLiteracy: 0,
}) as never;
const recordingRng = (calls: number[]) => ({ bool: (p: number) => { calls.push(p); return true; } }) as never;

describe("decideHostedEventConversion shared tags", () => {
  it("counts a shared interest once however often it is recorded", () => {
    const single: number[] = [];
    decideHostedEventConversion(actor(["chess"]), ["chess"], recordingRng(single));
    const repeated: number[] = [];
    decideHostedEventConversion(actor(["chess", "chess", "chess"]), ["chess", "chess"], recordingRng(repeated));
    expect(repeated).toEqual(single);
  });
  it("still counts each distinct shared interest", () => {
    const one: number[] = [];
    decideHostedEventConversion(actor(["chess"]), ["chess", "go"], recordingRng(one));
    const two: number[] = [];
    decideHostedEventConversion(actor(["chess", "go"]), ["chess", "go"], recordingRng(two));
    expect(two[0]).toBeGreaterThan(one[0]!);
  });
});
