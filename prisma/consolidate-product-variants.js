/* eslint-disable no-console */
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

const COLOR_MAP = [
  { regex: /\bvert\s*d['’]?eau\b/i, label: "Vert d'Eau", hex: '#6EE7B7' },
  { regex: /\bbleu\s*ciel\b/i, label: 'Bleu Ciel', hex: '#38BDF8' },
  { regex: /\bbleu\s*nuit\b/i, label: 'Bleu Nuit', hex: '#1E3A8A' },
  { regex: /\brose\s*gold\b/i, label: 'Rose Gold', hex: '#E11D48' },
  { regex: /\bgris\s*anthracite\b/i, label: 'Gris Anthracite', hex: '#374151' },
  { regex: /\bnoir\b|\bnoire\b/i, label: 'Noir', hex: '#171717' },
  { regex: /\bblanc\b|\bblanche\b/i, label: 'Blanc', hex: '#FFFFFF' },
  { regex: /\brouge\b/i, label: 'Rouge', hex: '#DC2626' },
  { regex: /\bbleu\b|\bbleue\b/i, label: 'Bleu', hex: '#2563EB' },
  { regex: /\brose\b/i, label: 'Rose', hex: '#EC4899' },
  { regex: /\bvert\b|\bverte\b/i, label: 'Vert', hex: '#16A34A' },
  { regex: /\bgris\b|\bgrise\b/i, label: 'Gris', hex: '#6B7280' },
  { regex: /\bbeige\b/i, label: 'Beige', hex: '#D6C7B2' },
  { regex: /\borange\b/i, label: 'Orange', hex: '#EA580C' },
  { regex: /\bjaune\b/i, label: 'Jaune', hex: '#EAB308' },
  { regex: /\bargent\b|\bargent[eé]\b/i, label: 'Argent', hex: '#C0C0C0' },
  { regex: /\binox\b/i, label: 'Inox', hex: '#9CA3AF' },
  { regex: /\bviolet\b|\bviolette\b/i, label: 'Violet', hex: '#7C3AED' },
  { regex: /\bmarron\b/i, label: 'Marron', hex: '#78350F' },
  { regex: /\bturquoise\b/i, label: 'Turquoise', hex: '#06B6D4' },
  { regex: /\bbordeaux\b/i, label: 'Bordeaux', hex: '#881337' },
  { regex: /\bcorail\b/i, label: 'Corail', hex: '#FB7185' },
  { regex: /\bcr[eè]me\b/i, label: 'Crème', hex: '#FEF3C7' },
  { regex: /\btaupe\b/i, label: 'Taupe', hex: '#8B7D7B' },
  { regex: /\bdor[eé]\b/i, label: 'Doré', hex: '#C59B27' },
  { regex: /\bor\b/i, label: 'Or', hex: '#C59B27' },
];

const ALL_COLOR_WORDS_REGEX = new RegExp(
  '(?:\\s*[-–—,/]\\s*|\\s+)(?:' +
    COLOR_MAP.map((c) => c.regex.source).join('|') +
    ')(?:\\s*[-–—,/]\\s*|\\s*$)',
  'gi',
);

function extractColorFromText(text) {
  const str = String(text || '');
  for (const c of COLOR_MAP) {
    if (c.regex.test(str)) {
      return { label: c.label, hex: c.hex };
    }
  }
  return null;
}

function stripColorFromName(name) {
  let out = String(name || '');
  for (const c of COLOR_MAP) {
    out = out.replace(new RegExp(`\\s*[-–—,/]?\\s*${c.regex.source}`, 'gi'), '');
  }
  out = out
    .replace(/\s*[-–—,/]\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return out || String(name || '').trim();
}

function extractSkuModelStem(sku) {
  const s = String(sku || '').trim().toUpperCase();
  if (!s) return '';
  // 1) Strip explicit hyphenated color suffix at end: -B, -R, -N, -G, -A, -W, -BL, -NR, -RS, -RG, -GR, -OR, -JN, -VR, -NOIR, -BLANC, -BLEU, -ROUGE, -ROSE, -GRIS, -ARGENT, -BEIGE, -INOX
  let stem = s.replace(/-(?:NOIR|BLANC|BLEU|ROUGE|ROSE|GRIS|ARGENT|BEIGE|INOX|ORANGE|JAUNE|VERT|BL|NR|RS|RG|GR|OR|JN|VR|B|R|N|G|A|W)$/i, '');
  if (stem !== s) return stem;
  // 2) Strip trailing color letter(s) directly after a digit: e.g. F-45500G -> F-45500, KD1097B -> KD1097, KD1097OR -> KD1097, KM2141N -> KM2141
  // Only match standard color suffixes (B, R, N, G, W, BL, NR, RS, RG, GR, OR) immediately following a digit
  stem = s.replace(/(?<=\d)(?:OR|BL|NR|RS|RG|GR|B|R|N|G|W)$/i, '');
  return stem;
}

function extractColorFromSku(sku) {
  const s = String(sku || '').trim().toUpperCase();
  if (/(?:-|(?<=\d))(?:NOIR|NR|N)$/i.test(s)) return { label: 'Noir', hex: '#171717' };
  if (/(?:-|(?<=\d))(?:BLANC|BL|W)$/i.test(s)) return { label: 'Blanc', hex: '#FFFFFF' };
  if (/(?:-|(?<=\d))(?:BLEU|B)$/i.test(s)) return { label: 'Bleu', hex: '#2563EB' };
  if (/(?:-|(?<=\d))(?:GRIS|GR|G)$/i.test(s)) return { label: 'Gris', hex: '#6B7280' };
  if (/(?:-|(?<=\d))(?:ORANGE|OR)$/i.test(s)) return { label: 'Orange', hex: '#EA580C' };
  if (/(?:-|(?<=\d))(?:ARGENT|A)$/i.test(s)) return { label: 'Argent', hex: '#C0C0C0' };
  if (/(?:-|(?<=\d))(?:ROUGE|RG)$/i.test(s)) return { label: 'Rouge', hex: '#DC2626' };
  if (/(?:-|(?<=\d))(?:ROSE|RS)$/i.test(s)) return { label: 'Rose', hex: '#EC4899' };
  if (/(?:-|(?<=\d))(?:VERT|VR)$/i.test(s)) return { label: 'Vert', hex: '#16A34A' };
  if (/(?:-|(?<=\d))(?:JAUNE|JN)$/i.test(s)) return { label: 'Jaune', hex: '#EAB308' };
  return null;
}

function normalizeBaseKey(name) {
  return stripColorFromName(name).toLowerCase();
}

function resolveColorInfo(variant, productName, productSku) {
  const attrs = (variant?.attributesJson && typeof variant.attributesJson === 'object')
    ? variant.attributesJson
    : {};
  const existingColor = attrs.color || attrs.couleur || '';
  const fromExisting = existingColor ? extractColorFromText(existingColor) : null;
  const fromProdName = extractColorFromText(productName || '');
  const fromVarName = extractColorFromText(variant?.name || '');
  const fromSku = extractColorFromSku(productSku || variant?.sku || '');

  const label = fromProdName?.label || fromVarName?.label || fromSku?.label || existingColor || '';
  const hex =
    fromProdName?.hex ||
    fromVarName?.hex ||
    fromSku?.hex ||
    attrs.colorHex ||
    fromExisting?.hex ||
    undefined;
  return { label, hex };
}

function buildCleanVariantName(variant, colorLabel) {
  const attrs = (variant?.attributesJson && typeof variant.attributesJson === 'object')
    ? variant.attributesJson
    : {};
  const size = attrs.size || attrs.capacite || '';
  const power = attrs.power || attrs.configuration || '';
  const parts = [];
  if (colorLabel) parts.push(colorLabel);
  if (size) parts.push(size);
  if (power && power !== 'Standard') parts.push(power);
  if (parts.length > 0) return parts.join(' • ');
  return variant?.name || 'Standard';
}

async function safeRepointProductId(childId, parentId) {
  // 1. OrderItems & CartItems (non-unique on productId alone, though CartItem has @@unique([cartId, productId, variantId]))
  await prisma.orderItem.updateMany({
    where: { productId: childId },
    data: { productId: parentId },
  });

  const childCartItems = await prisma.cartItem.findMany({ where: { productId: childId } });
  for (const ci of childCartItems) {
    const dup = ci.variantId
      ? await prisma.cartItem.findUnique({
          where: {
            cartId_productId_variantId: {
              cartId: ci.cartId,
              productId: parentId,
              variantId: ci.variantId,
            },
          },
        })
      : null;
    if (dup) {
      await prisma.cartItem.update({
        where: { id: dup.id },
        data: { quantity: dup.quantity + ci.quantity },
      });
      await prisma.cartItem.delete({ where: { id: ci.id } });
    } else {
      await prisma.cartItem.update({
        where: { id: ci.id },
        data: { productId: parentId },
      });
    }
  }

  // 2. Wishlist (@@unique([customerId, productId, variantId]))
  const wishItems = await prisma.wishlist.findMany({ where: { productId: childId } });
  for (const w of wishItems) {
    const dup = w.variantId
      ? await prisma.wishlist.findUnique({
          where: {
            customerId_productId_variantId: {
              customerId: w.customerId,
              productId: parentId,
              variantId: w.variantId,
            },
          },
        })
      : await prisma.wishlist.findFirst({
          where: { customerId: w.customerId, productId: parentId, variantId: null },
        });
    if (dup) {
      await prisma.wishlist.delete({ where: { id: w.id } });
    } else {
      await prisma.wishlist.update({ where: { id: w.id }, data: { productId: parentId } });
    }
  }

  // 3. Review (@@unique([productId, customerId]))
  const reviews = await prisma.review.findMany({ where: { productId: childId } });
  for (const r of reviews) {
    const dup = await prisma.review.findUnique({
      where: { productId_customerId: { productId: parentId, customerId: r.customerId } },
    });
    if (dup) {
      await prisma.review.delete({ where: { id: r.id } });
    } else {
      await prisma.review.update({ where: { id: r.id }, data: { productId: parentId } });
    }
  }

  // 4. ProductLike & Favorite (@@unique([productId, customerId]))
  const likes = await prisma.productLike.findMany({ where: { productId: childId } });
  for (const lk of likes) {
    const dup = await prisma.productLike.findUnique({
      where: { productId_customerId: { productId: parentId, customerId: lk.customerId } },
    });
    if (dup) {
      await prisma.productLike.delete({ where: { id: lk.id } });
    } else {
      await prisma.productLike.update({ where: { id: lk.id }, data: { productId: parentId } });
    }
  }

  const favs = await prisma.favorite.findMany({ where: { productId: childId } });
  for (const fv of favs) {
    const dup = await prisma.favorite.findUnique({
      where: { productId_customerId: { productId: parentId, customerId: fv.customerId } },
    });
    if (dup) {
      await prisma.favorite.delete({ where: { id: fv.id } });
    } else {
      await prisma.favorite.update({ where: { id: fv.id }, data: { productId: parentId } });
    }
  }

  // 5. ProductQuestion
  await prisma.productQuestion.updateMany({
    where: { productId: childId },
    data: { productId: parentId },
  });

  // 6. ProductAnalytics (@@unique([productId, date]))
  const analytics = await prisma.productAnalytics.findMany({ where: { productId: childId } });
  for (const a of analytics) {
    const dup = await prisma.productAnalytics.findUnique({
      where: { productId_date: { productId: parentId, date: a.date } },
    });
    if (dup) {
      await prisma.productAnalytics.delete({ where: { id: a.id } });
    } else {
      await prisma.productAnalytics.update({ where: { id: a.id }, data: { productId: parentId } });
    }
  }
}

async function main() {
  const activeBefore = await prisma.product.findMany({
    where: { deletedAt: null },
    include: {
      images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }] },
      variants: {
        orderBy: { sortOrder: 'asc' },
        include: { stock: true },
      },
    },
    orderBy: { sku: 'asc' },
  });

  const groups = new Map();
  for (const pr of activeBefore) {
    const skuStem = extractSkuModelStem(pr.sku);
    const key = `${pr.categoryId}::${pr.brandId || 'none'}::${skuStem}::${normalizeBaseKey(pr.name)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(pr);
  }

  if (process.argv.includes('--dry-run')) {
    let gCount = 0;
    for (const [k, list] of groups.entries()) {
      if (list.length > 1) {
        gCount++;
        console.log(`[GROUP ${gCount}] ${k} => ${list.map((p) => `${p.sku} (${p.name})`).join(' | ')}`);
      }
    }
    console.log(`Total groups to merge: ${gCount}`);
    return;
  }

  let groupsMerged = 0;
  let childProductsConsolidated = 0;
  const mergedParentIds = [];

  for (const [, list] of groups.entries()) {
    if (list.length <= 1) continue;
    groupsMerged++;

    const parent = list[0];
    mergedParentIds.push(parent.id);
    const cleanedParentName = stripColorFromName(parent.name);
    const parentPrimaryImg = parent.images[0]?.url || null;
    const parentImageUrls = new Set(parent.images.map((im) => im.url));
    let nextImgSort = parent.images.length;
    let nextVarSort = 0;

    if (cleanedParentName && cleanedParentName !== parent.name) {
      await prisma.product.update({
        where: { id: parent.id },
        data: { name: cleanedParentName },
      });
    }

    // Update parent's own variants
    for (const pv of parent.variants) {
      const { label: colorLabel, hex: colorHex } = resolveColorInfo(pv, parent.name, parent.sku);
      const attrs = (pv.attributesJson && typeof pv.attributesJson === 'object')
        ? { ...pv.attributesJson }
        : {};
      if (colorLabel) {
        attrs.color = colorLabel;
        attrs.couleur = colorLabel;
      }
      if (colorHex) attrs.colorHex = colorHex;
      attrs.priceAdjustment = 0;

      const cleanVarName = buildCleanVariantName(pv, colorLabel);
      await prisma.productVariant.update({
        where: { id: pv.id },
        data: {
          name: cleanVarName,
          imageUrl: pv.imageUrl || parentPrimaryImg,
          attributesJson: attrs,
          sellingPrice: null,
          sortOrder: nextVarSort++,
        },
      });
    }

    // Merge each child product into parent
    for (let ci = 1; ci < list.length; ci++) {
      const child = list[ci];
      childProductsConsolidated++;
      const childPrimaryImg = child.images[0]?.url || parentPrimaryImg;

      for (const img of child.images) {
        if (!parentImageUrls.has(img.url)) {
          parentImageUrls.add(img.url);
          await prisma.productImage.create({
            data: {
              productId: parent.id,
              url: img.url,
              alt: `${cleanedParentName} — ${extractColorFromText(child.name)?.label || child.sku}`,
              isPrimary: false,
              sortOrder: nextImgSort++,
            },
          });
        }
      }

      for (const cv of child.variants) {
        const { label: colorLabel, hex: colorHex } = resolveColorInfo(cv, child.name, child.sku);
        const attrs = (cv.attributesJson && typeof cv.attributesJson === 'object')
          ? { ...cv.attributesJson }
          : {};
        if (colorLabel) {
          attrs.color = colorLabel;
          attrs.couleur = colorLabel;
        }
        if (colorHex) attrs.colorHex = colorHex;
        attrs.priceAdjustment = 0;

        const cleanVarName = buildCleanVariantName(cv, colorLabel);
        await prisma.productVariant.update({
          where: { id: cv.id },
          data: {
            productId: parent.id,
            name: cleanVarName,
            imageUrl: cv.imageUrl || childPrimaryImg,
            attributesJson: attrs,
            sellingPrice: null,
            sortOrder: nextVarSort++,
          },
        });
      }

      await safeRepointProductId(child.id, parent.id);
      await prisma.productImage.deleteMany({ where: { productId: child.id } });
      await prisma.product.update({
        where: { id: child.id },
        data: {
          deletedAt: new Date(),
          status: 'DISCONTINUED',
        },
      });
    }
  }

  // Ensure every remaining active variant has imageUrl fallback & priceAdjustment: 0
  const remainingProducts = await prisma.product.findMany({
    where: { deletedAt: null },
    include: {
      images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }] },
      variants: true,
    },
  });

  for (const p of remainingProducts) {
    const fallbackImg = p.images[0]?.url || null;
    for (const v of p.variants) {
      if (!v.imageUrl && fallbackImg) {
        await prisma.productVariant.update({
          where: { id: v.id },
          data: { imageUrl: fallbackImg },
        });
      }
    }
  }

  const activeAfterCount = await prisma.product.count({ where: { deletedAt: null } });
  const totalVariantsActive = await prisma.productVariant.count({
    where: { product: { deletedAt: null } },
  });

  const sampleMulti = await prisma.product.findMany({
    where: { id: { in: mergedParentIds.slice(0, 5) } },
    select: {
      sku: true,
      name: true,
      variants: {
        orderBy: { sortOrder: 'asc' },
        select: {
          sku: true,
          name: true,
          imageUrl: true,
          attributesJson: true,
          stock: { select: { physicalQty: true, reservedQty: true } },
        },
      },
    },
  });

  console.log(
    JSON.stringify(
      {
        activeProductsBefore: activeBefore.length,
        groupsMerged,
        childProductsConsolidated,
        activeProductsAfter: activeAfterCount,
        totalVariantsActive,
        sampleMultiVariantProducts: sampleMulti.map((p) => ({
          sku: p.sku,
          name: p.name,
          variants: p.variants.map((v) => ({
            sku: v.sku,
            name: v.name,
            color: v.attributesJson?.color || null,
            colorHex: v.attributesJson?.colorHex || null,
            hasImageUrl: Boolean(v.imageUrl),
            totalStock: v.stock.reduce(
              (s, r) => s + Math.max(0, Number(r.physicalQty || 0) - Number(r.reservedQty || 0)),
              0,
            ),
          })),
        })),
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
