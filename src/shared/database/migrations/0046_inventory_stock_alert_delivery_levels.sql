DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'inventory_stock_alert_deliveries'::regclass
      AND conname = 'inventory_stock_alert_episode_unique'
  ) THEN
    RETURN;
  END IF;

  ALTER TABLE inventory_stock_alert_deliveries
    DROP CONSTRAINT inventory_stock_alert_episode_unique,
    ADD CONSTRAINT inventory_stock_alert_episode_level_unique
      UNIQUE (company_id, inventory_item_id, owner_phone_id, level);

  -- Recupera envios do código antigo enquanto o produto ainda está no mesmo
  -- episódio. Reconstrói o saldo a cada movimento usando os deltas posteriores.
  WITH low_items AS (
    SELECT id, company_id, current_stock, min_stock
    FROM inventory_items
    WHERE current_stock <= min_stock
  ), stock_history AS (
    SELECT i.id, i.company_id, i.min_stock, m.created_at,
      i.current_stock - COALESCE(sum(sum(m.stock_delta)) OVER (
        PARTITION BY i.company_id, i.id ORDER BY m.created_at DESC
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ), 0) AS stock_after
    FROM low_items i
    JOIN inventory_movements m ON m.company_id = i.company_id AND m.item_id = i.id
    GROUP BY i.id, i.company_id, i.current_stock, i.min_stock, m.created_at
  ), last_healthy_stock AS (
    SELECT id, company_id, max(created_at) AS created_at
    FROM stock_history WHERE stock_after > min_stock
    GROUP BY id, company_id
  )
  INSERT INTO inventory_stock_alert_deliveries (company_id, inventory_item_id, owner_phone_id, level)
  SELECT DISTINCT i.company_id, i.id, owner.id,
    CASE
      WHEN log.metadata->>'level' IN ('CRITICAL', 'EMPTY') THEN log.metadata->>'level'
      WHEN COALESCE(history.stock_after, i.current_stock) = 0 THEN 'EMPTY'
      ELSE 'CRITICAL'
    END
  FROM ai_usage_logs log
  JOIN company_owner_phones owner ON owner.company_id = log.tenant_id
    AND owner.id::text = log.metadata->>'ownerPhoneId'
  JOIN low_items i ON i.company_id = log.tenant_id AND log.metadata->'productIds' ? i.id::text
  LEFT JOIN last_healthy_stock healthy ON healthy.company_id = i.company_id AND healthy.id = i.id
  LEFT JOIN LATERAL (
    SELECT stock_after FROM stock_history h
    WHERE h.company_id = i.company_id AND h.id = i.id AND h.created_at <= log.created_at
    ORDER BY h.created_at DESC LIMIT 1
  ) history ON true
  WHERE log.model = 'owner-low-stock-alert'
    AND (healthy.created_at IS NULL OR log.created_at > healthy.created_at)
  ON CONFLICT DO NOTHING;
END;
$$;
