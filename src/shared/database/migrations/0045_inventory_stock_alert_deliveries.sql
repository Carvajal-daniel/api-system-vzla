CREATE TABLE IF NOT EXISTS inventory_stock_alert_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  inventory_item_id uuid NOT NULL,
  owner_phone_id uuid NOT NULL REFERENCES company_owner_phones(id) ON DELETE CASCADE,
  level text NOT NULL CHECK (level IN ('CRITICAL', 'EMPTY')),
  CONSTRAINT inventory_stock_alert_item_fk
    FOREIGN KEY (company_id, inventory_item_id)
    REFERENCES inventory_items(company_id, id) ON DELETE CASCADE,
  CONSTRAINT inventory_stock_alert_episode_unique
    UNIQUE (company_id, inventory_item_id, owner_phone_id)
);

CREATE OR REPLACE FUNCTION reset_inventory_stock_alert_deliveries()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM inventory_stock_alert_deliveries
  WHERE company_id = NEW.company_id AND inventory_item_id = NEW.id;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER inventory_items_reset_stock_alerts
AFTER UPDATE OF current_stock, min_stock ON inventory_items
FOR EACH ROW
WHEN (OLD.current_stock <= OLD.min_stock AND NEW.current_stock > NEW.min_stock)
EXECUTE FUNCTION reset_inventory_stock_alert_deliveries();
