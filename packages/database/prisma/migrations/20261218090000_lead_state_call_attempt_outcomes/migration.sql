-- Call-attempt outcomes (owner, 2026-12-18): RNR and Unresponsive as two distinct
-- statuses, plus Call back with a follow-up date.
--
-- ONLY the enum additions live in this file. Postgres refuses to USE a value in the
-- transaction that created it (55P04), and Prisma wraps each migration in one, so
-- the column, the defaults and anything that mentions these values go in the next
-- migration.
--
-- RNR already existed; it was TERMINAL, which is why a rep could not call the
-- number again after a ring-out. That is a state-machine rule, not a column, so it
-- changes in code (leads.state-machine.ts) rather than here.
ALTER TYPE "LeadState" ADD VALUE IF NOT EXISTS 'UNRESPONSIVE';
ALTER TYPE "LeadState" ADD VALUE IF NOT EXISTS 'CALL_BACK';
