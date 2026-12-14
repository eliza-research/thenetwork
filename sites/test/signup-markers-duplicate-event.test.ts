import { describe, expect, test } from "vitest";
import { signupMarkers } from "../sites.ts";

describe("signupMarkers duplicated event", () => {
  test("an event repeated in one marker, or the same marker repeated on a line, is read once", () => {
    expect(signupMarkers("<!-- agentSignup: checkConnectorSetup checkConnectorSetup resumeAfterConnector -->")).toEqual([
      { line: 1, transport: null, event: "checkConnectorSetup" },
      { line: 1, transport: null, event: "resumeAfterConnector" },
    ]);
    expect(signupMarkers("<!-- agentSignup sms: chooseTransport --> <!-- agentSignup sms: chooseTransport -->")).toEqual([
      { line: 1, transport: "sms", event: "chooseTransport" },
    ]);
  });

  test("distinct events and the same event on another line keep their reading", () => {
    expect(signupMarkers("<!-- agentSignup: checkConnectorSetup resumeAfterConnector -->\n<!-- agentSignup: checkConnectorSetup -->")).toEqual([
      { line: 1, transport: null, event: "checkConnectorSetup" },
      { line: 1, transport: null, event: "resumeAfterConnector" },
      { line: 2, transport: null, event: "checkConnectorSetup" },
    ]);
  });
});
