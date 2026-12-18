import * as crypto from 'node:crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ProductStatus } from '@royal/shared-types';
import { escapeCsvCell } from './csv-escape';

export interface MetaCatalogFeedItem {
  id: string;
  sku: string;
  title: string;
  description: string;
  availability: 'in stock' | 'out of stock';
  inventory: number;
  condition: 'new';
  price: string;
  salePrice: string;
  link: string;
  imageLink: string;
  additionalImageLinks: string[];
  brand: string;
  googleProductCategory: string;
  productType: string;
  isActive: boolean;
}

export interface MetaCatalogSyncResult {
  synced: boolean;
  totalProcessed: number;
  updatedCount: number;
  deletedCount: number;
  skippedReason?: string;
  handles?: string[];
  error?: string;
}

function stripHtml(val: unknown): string {
  return String(val ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeXml(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function isFeedSafeImageUrl(raw: unknown): boolean {
  const s = String(raw || '').trim();
  if (!s || /^data:/i.test(s) || /^\/?data:/i.test(s) || s.length > 1500) {
    return false;
  }
  return /^https?:\/\//i.test(s) || s.startsWith('/');
}

function toAbsoluteUrl(rawPath: string, baseOrigin: string): string {
  const clean = String(rawPath || '').trim();
  if (/^https?:\/\//i.test(clean)) return clean;
  return `${baseOrigin}${clean.startsWith('/') ? '' : '/'}${clean}`;
}

export async function loadMetaCatalogConfig(prisma: any, override?: Record<string, any>): Promise<Record<string, any>> {
  const setting = await prisma.settings?.findUnique?.({
    where: { key: 'sys.marketingPixels' },
  });
  let saved: Record<string, any> = {};
  if (setting?.value) {
    try {
      saved = JSON.parse(setting.value);
    } catch {
      saved = {};
    }
  }
  const merged = override ? { ...saved, ...override } : saved;
  if (merged.metaCapiAccessToken === '********') {
    merged.metaCapiAccessToken = saved.metaCapiAccessToken || '';
  }
  if (merged.metaCatalogAccessToken === '********') {
    merged.metaCatalogAccessToken = saved.metaCatalogAccessToken || '';
  }
  if (merged.metaCatalogFeedToken === '********') {
    merged.metaCatalogFeedToken = saved.metaCatalogFeedToken || '';
  }
  return merged;
}

function assertCatalogFeedAuthorized(pix: Record<string, any>, token?: string): void {
  if (pix.metaCatalogEnabled === false) {
    throw new NotFoundException('Catalogue Meta désactivé.');
  }
  const expectedToken = String(pix.metaCatalogFeedToken || '').trim();
  if (expectedToken) {
    const provided = String(token || '').trim();
    const a = Buffer.from(provided);
    const b = Buffer.from(expectedToken);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new ForbiddenException('Jeton de flux catalogue Meta invalide.');
    }
  }
}

export async function buildMetaCatalogItems(
  prisma: any,
  pix: Record<string, any>,
  options?: { productIds?: string[]; includeInactiveForSync?: boolean },
): Promise<MetaCatalogFeedItem[]> {
  const rawBase = String(pix.canonicalBaseUrl || process.env.FRONTEND_URL || 'https://royalelectro.tn')
    .trim()
    .replace(/\/+$/, '');
  const baseOrigin = /^https?:\/\//i.test(rawBase) ? rawBase : 'https://royalelectro.tn';
  const currency = String(pix.metaCatalogCurrency || 'TND').trim().toUpperCase() || 'TND';
  const includeOos = pix.metaCatalogIncludeOutOfStock !== false;
  const defaultCategory = String(
    pix.metaCatalogDefaultCategory || 'Home & Garden > Kitchen & Dining > Kitchen Appliances',
  ).trim();

  const where: any = {};
  if (Array.isArray(options?.productIds) && options!.productIds.length > 0) {
    where.id = { in: Array.from(new Set(options!.productIds.map(String))) };
  }
  if (!options?.includeInactiveForSync) {
    where.status = ProductStatus.ACTIVE;
    where.deletedAt = null;
  }

  const products = await prisma.product.findMany({
    where,
    include: {
      brand: { select: { name: true } },
      category: { select: { name: true } },
      images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }] },
      variants: {
        where: { isActive: true },
        include: {
          stock: { select: { physicalQty: true, reservedQty: true } },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  const items: MetaCatalogFeedItem[] = [];
  for (const p of products) {
    const isActive = p.status === ProductStatus.ACTIVE && !p.deletedAt;
    const totalStock = (p.variants || []).reduce((acc: number, v: any) => {
      const vStock = (v.stock || []).reduce(
        (sAcc: number, s: any) => sAcc + Math.max(0, Number(s.physicalQty || 0) - Number(s.reservedQty || 0)),
        0,
      );
      return acc + vStock;
    }, 0);

    if (!options?.includeInactiveForSync && !includeOos && totalStock <= 0) {
      continue;
    }

    const primaryVar = (p.variants || [])[0] as any;
    const sellingPrice = Number(primaryVar?.sellingPrice || p.sellingPrice || 0);
    const promoRaw =
      p.discountPrice != null
        ? Number(p.discountPrice)
        : primaryVar?.promoPrice
          ? Number(primaryVar.promoPrice)
          : 0;
    const hasPromo = promoRaw > 0 && promoRaw < sellingPrice;

    const rawImages: string[] = (p.images || []).map((im: any) => String(im?.url || '').trim()).filter(Boolean);
    const safeUrls = rawImages.filter(isFeedSafeImageUrl).map((u) => toAbsoluteUrl(u, baseOrigin));
    const hasInlineDataUri = rawImages.some((u) => /^data:image\//i.test(u));

    const imageLink =
      safeUrls[0] ||
      (hasInlineDataUri
        ? `${baseOrigin}/api/v1/products/${encodeURIComponent(p.id)}/feed-image`
        : `${baseOrigin}/images/royal-logo.jpg`);
    const additionalImageLinks = safeUrls.slice(1, 6);

    const richDesc = stripHtml(p.description || p.shortDescription || p.name).slice(0, 4900) || stripHtml(p.name);
    const title = stripHtml(p.name).slice(0, 150) || p.sku || p.id;
    const categoryName = stripHtml(p.category?.name) || defaultCategory;

    items.push({
      id: String(p.id),
      sku: String(p.sku || ''),
      title,
      description: richDesc,
      availability: totalStock > 0 ? 'in stock' : 'out of stock',
      inventory: Math.max(0, Math.floor(totalStock)),
      condition: 'new',
      price: `${sellingPrice.toFixed(3)} ${currency}`,
      salePrice: hasPromo ? `${promoRaw.toFixed(3)} ${currency}` : '',
      link: `${baseOrigin}/articles/${p.slug}`,
      imageLink,
      additionalImageLinks,
      brand: stripHtml(p.brand?.name) || 'Royal',
      googleProductCategory: defaultCategory,
      productType: categoryName,
      isActive,
    });
  }

  return items;
}

export async function generateMetaCatalogCsvFeed(prisma: any, token?: string): Promise<string> {
  const pix = await loadMetaCatalogConfig(prisma);
  assertCatalogFeedAuthorized(pix, token);
  const items = await buildMetaCatalogItems(prisma, pix);

  const headers = [
    'id',
    'title',
    'description',
    'availability',
    'inventory',
    'condition',
    'price',
    'sale_price',
    'link',
    'image_link',
    'additional_image_link',
    'brand',
    'google_product_category',
    'product_type',
    'custom_label_0',
  ];

  const rows: string[] = [headers.join(',')];
  for (const it of items) {
    rows.push(
      [
        escapeCsvCell(it.id),
        escapeCsvCell(it.title),
        escapeCsvCell(it.description),
        escapeCsvCell(it.availability),
        String(it.inventory),
        it.condition,
        escapeCsvCell(it.price),
        it.salePrice ? escapeCsvCell(it.salePrice) : '',
        escapeCsvCell(it.link),
        escapeCsvCell(it.imageLink),
        it.additionalImageLinks.length > 0 ? escapeCsvCell(it.additionalImageLinks.join(',')) : '',
        escapeCsvCell(it.brand),
        escapeCsvCell(it.googleProductCategory),
        escapeCsvCell(it.productType),
        escapeCsvCell(it.sku),
      ].join(','),
    );
  }
  return rows.join('\n');
}

export async function generateMetaCatalogXmlFeed(prisma: any, token?: string): Promise<string> {
  const pix = await loadMetaCatalogConfig(prisma);
  assertCatalogFeedAuthorized(pix, token);
  const items = await buildMetaCatalogItems(prisma, pix);
  const rawBase = String(pix.canonicalBaseUrl || process.env.FRONTEND_URL || 'https://royalelectro.tn')
    .trim()
    .replace(/\/+$/, '');
  const baseOrigin = /^https?:\/\//i.test(rawBase) ? rawBase : 'https://royalelectro.tn';

  const xmlItems = items
    .map((it) => {
      const extraImgTags = it.additionalImageLinks
        .map((url) => `      <g:additional_image_link>${escapeXml(url)}</g:additional_image_link>`)
        .join('\n');
      return [
        '    <item>',
        `      <g:id>${escapeXml(it.id)}</g:id>`,
        `      <g:title>${escapeXml(it.title)}</g:title>`,
        `      <g:description>${escapeXml(it.description)}</g:description>`,
        `      <g:link>${escapeXml(it.link)}</g:link>`,
        `      <g:image_link>${escapeXml(it.imageLink)}</g:image_link>`,
        ...(extraImgTags ? [extraImgTags] : []),
        `      <g:availability>${it.availability}</g:availability>`,
        `      <g:inventory>${it.inventory}</g:inventory>`,
        `      <g:condition>${it.condition}</g:condition>`,
        `      <g:price>${escapeXml(it.price)}</g:price>`,
        ...(it.salePrice ? [`      <g:sale_price>${escapeXml(it.salePrice)}</g:sale_price>`] : []),
        `      <g:brand>${escapeXml(it.brand)}</g:brand>`,
        `      <g:google_product_category>${escapeXml(it.googleProductCategory)}</g:google_product_category>`,
        `      <g:product_type>${escapeXml(it.productType)}</g:product_type>`,
        ...(it.sku ? [`      <g:custom_label_0>${escapeXml(it.sku)}</g:custom_label_0>`] : []),
        '    </item>',
      ].join('\n');
    })
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">',
    '  <channel>',
    '    <title>Royal Electro — Catalogue Produits Officiel</title>',
    `    <link>${escapeXml(baseOrigin)}</link>`,
    '    <description>Flux produits temps réel (prix TND, promotions et stock) pour Meta Commerce Manager.</description>',
    xmlItems,
    '  </channel>',
    '</rss>',
  ].join('\n');
}

export async function resolveProductFeedImageBinary(
  prisma: any,
  productId: string,
): Promise<{ buffer?: Buffer; mimeType?: string; redirectPath?: string }> {
  const images = await prisma.productImage?.findMany?.({
    where: { productId },
    orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
  });
  const list = Array.isArray(images) ? images : [];
  const safePath = list.find((im: any) => isFeedSafeImageUrl(im?.url))?.url;
  if (safePath) {
    return { redirectPath: String(safePath) };
  }
  const dataRow = list.find((im: any) => /^data:image\/([a-zA-Z0-9+.-]+);base64,/i.test(String(im?.url || '')));
  if (dataRow?.url) {
    const m = String(dataRow.url).match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/i);
    if (m) {
      return {
        mimeType: m[1].toLowerCase(),
        buffer: Buffer.from(m[2], 'base64'),
      };
    }
  }
  return { redirectPath: '/images/royal-logo.jpg' };
}

/**
 * Pushes product/price/stock updates directly to Meta Catalog Batch API (`/{catalogId}/items_batch`).
 * Requires a token with `catalog_management` permission on `metaCatalogId`. Non-throwing.
 */
export async function pushMetaCatalogBatch(
  prisma: any,
  options?: { productIds?: string[]; overrideConfig?: Record<string, any> },
): Promise<MetaCatalogSyncResult> {
  const pix = await loadMetaCatalogConfig(prisma, options?.overrideConfig);
  if (pix.metaCatalogEnabled === false) {
    return { synced: false, totalProcessed: 0, updatedCount: 0, deletedCount: 0, skippedReason: 'CATALOG_DISABLED' };
  }
  const catalogId = String(pix.metaCatalogId || '').trim();
  const accessToken = String(pix.metaCatalogAccessToken || pix.metaCapiAccessToken || '').trim();
  if (!catalogId || !accessToken) {
    return {
      synced: false,
      totalProcessed: 0,
      updatedCount: 0,
      deletedCount: 0,
      skippedReason: 'MISSING_CATALOG_ID_OR_TOKEN',
    };
  }

  const items = await buildMetaCatalogItems(prisma, pix, {
    productIds: options?.productIds,
    includeInactiveForSync: true,
  });
  if (items.length === 0) {
    return { synced: true, totalProcessed: 0, updatedCount: 0, deletedCount: 0 };
  }

  const requests = items.map((it) =>
    it.isActive
      ? {
          method: 'UPDATE',
          retailer_id: it.id,
          data: {
            id: it.id,
            title: it.title,
            description: it.description,
            availability: it.availability,
            inventory: it.inventory,
            condition: it.condition,
            price: it.price,
            ...(it.salePrice ? { sale_price: it.salePrice } : {}),
            link: it.link,
            image_link: it.imageLink,
            ...(it.additionalImageLinks.length > 0 ? { additional_image_link: it.additionalImageLinks.join(',') } : {}),
            brand: it.brand,
            google_product_category: it.googleProductCategory,
            product_type: it.productType,
            custom_label_0: it.sku,
          },
        }
      : {
          method: 'DELETE',
          retailer_id: it.id,
          data: { id: it.id },
        },
  );

  const updatedCount = requests.filter((r) => r.method === 'UPDATE').length;
  const deletedCount = requests.filter((r) => r.method === 'DELETE').length;
  const handles: string[] = [];

  try {
    const endpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(catalogId)}/items_batch`;
    for (let i = 0; i < requests.length; i += 500) {
      const chunk = requests.slice(i, i + 500);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          access_token: accessToken,
          item_type: 'PRODUCT_ITEM',
          allow_upsert: true,
          requests: chunk,
        }),
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          synced: false,
          totalProcessed: items.length,
          updatedCount: 0,
          deletedCount: 0,
          error: json?.error?.message || `HTTP ${res.status}`,
        };
      }
      if (Array.isArray(json?.handles)) {
        handles.push(...json.handles);
      }
    }
    return {
      synced: true,
      totalProcessed: items.length,
      updatedCount,
      deletedCount,
      handles,
    };
  } catch (err: any) {
    return {
      synced: false,
      totalProcessed: items.length,
      updatedCount: 0,
      deletedCount: 0,
      error: err?.message || 'META_CATALOG_BATCH_FAILED',
    };
  }
}

export function triggerNonBlockingMetaCatalogSync(prisma: any, productIds?: string[]): void {
  loadMetaCatalogConfig(prisma)
    .then((pix) => {
      if (pix.metaCatalogEnabled === false || pix.metaCatalogAutoPush === false) return null;
      if (!String(pix.metaCatalogId || '').trim()) return null;
      if (!String(pix.metaCatalogAccessToken || pix.metaCapiAccessToken || '').trim()) return null;
      return pushMetaCatalogBatch(prisma, { productIds });
    })
    .catch(() => null);
}
