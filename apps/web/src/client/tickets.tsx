import { useState } from "react";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { Button, Flex, Select, Table, Tag, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { orpc, queryClient } from "./api.ts";
import { ErrorNotice } from "./components.tsx";
import { ViewAccountButton } from "./operator.tsx";

type Status = "all" | "open" | "closed";
type Ticket = PublicApiOutputs["support"]["tickets"]["list"]["items"][number];

export function TicketList({ operator = false }: { operator?: boolean }) {
  const [status, setStatus] = useState<Status>(operator ? "open" : "all");
  const methods = operator ? orpc.operator.support.tickets : orpc.support.tickets;
  const tickets = useInfiniteQuery(
    methods.list.infiniteOptions({
      input: (cursor: string | undefined) => ({ status, limit: 20, cursor }),
      initialPageParam: undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      refetchInterval: operator ? 5000 : false,
    }),
  );
  return (
    <>
      <Flex gap="small" wrap>
        <Select<Status>
          aria-label="Ticket status"
          value={status}
          onChange={setStatus}
          virtual={false}
          options={[
            { value: "all", label: "All" },
            { value: "open", label: "Open" },
            { value: "closed", label: "Closed" },
          ]}
        />
        <Button disabled={tickets.isFetching} onClick={() => void tickets.refetch()}>
          Refresh
        </Button>
      </Flex>
      <ErrorNotice error={tickets.error} />
      <Table<Ticket>
        rowKey="id"
        pagination={false}
        loading={tickets.isPending}
        dataSource={tickets.data?.pages.flatMap((page) => page.items) ?? []}
        locale={{ emptyText: tickets.isPending ? "Loading tickets..." : "No tickets found." }}
        expandable={{
          expandedRowRender: (row) => <TicketDetail id={row.id} operator={operator} />,
        }}
        columns={[
          ...(operator
            ? [
                { title: "Business", dataIndex: "businessName" },
                {
                  title: "Account",
                  key: "account",
                  render: (_: unknown, row: Ticket) => (
                    <ViewAccountButton businessId={row.businessId} />
                  ),
                },
              ]
            : []),
          { title: "Subject", dataIndex: "subject" },
          { title: "Opened by", dataIndex: ["openedBy", "name"] },
          {
            title: "Status",
            dataIndex: "status",
            render: (value: "open" | "closed") => (
              <Tag color={value === "open" ? "blue" : "default"}>
                {value === "open" ? "Open" : "Closed"}
              </Tag>
            ),
          },
          {
            title: "Created",
            dataIndex: "createdAt",
            render: (value: string) => new Date(value).toLocaleString(),
          },
        ]}
      />
      {tickets.hasNextPage && (
        <Button disabled={tickets.isFetching} onClick={() => void tickets.fetchNextPage()}>
          Load more
        </Button>
      )}
    </>
  );
}

function TicketDetail({ id, operator }: { id: string; operator: boolean }) {
  const methods = operator ? orpc.operator.support.tickets : orpc.support.tickets;
  const ticket = useQuery(methods.get.queryOptions({ input: { id } }));
  const close = useMutation(
    orpc.support.tickets.close.mutationOptions({
      onSuccess: () => queryClient.invalidateQueries({ queryKey: orpc.support.tickets.key() }),
    }),
  );
  return (
    <>
      <ErrorNotice error={ticket.error ?? close.error} />
      {ticket.isPending && <p>Loading ticket...</p>}
      {ticket.data && (
        <>
          <Typography.Paragraph className="ticket-description">
            {ticket.data.description}
          </Typography.Paragraph>
          {ticket.data.closedAt && <p>Closed {new Date(ticket.data.closedAt).toLocaleString()}</p>}
          {!operator && ticket.data.status === "open" && (
            <Button disabled={close.isPending} onClick={() => close.mutate({ id })}>
              Close ticket
            </Button>
          )}
        </>
      )}
    </>
  );
}
