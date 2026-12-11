-- Índices compostos multi-tenant (company_id sempre na primeira coluna) para acelerar listagens
-- de Financeiro, Clientes, Estoque, Pagamentos e WhatsApp sem alterar regras de negócio ou isolamento.

CREATE INDEX IF NOT EXISTS "finance_orders_company_status_date_idx"
  ON "finance_orders" ("company_id", "status", "order_date");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "finance_orders_company_appointment_idx"
  ON "finance_orders" ("company_id", "appointment_id")
  WHERE "appointment_id" IS NOT NULL;
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "finance_order_payments_company_paid_at_idx"
  ON "finance_order_payments" ("company_id", "paid_at");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "expenses_company_status_due_idx"
  ON "expenses" ("company_id", "status", "due_date");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "clients_company_last_visit_idx"
  ON "clients" ("company_id", "last_visit_at");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "clients_company_birth_date_idx"
  ON "clients" ("company_id", "birth_date");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "inventory_items_company_low_stock_idx"
  ON "inventory_items" ("company_id", "name")
  WHERE "is_active" = true AND "current_stock" <= "min_stock";
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "payment_charges_company_status_paid_at_idx"
  ON "payment_charges" ("company_id", "status", "paid_at");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "payment_charges_company_ref_status_idx"
  ON "payment_charges" ("company_id", "reference_type", "status");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "whatsapp_messages_company_sender_sent_idx"
  ON "whatsapp_messages" ("company_id", "sender_type", "sent_at");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "whatsapp_conversations_company_active_last_msg_idx"
  ON "whatsapp_conversations" ("company_id", "last_message_at")
  WHERE "deleted_at" IS NULL;
