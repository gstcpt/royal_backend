/* eslint-disable no-console */
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function main() {
  const marsa = await prisma.warehouse.findFirst({
    where: { OR: [{ code: 'WH-MARSA' }, { name: { contains: 'Marsa', mode: 'insensitive' } }] },
  });
  const central = await prisma.warehouse.findFirst({
    where: { OR: [{ code: 'WH-CENTRAL' }, { isDefault: true }] },
  });

  if (!marsa || !central) {
    throw new Error(
      `Warehouses not found: marsa=${Boolean(marsa)} central=${Boolean(central)}`,
    );
  }

  const marsaStocks = await prisma.stock.findMany({
    where: { warehouseId: marsa.id },
    include: {
      variant: {
        include: {
          product: {
            include: {
              category: { select: { name: true } },
            },
          },
        },
      },
    },
    orderBy: { variantId: 'asc' },
  });

  console.log(
    `Found ${marsaStocks.length} stock rows in ${marsa.name} (${marsa.code}). Setting ${central.name} (${central.code}) = 2x...`,
  );

  const nowIso = new Date().toISOString();
  const marsaLines = [];
  const centralLines = [];
  let marsaTotalQty = 0;
  let centralTotalQty = 0;
  let marsaFinImpact = 0;
  let centralFinImpact = 0;

  for (let idx = 0; idx < marsaStocks.length; idx++) {
    const row = marsaStocks[idx];
    const marsaQty = Number(row.physicalQty || 0);
    const centralQty = marsaQty * 2;
    const prod = row.variant?.product;
    const sku = row.variant?.sku || prod?.sku || `SKU-${idx + 1}`;
    const name = `${prod?.name || 'Article'}${
      row.variant?.name && row.variant.name !== 'Standard' ? ` (${row.variant.name})` : ''
    }`;
    const categoryName = prod?.category?.name || 'Catalogue';
    const unitCostTnd = Number(
      prod?.basePrice || row.variant?.sellingPrice || prod?.sellingPrice || 0,
    );

    // Upsert WH-CENTRAL stock to exact 2x WH-MARSA
    const existingCentral = await prisma.stock.findUnique({
      where: {
        variantId_warehouseId: {
          variantId: row.variantId,
          warehouseId: central.id,
        },
      },
    });

    const centralBefore = existingCentral ? Number(existingCentral.physicalQty || 0) : 0;
    const centralStock = await prisma.stock.upsert({
      where: {
        variantId_warehouseId: {
          variantId: row.variantId,
          warehouseId: central.id,
        },
      },
      create: {
        variantId: row.variantId,
        warehouseId: central.id,
        physicalQty: centralQty,
        reservedQty: 0,
        incomingQty: 0,
        damagedQty: 0,
        returnedQty: 0,
        reorderPoint: row.reorderPoint ?? 5,
      },
      update: {
        physicalQty: centralQty,
      },
    });

    // Idempotent StockMovement for WH-MARSA (justification of initial quantity)
    const existingMarsaMov = await prisma.stockMovement.findFirst({
      where: { stockId: row.id, referenceId: 'INV-INIT-MARSA' },
      select: { id: true },
    });
    if (!existingMarsaMov) {
      await prisma.stockMovement.create({
        data: {
          stockId: row.id,
          type: 'ADJUSTMENT_IN',
          quantityDelta: marsaQty,
          quantityBefore: 0,
          quantityAfter: marsaQty,
          reason: 'Ajustement stock initial — Réserve Boutique La Marsa',
          referenceType: 'INVENTORY_ADJUSTMENT',
          referenceId: 'INV-INIT-MARSA',
          performedBy: 'SYSTEM_INIT',
          notes: 'Justification documentaire du stock initial existant',
        },
      });
    }

    // Idempotent StockMovement for WH-CENTRAL (2x La Marsa)
    const existingCentralMov = await prisma.stockMovement.findFirst({
      where: { stockId: centralStock.id, referenceId: 'INV-INIT-CENTRAL' },
      select: { id: true },
    });
    if (!existingCentralMov) {
      await prisma.stockMovement.create({
        data: {
          stockId: centralStock.id,
          type: 'ADJUSTMENT_IN',
          quantityDelta: centralQty - centralBefore,
          quantityBefore: centralBefore,
          quantityAfter: centralQty,
          reason: 'Ajustement stock initial — 2x Réserve Boutique La Marsa',
          referenceType: 'INVENTORY_ADJUSTMENT',
          referenceId: 'INV-INIT-CENTRAL',
          performedBy: 'SYSTEM_INIT',
          notes: 'Initialisation Entrepôt Central Principal = 2x La Marsa',
        },
      });
    }

    marsaTotalQty += marsaQty;
    centralTotalQty += centralQty;
    marsaFinImpact += marsaQty * unitCostTnd;
    centralFinImpact += centralQty * unitCostTnd;

    marsaLines.push({
      id: `init-marsa-${idx + 1}`,
      articleId: prod?.id || row.variantId,
      variantId: row.variantId,
      sku,
      name,
      categoryName,
      locationCode: `${marsa.code}/INIT`,
      unitCostTnd,
      theoreticalQty: 0,
      countedQty: marsaQty,
      notes: 'Stock initial justifié',
    });

    centralLines.push({
      id: `init-central-${idx + 1}`,
      articleId: prod?.id || row.variantId,
      variantId: row.variantId,
      sku,
      name,
      categoryName,
      locationCode: `${central.code}/INIT`,
      unitCostTnd,
      theoreticalQty: 0,
      countedQty: centralQty,
      notes: 'Stock initial central (2x La Marsa)',
    });
  }

  const invInitMarsa = {
    id: 'inv-init-marsa',
    reference: 'INV-INIT-MARSA',
    warehouseId: marsa.id,
    warehouseName: marsa.name,
    inventoryType: 'ANNUAL',
    scopeType: 'FULL_WAREHOUSE',
    scopeTarget: 'Stock Initial — Justification Quantités Existantes',
    status: 'COMPLETED',
    managerName: 'Master Root (Initialisation)',
    totalLines: marsaLines.length,
    totalCountedLines: marsaLines.length,
    netDeltaQty: marsaTotalQty,
    financialImpactTnd: Number(marsaFinImpact.toFixed(3)),
    createdAt: nowIso,
    closedAt: nowIso,
    lines: marsaLines,
  };

  const invInitCentral = {
    id: 'inv-init-central',
    reference: 'INV-INIT-CENTRAL',
    warehouseId: central.id,
    warehouseName: central.name,
    inventoryType: 'ANNUAL',
    scopeType: 'FULL_WAREHOUSE',
    scopeTarget: 'Stock Initial — 2x Quantités Réserve Boutique La Marsa',
    status: 'COMPLETED',
    managerName: 'Master Root (Initialisation)',
    totalLines: centralLines.length,
    totalCountedLines: centralLines.length,
    netDeltaQty: centralTotalQty,
    financialImpactTnd: Number(centralFinImpact.toFixed(3)),
    createdAt: nowIso,
    closedAt: nowIso,
    lines: centralLines,
  };

  const existingSetting = await prisma.settings.findUnique({
    where: { key: 'sys.inventoryDocuments' },
  });

  let existingDocs = [];
  if (existingSetting?.value) {
    try {
      const parsed = JSON.parse(existingSetting.value);
      if (Array.isArray(parsed)) existingDocs = parsed;
    } catch {
      existingDocs = [];
    }
  }

  const filteredDocs = existingDocs.filter(
    (d) => d?.id !== 'inv-init-marsa' && d?.id !== 'inv-init-central',
  );
  const nextDocs = [invInitCentral, invInitMarsa, ...filteredDocs];

  await prisma.settings.upsert({
    where: { key: 'sys.inventoryDocuments' },
    create: {
      key: 'sys.inventoryDocuments',
      value: JSON.stringify(nextDocs),
      group: 'system',
      updatedBy: 'SYSTEM_INIT',
    },
    update: {
      value: JSON.stringify(nextDocs),
      updatedBy: 'SYSTEM_INIT',
    },
  });

  console.log(
    JSON.stringify(
      {
        marsaWarehouse: { id: marsa.id, code: marsa.code, lines: marsaLines.length, totalQty: marsaTotalQty },
        centralWarehouse: { id: central.id, code: central.code, lines: centralLines.length, totalQty: centralTotalQty },
        inventoryDocsTotal: nextDocs.length,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
