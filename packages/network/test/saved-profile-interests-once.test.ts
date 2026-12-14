import { describe, expect, it } from "vitest";
import { savedProfileText } from "../service/profile-read.ts";

const app = { name: "Friends" } as never;
const membership = (interests: string[]) => ({ firstName: "Sam", profile: { interests } }) as never;

describe("savedProfileText interests", () => {
  it("lists a saved interest once however often it is recorded", () => {
    const text = savedProfileText(app, membership(["chess", "chess", "go", "Chess"]));
    expect(text).toContain("Interests: chess, go");
    expect(text).not.toContain("chess, chess");
  });
  it("keeps distinct interests in order", () => {
    const text = savedProfileText(app, membership(["go", "chess", "tennis"]));
    expect(text).toContain("Interests: go, chess, tennis");
  });
});
