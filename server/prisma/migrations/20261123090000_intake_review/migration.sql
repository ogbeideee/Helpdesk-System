ALTER TABLE "EmailTriageDecision" ADD COLUMN "intent" TEXT,
  ADD COLUMN "inputTokens" INTEGER, ADD COLUMN "outputTokens" INTEGER;
CREATE TABLE "EmailIntakeReview" (
  "id" SERIAL PRIMARY KEY,
  "messageKey" TEXT NOT NULL UNIQUE,
  "payload" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'pending',
  "reasonCode" TEXT NOT NULL,
  "channel" TEXT,
  "ticketId" INTEGER,
  "reviewedBy" INTEGER,
  "reviewNote" TEXT,
  "leaseUntil" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedAt" TIMESTAMP(3)
);
CREATE INDEX "EmailIntakeReview_state_createdAt_idx" ON "EmailIntakeReview"("state", "createdAt");
