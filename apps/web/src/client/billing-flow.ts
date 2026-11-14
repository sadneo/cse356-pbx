import type { PublicApiOutputs } from "@pbx/contracts/api";

export type GatewayResult = { error?: { message: string } };
type StripePayment = {
  confirmCardPayment(secret: string, data: { payment_method: string }): Promise<GatewayResult>;
};

export async function completePayment<
  T extends {
    nextAction?: PublicApiOutputs["setupIntents"]["complete"]["nextAction"];
  },
>(stripe: StripePayment, result: T, complete: () => Promise<T>) {
  if (result.nextAction?.type !== "authenticate") return result;
  const confirmation = await stripe.confirmCardPayment(result.nextAction.clientSecret, {
    payment_method: result.nextAction.paymentMethodId,
  });
  if (confirmation.error) throw new Error(confirmation.error.message);
  return complete();
}

export async function completeSetup(
  stripe: StripePayment,
  id: string,
  complete: (input: { id: string }) => Promise<PublicApiOutputs["setupIntents"]["complete"]>,
) {
  return completePayment(stripe, await complete({ id }), () => complete({ id }));
}
