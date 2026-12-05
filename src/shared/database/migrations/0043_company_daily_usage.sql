CREATE TABLE IF NOT EXISTS "company_daily_usage" (
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "local_date" date NOT NULL,
  "kind" varchar(24) NOT NULL,
  "count" integer NOT NULL CHECK ("count" > 0),
  PRIMARY KEY ("company_id", "local_date", "kind")
);
