import type { PublicApiOutputs } from "@pbx/contracts/api";

export type GatewayResult = { error?: { message: string } };

export async function completeSetup(
  stripe: {
    confirmCardPayment(secret: string, data: { payment_method: string }): Promise<GatewayResult>;
  },
  id: string,
  complete: (input: { id: string }) => Promise<PublicApiOutputs["setupIntents"]["complete"]>,
) {
  const result = await complete({ id });
  if (result.nextAction?.type !== "authenticate") return result;
  const confirmation = await stripe.confirmCardPayment(result.nextAction.clientSecret, {
    payment_method: result.nextAction.paymentMethodId,
  });
  if (confirmation.error) throw new Error(confirmation.error.message);
  return complete({ id });
}
