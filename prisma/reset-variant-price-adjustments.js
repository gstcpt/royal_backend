/* eslint-disable no-console */
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function main() {
  const beforeCount = await prisma.productVariant.count();
  const updatedRows = await prisma.$executeRawUnsafe(`
    UPDATE product_variants
    SET "sellingPrice" = NULL,
        "attributesJson" = jsonb_set(COALESCE("attributesJson", '{}'::jsonb), '{priceAdjustment}', '0'::jsonb, true),
        "updatedAt" = NOW();
  `);

  const remainingNonNull = await prisma.productVariant.count({
    where: { sellingPrice: { not: null } },
  });
  const remainingNonZero = await prisma.$queryRawUnsafe(`
    SELECT COUNT(*)::int AS cnt
    FROM product_variants
    WHERE COALESCE(("attributesJson"->>'priceAdjustment')::numeric, 0) <> 0;
  `);

  console.log(
    JSON.stringify(
      {
        totalVariants: beforeCount,
        updatedRows: Number(updatedRows),
        remainingNonNullSellingPrice: remainingNonNull,
        remainingNonZeroPriceAdjustment: Number(remainingNonZero?.[0]?.cnt ?? 0),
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
