-- Account snapshots now carry the time zone; the policy scan republishes every account.
UPDATE "billing"."accounts" SET "policy_published" = false;
