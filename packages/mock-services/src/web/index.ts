import type { ServiceContext, ServiceResult } from "../http-helpers.ts";
import { handleDatingWeb } from "./dating.ts";
import { handleEventsWeb } from "./events.ts";
import { handleExchangeWeb } from "./exchange.ts";
import { handleProfessionalWeb } from "./professional.ts";
import { handleUtilityWeb } from "./utility.ts";

export {
  checkWebCaptcha,
  createWebSession,
  escapeHtml,
  formatMoney,
  htmlResponse,
  readCookie,
  readWebSession,
  redirectResponse,
  renderPage,
} from "./layout.ts";
export { handleDatingWeb } from "./dating.ts";
export { handleEventsWeb } from "./events.ts";
export { handleExchangeWeb } from "./exchange.ts";
export { handleProfessionalWeb } from "./professional.ts";
export { handleUtilityWeb } from "./utility.ts";

/**
 * Unified dispatcher for all 5 parameterized semantic HTML5 twin families
 * (`/web/*` and `/cloud/authorize`). Mount into `packages/mock-services/src/index.ts`
 * in Wave 3B.
 */
export async function handleWebTwinRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  if (!url.pathname.startsWith("/web/") && url.pathname !== "/cloud/authorize") {
    return null;
  }

  return (
    (await handleUtilityWeb(ctx, req, url)) ??
    (await handleProfessionalWeb(ctx, req, url)) ??
    (await handleDatingWeb(ctx, req, url)) ??
    (await handleEventsWeb(ctx, req, url)) ??
    (await handleExchangeWeb(ctx, req, url))
  );
}
