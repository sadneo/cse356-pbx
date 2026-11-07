'use client';

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

interface StripeCardElement {
  mount: (el: HTMLElement) => void;
  unmount: () => void;
  destroy?: () => void;
}

interface StripeBrowser {
  elements: () => { create: (type: 'card', options?: object) => StripeCardElement };
  confirmCardSetup: (
    clientSecret: string,
    data: { payment_method: { card: StripeCardElement } },
  ) => Promise<{ error?: { message?: string }; setupIntent?: { id: string; status: string } }>;
}

declare global {
  interface Window {
    Stripe?: (publishableKey: string) => StripeBrowser;
  }
}

export interface StripeCardHandle {
  confirmSetup: (clientSecret: string) => Promise<{ setupIntentId: string }>;
}

async function loadStripeJs(jsUrl: string): Promise<void> {
  if (window.Stripe) return;
  await new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${jsUrl}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Stripe.js failed to load')), {
        once: true,
      });
      return;
    }
    const script = document.createElement('script');
    script.src = jsUrl;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Stripe.js failed to load from the payment gateway.'));
    document.head.appendChild(script);
  });
}

/**
 * Card Element from Stripe.js loaded at `jsUrl` (the course gateway). The number never leaves
 * the iframe; the parent only receives a SetupIntent id after confirmCardSetup.
 */
export const StripeCardField = forwardRef<
  StripeCardHandle,
  { publishableKey: string; jsUrl: string }
>(function StripeCardField({ publishableKey, jsUrl }, ref) {
  const hostRef = useRef<HTMLDivElement>(null);
  const stripeRef = useRef<StripeBrowser | null>(null);
  const cardRef = useRef<StripeCardElement | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await loadStripeJs(jsUrl);
        if (cancelled || !window.Stripe || !hostRef.current) return;
        const stripe = window.Stripe(publishableKey);
        const card = stripe.elements().create('card', { hidePostalCode: true });
        card.mount(hostRef.current);
        stripeRef.current = stripe;
        cardRef.current = card;
      } catch (cause) {
        if (!cancelled)
          setError(cause instanceof Error ? cause.message : 'Stripe.js failed to load.');
      }
    })();
    return () => {
      cancelled = true;
      cardRef.current?.unmount();
      cardRef.current?.destroy?.();
      cardRef.current = null;
    };
  }, [jsUrl, publishableKey]);

  useImperativeHandle(ref, () => ({
    async confirmSetup(clientSecret: string) {
      const stripe = stripeRef.current;
      const card = cardRef.current;
      if (!stripe || !card) throw new Error('The card field is still loading.');
      const result = await stripe.confirmCardSetup(clientSecret, { payment_method: { card } });
      if (result.error) throw new Error(result.error.message ?? 'The card could not be saved.');
      const id = result.setupIntent?.id;
      if (!id) throw new Error('Stripe.js did not return a SetupIntent id.');
      return { setupIntentId: id };
    },
  }));

  return (
    <div>
      <div
        ref={hostRef}
        className="rounded-md border border-slate-300 bg-white px-3 py-2 shadow-sm"
      />
      {error ? (
        <p role="alert" className="mt-2 text-sm text-red-700">
          {error}
        </p>
      ) : (
        <p className="mt-2 text-xs text-slate-500">
          The card is collected by Stripe.js in the browser. The number is never sent to this
          server.
        </p>
      )}
    </div>
  );
});
