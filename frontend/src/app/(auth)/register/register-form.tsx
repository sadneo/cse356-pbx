"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type FormEvent,
  startTransition,
  useActionState,
  useEffect,
  useRef,
  useState,
} from "react";
import { StripeCardField, type StripeCardHandle } from "@/components/stripe-card";
import { TimezoneInput } from "@/components/timezone-input";
import { Field, buttonClass, inputClass } from "@/components/ui";
import { idleState } from "@/lib/action-state";
import { type StripeBrowserConfig } from "@/lib/stripe/config";
import { attachCardAction, registerAction } from "../actions";

function usd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function RegisterForm({
  stripe,
  prices,
}: {
  stripe: StripeBrowserConfig | null;
  prices: {
    plan: {
      name: string;
      feeCents: number;
      includedExtensions: number;
      includedUsMinutes: number;
    } | null;
    extraExtensionCents: number;
  };
}) {
  const router = useRouter();
  const cardRef = useRef<StripeCardHandle>(null);
  const [state, dispatch, pending] = useActionState(registerAction, idleState);
  const [cardError, setCardError] = useState<string | null>(null);
  const [cardPending, setCardPending] = useState(false);
  const finishing = useRef(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setCardError(null);
    const data = new FormData(event.currentTarget);
    startTransition(() => {
      dispatch(data);
    });
  }

  async function finishCard(clientSecret: string): Promise<void> {
    if (finishing.current) return;
    finishing.current = true;
    setCardPending(true);
    setCardError(null);
    try {
      const confirmed = await cardRef.current?.confirmSetup(clientSecret);
      if (!confirmed) throw new Error("The card field is still loading.");
      const result = await attachCardAction(confirmed.setupIntentId);
      if (result.status === "error") {
        finishing.current = false;
        setCardError(result.message ?? "The card could not be saved.");
        return;
      }
      router.replace("/dashboard");
      router.refresh();
    } catch (error) {
      finishing.current = false;
      setCardError(error instanceof Error ? error.message : "The card could not be saved.");
    } finally {
      setCardPending(false);
    }
  }

  useEffect(() => {
    if (state.setupIntentClientSecret && stripe) {
      void finishCard(state.setupIntentClientSecret);
    }
    // Confirm once per signup response; finishCard guards with finishing.current.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.setupIntentClientSecret]);

  const waitForCard = Boolean(state.setupIntentClientSecret && stripe);

  return (
    <form className="space-y-4" onSubmit={(event) => void onSubmit(event)}>
      {prices.plan ? (
        <p className="rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-700">
          {prices.plan.name}: {usd(prices.plan.feeCents)} per 7 days, includes{" "}
          {prices.plan.includedExtensions} extensions and {prices.plan.includedUsMinutes} US
          minutes. Extra extension {usd(prices.extraExtensionCents)}.
        </p>
      ) : null}

      <Field label="Your name">
        <input
          name="name"
          autoComplete="name"
          required
          className={inputClass}
          disabled={waitForCard}
        />
      </Field>
      <Field label="Email">
        <input
          name="email"
          type="email"
          autoComplete="username"
          required
          className={inputClass}
          disabled={waitForCard}
        />
      </Field>
      <Field label="Password" hint="At least 10 characters.">
        <input
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={10}
          required
          className={inputClass}
          disabled={waitForCard}
        />
      </Field>
      <Field label="Business name" hint="For example the name of your restaurant.">
        <input name="businessName" required className={inputClass} disabled={waitForCard} />
      </Field>
      <Field
        label="Time zone"
        hint="Used for opening hours in your call flows. Fixed after signup."
      >
        <TimezoneInput />
      </Field>

      {stripe ? (
        <Field label="Card">
          <StripeCardField
            ref={cardRef}
            publishableKey={stripe.publishableKey}
            jsUrl={stripe.jsUrl}
          />
        </Field>
      ) : null}

      {state.status === "error" && state.message ? (
        <p role="alert" className="text-sm text-red-700">
          {state.message}
        </p>
      ) : null}
      {cardError ? (
        <p role="alert" className="text-sm text-red-700">
          {cardError}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={pending || cardPending || waitForCard}
        className={buttonClass.primary}
      >
        {cardPending ? "Saving card…" : pending ? "Creating…" : "Create account"}
      </button>

      <p className="text-center text-sm text-slate-600">
        Already have an account?{" "}
        <Link href="/login" className="font-medium text-indigo-700 hover:underline">
          Log in
        </Link>
      </p>
    </form>
  );
}
