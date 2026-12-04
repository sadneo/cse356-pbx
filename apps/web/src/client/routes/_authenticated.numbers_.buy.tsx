import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Button, Popconfirm, Table, Typography } from "antd";
import { z } from "zod";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Page } from "../components.tsx";
import { FlashSaleNotice } from "../flash-sale.tsx";
import { useAppForm, useSubmission } from "../forms.tsx";

export const Route = createFileRoute("/_authenticated/numbers_/buy")({ component: BuyNumber });

type Available = PublicApiOutputs["numbers"]["available"]["items"][number];
type Search = { country: string; kind: "local" | "toll_free"; areaCode?: string; city?: string };

function BuyNumber() {
  const { actor } = Route.useRouteContext();
  const admin = actor.role === "admin";
  const navigate = useNavigate();
  const [search, setSearch] = useState<Search>();
  const results = useQuery({
    ...orpc.numbers.available.queryOptions({ input: search ?? { country: "US" } }),
    enabled: search !== undefined,
    staleTime: 0,
  });
  const catalog = useQuery(orpc.catalog.queryOptions({ input: {}, refetchInterval: 15_000 }));
  const { error, submit } = useSubmission();
  const [buying, setBuying] = useState<string>();
  // One purchase ID per offer, so retrying after a lost response reuses the same purchase.
  const requests = useRef(new Map<string, string>());

  const form = useAppForm({
    defaultValues: { country: "US", kind: "local", areaCode: "", city: "" },
    validators: {
      onSubmit: z.object({
        country: z.string().regex(/^[A-Za-z]{2}$/, "Use a 2-letter country code, e.g. US"),
        kind: z.enum(["local", "toll_free"]),
        areaCode: z.string().regex(/^\d{0,5}$/, "Use up to 5 digits"),
        city: z.string().max(100),
      }),
    },
    onSubmit: ({ value }) => {
      setSearch({
        country: value.country.toUpperCase(),
        kind: value.kind === "toll_free" ? "toll_free" : "local",
        ...(value.areaCode && { areaCode: value.areaCode }),
        ...(value.city.trim() && { city: value.city.trim() }),
      });
    },
  });

  const price = (kind: Available["kind"]) =>
    catalog.data &&
    (kind === "local" ? catalog.data.phoneNumbers.local : catalog.data.phoneNumbers.tollFree);
  const sale = catalog.data?.flashSale;
  const regularPrice = (kind: Available["kind"]) =>
    sale && (kind === "local" ? sale.regularPrices.localNumber : sale.regularPrices.tollFreeNumber);

  async function buy(offer: Available) {
    setBuying(offer.availableDidId);
    await submit(async () => {
      let requestId = requests.current.get(offer.availableDidId);
      if (!requestId) {
        requestId = crypto.randomUUID();
        requests.current.set(offer.availableDidId, requestId);
      }
      const order = await api.numbers.purchase({ requestId, availableDidId: offer.availableDidId });
      await navigate({ to: "/numbers/orders/$id", params: { id: order.id } });
    });
    setBuying(undefined);
  }

  return (
    <Page>
      <Typography.Title level={2}>Buy a phone number</Typography.Title>
      <Link to="/numbers">Back to phone numbers</Link>
      <FlashSaleNotice catalog={catalog.data} />
      <form.AppForm>
        <form.Form submit="Search numbers" pending="Searching...">
          <form.AppField name="country">
            {(field) => <field.Input label="Country code" required />}
          </form.AppField>
          <form.AppField name="kind">
            {(field) => (
              <field.Select
                label="Number type"
                options={[
                  { value: "local", label: "Local" },
                  { value: "toll_free", label: "Toll-free" },
                ]}
              />
            )}
          </form.AppField>
          <form.AppField name="areaCode">
            {(field) => <field.Input label="Area code or toll-free prefix (optional)" />}
          </form.AppField>
          <form.AppField name="city">
            {(field) => <field.Input label="City or region (optional)" />}
          </form.AppField>
        </form.Form>
      </form.AppForm>
      <ErrorNotice error={results.error ?? catalog.error ?? error} />
      {search && (
        <Table
          rowKey="availableDidId"
          pagination={false}
          loading={results.isFetching}
          dataSource={results.data?.items ?? []}
          locale={{ emptyText: "No numbers match. Try another area code or city." }}
          columns={[
            { title: "Number", dataIndex: "number" },
            {
              title: "Area",
              key: "area",
              render: (_, offer: Available) => `${offer.areaName} (${offer.areaCode})`,
            },
            {
              title: "Price",
              dataIndex: "kind",
              render: (kind: Available["kind"]) =>
                sale?.active
                  ? `$${price(kind)} this period; then $${regularPrice(kind)} / 7 days`
                  : price(kind)
                    ? `$${price(kind)} / 7 days`
                    : "-",
            },
            ...(admin
              ? [
                  {
                    title: "Buy",
                    key: "buy",
                    render: (_: unknown, offer: Available) => (
                      <Popconfirm
                        title={`Buy ${offer.number}?`}
                        description={
                          sale?.active
                            ? `$${price(offer.kind)} per 7 days through the current billing period, prorated, then $${regularPrice(offer.kind)} per 7 days.`
                            : `$${price(offer.kind) ?? "-"} per 7 days. The first charge is prorated to the end of the current billing period and charged to your saved card.`
                        }
                        okText="Buy number"
                        cancelText="Cancel"
                        onConfirm={() => void buy(offer)}
                      >
                        <Button
                          type="primary"
                          size="small"
                          loading={buying === offer.availableDidId}
                          disabled={buying !== undefined && buying !== offer.availableDidId}
                        >
                          Buy
                        </Button>
                      </Popconfirm>
                    ),
                  },
                ]
              : []),
          ]}
        />
      )}
      <Typography.Text type="secondary">
        {admin
          ? "Numbers are not reserved while you search; another buyer may take one first."
          : "Only a business administrator can buy numbers."}
      </Typography.Text>
    </Page>
  );
}
