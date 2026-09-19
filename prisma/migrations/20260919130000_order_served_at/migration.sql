-- issue #162: POS "served" flag, idempotent (overwritten, not cleared, on repeat calls).
ALTER TABLE "orders" ADD COLUMN "served_at" TIMESTAMPTZ(6);
