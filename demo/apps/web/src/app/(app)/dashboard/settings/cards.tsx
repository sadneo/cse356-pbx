'use client';

import { useRef, useState } from 'react';
import { ActionForm } from '@/components/action-form';
import { StripeCardField, type StripeCardHandle } from '@/components/stripe-card';
import { buttonClass } from '@/components/ui';
import { type StripeBrowserConfig } from '@/lib/stripe/config';
import { attachSettingsCardAction, beginAddCardAction, deleteCardAction } from './actions';

export function CardsPanel({
  stripe,
  cards,
  canEdit,
}: {
  stripe: StripeBrowserConfig | null;
  cards: { id: string; brand: string; last4: string; isDefault: boolean }[];
  canEdit: boolean;
}) {
  const cardRef = useRef<StripeCardHandle>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!stripe) {
    return (
      <p className="text-sm text-slate-600">
        The payment gateway is not configured on this server. Local demo accounts skip cards.
      </p>
    );
  }

  return (
    <div className="space-y-4">
      {cards.length === 0 ? (
        <p className="text-sm text-slate-600">No cards on file.</p>
      ) : (
        <ul className="space-y-2 text-sm">
          {cards.map((card) => (
            <li key={card.id} className="flex flex-wrap items-center justify-between gap-2">
              <span className="capitalize text-slate-800">
                {card.brand} ···· {card.last4}
                {card.isDefault ? (
                  <span className="ml-2 text-xs text-slate-500">Default</span>
                ) : null}
              </span>
              {canEdit ? (
                <ActionForm
                  action={deleteCardAction}
                  submitLabel="Remove"
                  pendingLabel="Removing…"
                  variant="danger"
                  confirm="Remove this card?"
                  inline
                >
                  <input type="hidden" name="id" value={card.id} />
                </ActionForm>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {canEdit && !secret ? (
        <button
          type="button"
          className={buttonClass.secondary}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setMessage(null);
            void beginAddCardAction().then((result) => {
              setBusy(false);
              if (result.status === 'error') {
                setMessage(result.message ?? 'Could not start card setup.');
                return;
              }
              setSecret(result.setupIntentClientSecret ?? null);
            });
          }}
        >
          {busy ? 'Preparing…' : 'Add a card'}
        </button>
      ) : null}

      {canEdit && secret ? (
        <div className="max-w-md space-y-3">
          <StripeCardField
            ref={cardRef}
            publishableKey={stripe.publishableKey}
            jsUrl={stripe.jsUrl}
          />
          <button
            type="button"
            className={buttonClass.primary}
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setMessage(null);
              void cardRef.current
                ?.confirmSetup(secret)
                .then((confirmed) => attachSettingsCardAction(confirmed.setupIntentId))
                .then((result) => {
                  if (result.status === 'error') {
                    setMessage(result.message ?? 'The card could not be saved.');
                    return;
                  }
                  setSecret(null);
                })
                .catch((error: unknown) => {
                  setMessage(
                    error instanceof Error ? error.message : 'The card could not be saved.',
                  );
                })
                .finally(() => setBusy(false));
            }}
          >
            {busy ? 'Saving…' : 'Save card'}
          </button>
        </div>
      ) : null}

      {message ? (
        <p role="alert" className="text-sm text-red-700">
          {message}
        </p>
      ) : null}
    </div>
  );
}
