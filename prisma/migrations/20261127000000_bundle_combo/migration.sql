-- CreateTable
CREATE TABLE "BundleCombo" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "bundleProductId" TEXT NOT NULL,
    "comboKey" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "components" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BundleCombo_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BundleCombo_shop_bundleProductId_comboKey_key" ON "BundleCombo"("shop", "bundleProductId", "comboKey");

-- CreateIndex
CREATE INDEX "BundleCombo_shop_lastUsedAt_idx" ON "BundleCombo"("shop", "lastUsedAt");
