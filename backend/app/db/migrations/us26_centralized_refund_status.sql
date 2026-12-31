-- Fonte única para decidir se todos os estornos de um pedido terminaram.
CREATE OR REPLACE FUNCTION cerrado_refund_status(p_order_id UUID)
RETURNS VARCHAR(24)
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1
      FROM refund_outbox
      WHERE order_id = p_order_id
        AND status <> 'REFUNDED'
    ) AND EXISTS (
      SELECT 1
      FROM refund_outbox
      WHERE order_id = p_order_id
    )
    THEN 'REFUNDED'
    ELSE 'PENDING'
  END;
$$;
