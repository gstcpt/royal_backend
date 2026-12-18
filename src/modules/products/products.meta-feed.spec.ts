import { ProductStatus } from '@royal/shared-types';
import { ProductsService } from './products.service';

describe('ProductsService Meta Catalog Feed (CSV, XML, Feed Image & Batch Auto-Sync)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  const makePrismaMock = () => ({
    settings: {
      findUnique: jest.fn(async () => ({
        value: JSON.stringify({
          metaCatalogEnabled: true,
          metaCatalogId: '882418727701782',
          metaCatalogAccessToken: 'EAACATALOGTOKEN123',
          metaCatalogCurrency: 'TND',
          canonicalBaseUrl: 'https://royalelectro.tn',
        }),
      })),
    },
    product: {
      findMany: jest.fn(async () => [
        {
          id: 'prod_dok_0001',
          sku: 'SKU-1',
          name: 'Four Encastrable Royal',
          slug: 'four-encastrable-royal',
          shortDescription: 'Four court...',
          description: '<p>Four encastrable multifonction 70L haute performance.</p>',
          status: ProductStatus.ACTIVE,
          deletedAt: null,
          basePrice: '450.0000',
          sellingPrice: '899.0000',
          discountPrice: '749.0000',
          brand: { name: 'Royal' },
          category: { name: 'Cuisson' },
          images: [{ url: '/images/four.jpg' }, { url: '/images/four-2.jpg' }],
          variants: [
            {
              sellingPrice: null,
              stock: [{ physicalQty: 5, reservedQty: 1 }],
            },
          ],
        },
        {
          id: 'prod_dok_0002',
          sku: 'SKU-2',
          name: 'Mixeur Plongeant Royal',
          slug: 'mixeur-plongeant-royal',
          shortDescription: 'Mixeur 1000W',
          description: 'Mixeur Plongeant 1000W acier inox',
          status: ProductStatus.ACTIVE,
          deletedAt: null,
          basePrice: '50.0000',
          sellingPrice: '119.0000',
          discountPrice: null,
          brand: { name: 'Royal' },
          category: { name: 'Mixeurs' },
          images: [{ url: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' }],
          variants: [
            {
              sellingPrice: null,
              stock: [{ physicalQty: 0, reservedQty: 0 }],
            },
          ],
        },
      ]),
    },
  });

  it('exports sellingPrice, full description, stock inventory, and HTTP image_link (rewriting data: URI) to CSV & XML', async () => {
    const prismaMock: any = makePrismaMock();
    const service = new ProductsService(prismaMock);

    const csv = await service.getMetaCatalogCsv();
    const lines = csv.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('inventory');
    expect(lines[0]).toContain('additional_image_link');
    expect(lines[1]).toContain('prod_dok_0001');
    expect(lines[1]).toContain('Four encastrable multifonction 70L haute performance.');
    expect(lines[1]).toContain('899.000 TND');
    expect(lines[1]).toContain('749.000 TND');
    expect(lines[1]).toContain(',in stock,4,');
    expect(lines[1]).not.toContain('450.000 TND');
    expect(lines[2]).toContain('https://royalelectro.tn/api/v1/products/prod_dok_0002/feed-image');
    expect(lines[2]).toContain(',out of stock,0,');
    expect(csv).not.toContain('data:image/jpeg;base64');

    const xml = await service.getMetaCatalogXml();
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">');
    expect(xml).toContain('<g:id>prod_dok_0001</g:id>');
    expect(xml).toContain('<g:price>899.000 TND</g:price>');
    expect(xml).toContain('<g:sale_price>749.000 TND</g:sale_price>');
    expect(xml).toContain('<g:availability>in stock</g:availability>');
    expect(xml).toContain('<g:inventory>4</g:inventory>');
    expect(xml).toContain('<g:image_link>https://royalelectro.tn/images/four.jpg</g:image_link>');
    expect(xml).toContain('<g:id>prod_dok_0002</g:id>');
    expect(xml).not.toContain('data:image/jpeg');
  });

  it('decodes base64 product image cleanly for /feed-image and rejects bad feed tokens', async () => {
    const prismaMock: any = makePrismaMock();
    prismaMock.productImage = {
      findMany: jest.fn(async () => [{ url: 'data:image/png;base64,iVBORw0KGgo=' }]),
    };
    const service = new ProductsService(prismaMock);

    const binary = await service.getFeedImage('prod_dok_0002');
    expect(binary.mimeType).toBe('image/png');
    expect(Buffer.isBuffer(binary.buffer)).toBe(true);

    prismaMock.settings.findUnique = jest.fn(async () => ({
      value: JSON.stringify({ metaCatalogEnabled: true, metaCatalogFeedToken: 'secret123' }),
    }));
    await expect(service.getMetaCatalogXml('wrong')).rejects.toThrow('Jeton de flux catalogue Meta invalide.');
  });

  it('pushes real-time product, price and stock updates to Meta Catalog Batch API', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ handles: ['handle-batch-1'] }),
    })) as any;
    global.fetch = fetchMock;

    const prismaMock: any = makePrismaMock();
    const service = new ProductsService(prismaMock);
    const res = await service.syncMetaCatalog();

    expect(res.synced).toBe(true);
    expect(res.updatedCount).toBe(2);
    expect(res.deletedCount).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const reqBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(reqBody.item_type).toBe('PRODUCT_ITEM');
    expect(reqBody.requests[0].method).toBe('UPDATE');
    expect(reqBody.requests[0].retailer_id).toBe('prod_dok_0001');
    expect(reqBody.requests[0].data.id).toBe('prod_dok_0001');
    expect(reqBody.requests[0].data.price).toBe('899.000 TND');
  });
});
