UPDATE "billing"."accounts" SET "policy_published" = false WHERE "status" = 'past_due';
