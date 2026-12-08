ALTER TABLE "stock_movements"
ADD COLUMN "idempotencyKey" TEXT;

CREATE UNIQUE INDEX "stock_movements_idempotencyKey_key"
ON "stock_movements"("idempotencyKey");
