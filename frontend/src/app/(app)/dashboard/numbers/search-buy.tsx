"use client";

import { useState } from "react";
import { ActionForm } from "@/components/action-form";
import { useNotice } from "@/components/notice";
import { Field, buttonClass, inputClass, selectBase, selectClass } from "@/components/ui";
import { buyNumberAction } from "./actions";

interface AvailableDid {
  id: string;
  e164: string;
  kind: string;
  country: string;
  region: string;
  city: string;
  areaCode: string;
  skuId: string;
}

export function SearchBuy({
  flows,
}: {
  flows: { id: string; name: string; publishedVersion: number | null }[];
}) {
  const [rows, setRows] = useState<AvailableDid[]>([]);
  const { notify } = useNotice();
  const [busy, setBusy] = useState(false);

  return (
    <div className="space-y-4">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const params = new URLSearchParams();
          const country = String(data.get("country") ?? "US");
          const areaCode = String(data.get("areaCode") ?? "").trim();
          const kind = String(data.get("kind") ?? "");
          params.set("country", country);
          if (areaCode) params.set("areaCode", areaCode);
          if (kind === "local" || kind === "toll_free") params.set("kind", kind);
          setBusy(true);
          void fetch(`/api/v1/numbers/available?${params.toString()}`)
            .then(async (response) => {
              const body = (await response.json()) as {
                available?: AvailableDid[];
                error?: string;
              };
              if (!response.ok) throw new Error(body.error ?? "Search failed.");
              setRows(body.available ?? []);
            })
            .catch((cause: unknown) => {
              notify("error", cause instanceof Error ? cause.message : "Search failed.");
              setRows([]);
            })
            .finally(() => setBusy(false));
        }}
      >
        <Field label="Country">
          <input name="country" defaultValue="US" maxLength={8} className={`${inputClass} w-24`} />
        </Field>
        <Field label="Area code">
          <input
            name="areaCode"
            placeholder="555"
            inputMode="numeric"
            className={`${inputClass} w-28`}
          />
        </Field>
        <Field label="Kind">
          <select name="kind" defaultValue="" className={`${selectBase} w-36 py-2`}>
            <option value="">Any</option>
            <option value="local">Local</option>
            <option value="toll_free">Toll-free</option>
          </select>
        </Field>
        <button type="submit" disabled={busy} className={buttonClass.primary}>
          {busy ? "Searching…" : "Search"}
        </button>
      </form>

      {rows.length === 0 ? (
        <p className="text-sm text-slate-600">
          Search the DID provider (or local 555 stock when the provider key is unset), then buy a
          number.
        </p>
      ) : (
        <ul className="space-y-3">
          {rows.map((row) => (
            <li
              key={row.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-slate-200 px-3 py-2"
            >
              <div className="text-sm">
                <p className="font-mono text-slate-900">{row.e164}</p>
                <p className="text-xs text-slate-500">
                  {row.kind} · {row.city || row.region || row.country}
                </p>
              </div>
              <ActionForm
                action={buyNumberAction}
                submitLabel="Buy"
                pendingLabel="Buying…"
                variant="secondary"
                inline
              >
                <input type="hidden" name="availableDidId" value={row.id} />
                <input type="hidden" name="skuId" value={row.skuId} />
                <input type="hidden" name="kind" value={row.kind} />
                <input type="hidden" name="label" value={row.city || row.region || ""} />
                <select
                  name="flowId"
                  defaultValue=""
                  aria-label="Call flow"
                  className={selectClass}
                >
                  <option value="">No call flow yet</option>
                  {flows.map((flow) => (
                    <option key={flow.id} value={flow.id}>
                      {flow.name}
                      {flow.publishedVersion === null ? " (not published)" : ""}
                    </option>
                  ))}
                </select>
              </ActionForm>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
