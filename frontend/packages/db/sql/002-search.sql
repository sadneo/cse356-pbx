-- Trigram indexes for call-history search by partial phone number. Applied after Drizzle
-- migrations by `pnpm db:migrate`. Idempotent.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS call_logs_caller_trgm_idx
  ON public.call_logs USING gin (caller_number gin_trgm_ops);
CREATE INDEX IF NOT EXISTS call_logs_callee_trgm_idx
  ON public.call_logs USING gin (callee_number gin_trgm_ops);
