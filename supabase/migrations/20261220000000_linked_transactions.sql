ALTER TABLE "public"."transactions"
  ADD COLUMN "parent" uuid REFERENCES "public"."transactions" ("id") ON DELETE SET NULL;

CREATE INDEX "transactions_parent_idx" ON "public"."transactions" ("parent");
