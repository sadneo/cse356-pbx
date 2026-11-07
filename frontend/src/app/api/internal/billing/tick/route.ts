import { runBillingTick } from "@/lib/billing/engine";
import { jsonResponse, rejectUnauthorizedInternal } from "@/lib/internal-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Refreshes PSTN prefix decks when Course Services URLs are set, closes ended 7-day periods,
 * invoices usage plus the next recurring charges, and marks unpaid invoices past_due. The web
 * app runs on the host, so `pnpm billing:tick` curls this route.
 */
export async function POST(request: Request): Promise<Response> {
  const denied = rejectUnauthorizedInternal(request);
  if (denied) return denied;
  const result = await runBillingTick();
  return jsonResponse(result);
}
