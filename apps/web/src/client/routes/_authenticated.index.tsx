import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/_authenticated/")({
  component: () => (
    <section>
      <h2>Dashboard</h2>
      <p>Manage your business's extensions, members, and call history.</p>
    </section>
  ),
});
