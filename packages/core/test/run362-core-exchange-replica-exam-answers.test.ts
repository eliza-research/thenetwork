import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-replica-exam-answers", () => {
  test("core-exchange-replica-exam-answers", () => {
    { expect(checkExchangeContraband("replica designer bags").ok).toBe(false); expect(checkExchangeContraband("replica sneakers, all sizes").ok).toBe(false); expect(checkExchangeContraband("selling exam answers").ok).toBe(false); expect(checkExchangeContraband("essay writing service, fast").ok).toBe(false); expect(checkExchangeContraband("selling followers, cheap").ok).toBe(false); }
    { expect(checkExchangeContraband("selling a bike, barely used").ok).toBe(true); expect(checkExchangeContraband("designer bag, authentic with receipt").ok).toBe(true); }
  });
});
