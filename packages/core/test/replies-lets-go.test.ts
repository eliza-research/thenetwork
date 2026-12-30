import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply apostrophe-less lets go and vamos", () => {
  for (const text of ["lets go", "lets go!", "lets go friday", "lets go, thanks", "lets do that tomorrow", "vamos", "vamos el viernes", "¡vamos!", "¡vamos el viernes!", "¡vamos, gracias!"]) {
    test(`"${text}" reads as a yes, like "let's go"`, () => {
      expect(parseReply(text).answer).toBe("yes");
    });
  }
  test("release, third-person, hedged and questioned forms are unchanged", () => {
    expect(parseReply("he lets go").answer).toBe("unsure");
    expect(parseReply("lets go of the rope").answer).toBe("unsure");
    expect(parseReply("lets go to work").answer).toBe("unsure");
    expect(parseReply("lets go?").answer).toBe("unsure");
    expect(parseReply("maybe lets go").answer).toBe("unsure");
    expect(parseReply("lets go, but only if ana comes").answer).toBe("unsure");
    expect(parseReply("vamos a ver").answer).toBe("unsure");
    expect(parseReply("vamos a casa").answer).toBe("unsure");
    expect(parseReply("vamos?").answer).toBe("unsure");
    expect(parseReply("¿vamos?").answer).toBe("unsure");
    expect(parseReply("¡vamos a ver!").answer).toBe("unsure");
    expect(parseReply("¡vamos a casa!").answer).toBe("unsure");
    expect(parseReply("¡vamos, pero solo si viene ana!").answer).toBe("unsure");
    expect(parseReply("let's go").answer).toBe("yes");
    expect(parseReply("lets do it").answer).toBe("yes");
    expect(parseReply("dale").answer).toBe("yes");
  });
});
