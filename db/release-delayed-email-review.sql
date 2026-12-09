-- Free orders held solely by a technical delay. Preserve manually resolved reviews and customer-specific failures.
UPDATE order_reviews r
SET resolved_at=now(),updated_at=now(),resolution='Tự đóng cờ kỹ thuật do chậm gửi email'
FROM order_email_outbox j
WHERE j.order_id=r.order_id AND j.kind='receipt' AND j.status IN ('pending','sending','sent')
  AND r.reason='delivery_delayed' AND r.resolved_at IS NULL AND r.resolution IS NULL;
