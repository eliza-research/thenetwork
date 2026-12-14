import { expect, test } from "vitest";
import { skillDescription, skillVersion } from "../sites.ts";

test("a SKILL.md saved with CRLF line endings still yields its frontmatter", () => {
  const text = "---\r\ndescription: Join the network\r\nmetadata:\r\n  version: \"1.2.3\"\r\n---\r\n# Skill\r\n";
  expect(skillDescription(text)).toBe("Join the network");
  expect(skillVersion(text)).toBe("1.2.3");
});
