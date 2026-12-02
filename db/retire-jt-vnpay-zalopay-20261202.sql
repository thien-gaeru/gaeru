-- Preserve shipment and payment history; disconnect retired checkout methods.
UPDATE shipping_carrier_connections
SET enabled = false, verified_at = NULL, verification_nonce = NULL,
    verified_protocol = NULL, verified_environment = NULL, verification_scope = NULL, updated_at = now()
WHERE carrier_id = 'jt';

UPDATE payment_channel_connections
SET enabled = false, verification_nonce = NULL, updated_at = now()
WHERE channel_id IN ('vnpay', 'zalopay');
