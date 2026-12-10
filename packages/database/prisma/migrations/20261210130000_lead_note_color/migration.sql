-- T-LEAD-NOTE-COLOR (2026-12-10, owner): "add red, yellow, green button without
-- text beside notes right side, if user click that button change the background
-- color of the notes".
--
-- One flag per lead. Three colours plus NONE, because a rep needs to clear a
-- flag they set by mistake and existing rows must not need a backfill.
--
-- Reversibility: the column drops cleanly (ALTER TABLE "Lead" DROP COLUMN
-- "noteColor"; DROP TYPE "LeadNoteColor") and nothing else references it - the
-- only reader is the lead detail card and the only writer is lead.update.

-- CreateEnum
CREATE TYPE "LeadNoteColor" AS ENUM ('NONE', 'RED', 'YELLOW', 'GREEN');

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN "noteColor" "LeadNoteColor" NOT NULL DEFAULT 'NONE';
