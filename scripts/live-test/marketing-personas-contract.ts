export const MARKETING_PERSONA_CASE_ID = "LT-MKT-02";
export const MARKETING_PERSONA_TEST_NAME = "LT-MKT-02 live Surplus five-persona qualification";
export const MARKETING_PERSONA_MAX_REQUESTS = 10;
export const MARKETING_PERSONA_BUDGET_USD = 0.05;
export const MARKETING_PERSONA_RESERVE_MICROS = 5_000;
export const MARKETING_PERSONA_SURPLUS_BASE_URL = "https://api.surplusintelligence.ai/v1";
export const MARKETING_PERSONA_ENDPOINT = `${MARKETING_PERSONA_SURPLUS_BASE_URL}/chat/completions`;
export const MARKETING_PERSONA_MODEL = "gpt-6-luna";
export const MARKETING_PERSONA_IDS = ["chadwick", "sloane", "career", "venn", "operator"] as const;
export const MARKETING_PERSONA_CHANNELS = ["x", "linkedin"] as const;
export const MARKETING_PERSONA_MAX_COMPLETION_TOKENS = 700;
export const MARKETING_PERSONA_MAX_REQUEST_BYTES = 12_288;

export function parseMarketingPersonaPostgresPort(value: string | undefined): number | undefined {
  const raw = value?.trim() ?? "";
  if (!/^[0-9]+$/.test(raw)) return undefined;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65535 && port !== 54329 ? port : undefined;
}
