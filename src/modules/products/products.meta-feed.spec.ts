import { ProductsService } from './products.service';

describe('ProductsService Meta Catalog Feed', () => {
  it('exports sellingPrice and discountPrice (NEVER achat basePrice) to Facebook Catalog CSV', async () => {
    const prismaMock: any = {
      settings: {
        findUnique: jest.fn(async () => ({
          value: JSON.stringify({
            metaCatalogEnabled: true,
            metaCatalogCurrency: 'TND',
            canonicalBaseUrl: 'https://royalelectro.tn',
          }),
        })),
      },
      product: {
        findMany: jest.fn(async () => [
          {
            id: 'prod-1',
            sku: 'SKU-1',
            name: 'Four Encastrable Royal',
            slug: 'four-encastrable-royal',
            shortDescription: 'Four',
            basePrice: '450.0000', // Prix d'achat fournisseur
            sellingPrice: '899.0000', // Prix de vente public
            discountPrice: '749.0000', // Prix remisé
            brand: { name: 'Royal' },
            category: { name: 'Cuisson' },
            images: [{ url: '/images/four.jpg' }],
            variants: [
              {
                sellingPrice: null,
                stock: [{ physicalQty: 5, reservedQty: 0 }],
              },
            ],
          },
        ]),
      },
    };

    const service = new ProductsService(prismaMock);
    const csv = await service.getMetaCatalogCsv();
    const lines = csv.split('\n');

    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('899.000 TND');
    expect(lines[1]).toContain('749.000 TND');
    expect(lines[1]).not.toContain('450.000 TND');
  });
});
