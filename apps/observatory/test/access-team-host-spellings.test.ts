import { describe, expect, test } from "vitest";
import { AccessVerifier } from "../src/staff.ts";

describe("AccessVerifier team host spellings", () => {
  test("an uppercase scheme and a trailing-dot host name the same issuer", () => {
    const upper = new AccessVerifier({ team: "HTTPS://Team.Example.com", aud: "aud-1" });
    expect(upper.issuer).toBe("https://team.example.com");
    const dotted = new AccessVerifier({ team: "team.example.com.", aud: "aud-1" });
    expect(dotted.issuer).toBe("https://team.example.com");
    expect(dotted.certsUrl).toBe("https://team.example.com/cdn-cgi/access/certs");
  });

  test("bare team names and plain hosts keep their issuer", () => {
    expect(new AccessVerifier({ team: "myteam", aud: "aud-1" }).issuer).toBe("https://myteam.cloudflareaccess.com");
    expect(new AccessVerifier({ team: "https://team.example.com/", aud: "aud-1" }).issuer).toBe("https://team.example.com");
  });
});
