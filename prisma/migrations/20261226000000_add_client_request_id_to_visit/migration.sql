-- AlterTable: add clientRequestId to VisitRecord (nullable; old app versions don't send it)
ALTER TABLE "VisitRecord" ADD COLUMN "clientRequestId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "VisitRecord_clientRequestId_key" ON "VisitRecord"("clientRequestId");
