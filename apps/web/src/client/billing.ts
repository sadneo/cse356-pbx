import type { GatewayResult } from "./billing-flow.ts";

export type CardElement = {
  mount(target: HTMLElement): void;
  destroy(): void;
  on(
    event: "change",
    handler: (event: { complete: boolean; error?: { message: string } }) => void,
  ): void;
};
export type Stripe = {
  elements(): { create(type: "card"): CardElement };
  retrieveSetupIntent(
    secret: string,
  ): Promise<GatewayResult & { setupIntent?: { status: string } }>;
  confirmCardSetup(
    secret: string,
    data: { payment_method: { card: CardElement } },
  ): Promise<GatewayResult>;
  confirmCardPayment(secret: string, data: { payment_method: string }): Promise<GatewayResult>;
};

declare global {
  interface Window {
    Stripe?: (key: string) => Stripe;
  }
}

let script: Promise<void> | undefined;
export async function loadStripe() {
  if (!script) {
    script = (async () => {
      const response = await fetch("/config.json", { cache: "no-store" });
      if (!response.ok) throw new Error("Unable to load payment configuration");
      const config = (await response.json()) as { stripeJsUrl: string | null };
      if (!config.stripeJsUrl)
        throw new Error("Card payments are not configured. Contact your administrator.");
      await new Promise<void>((resolve, reject) => {
        const element = document.createElement("script");
        element.src = config.stripeJsUrl!;
        element.onload = () => resolve();
        element.onerror = () => {
          element.remove();
          reject(new Error("Unable to load the payment gateway. Please retry."));
        };
        document.head.append(element);
      });
      if (!window.Stripe) throw new Error("Payment gateway did not initialize");
    })().catch((error: unknown) => {
      script = undefined;
      throw error;
    });
  }
  await script;
  return window.Stripe!;
}
