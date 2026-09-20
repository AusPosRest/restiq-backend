-- Kitchen ticket "preparing" step (issue #166): a cook tapping START moves a
-- ticket queued -> preparing before bump ("ready") - a middle status between
-- the two that already exist, plus the started_at stamp and TicketEvent
-- type that record it. Neither new enum value is used inside this same
-- transaction (Postgres forbids that), so this is safe alongside the
-- ADD COLUMN below.
ALTER TYPE "TicketStatus" ADD VALUE 'preparing';
ALTER TYPE "TicketEventType" ADD VALUE 'started';
ALTER TABLE "tickets" ADD COLUMN "started_at" TIMESTAMPTZ(6);
