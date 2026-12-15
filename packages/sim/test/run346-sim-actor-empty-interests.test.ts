import { describe, expect, test } from "vitest";
import { deterministicUtterance } from "../src/journeys/actors.ts";

describe("sim-actor-empty-interests", () => {
  test("sim-actor-empty-interests", () => {
    { const persona = { speakingStyle: "power_user_dev", redLines: [], interests: [], preferredApp: "friends", age: 30, firstName: "A", neighborhood: "X", privateDisclosure: "", phoneE164: "+12125550123", dob: "1990-01-01" }; const text = deterministicUtterance({ persona, channel: "sms", kind: "onboard_interests" } as never); expect(text).not.toContain("into ."); expect(text).toContain("good conversation"); }
    { const persona = { speakingStyle: "power_user_dev", redLines: [], interests: ["climbing", "climbing", " chess "], preferredApp: "friends", age: 30, firstName: "A", neighborhood: "X", privateDisclosure: "", phoneE164: "+12125550123", dob: "1990-01-01" }; const text = deterministicUtterance({ persona, channel: "sms", kind: "onboard_interests" } as never); expect(text).toContain("climbing and chess"); }
  });
});
