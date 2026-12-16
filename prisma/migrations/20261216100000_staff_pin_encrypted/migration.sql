-- restiq-backend#344: an encrypted, readable copy of a staff member's POS PIN (AES-256-GCM, key in
-- STAFF_PIN_KEY, never in the database) so the owner console can show it. pin_hash still does sign-in.
-- Additive and nullable: PINs issued before this stay unviewable until reset. The table's RLS policy
-- is row-level, so the new column needs no policy or grant change.
ALTER TABLE "staff_users" ADD COLUMN "pin_encrypted" TEXT;
