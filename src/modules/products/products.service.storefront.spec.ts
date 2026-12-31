import { ProductsService } from './products.service';

describe('ProductsService.findStorefront compact lists', () => {
  const inlineImage = `data:image/jpeg;base64,${'a'.repeat(1024)}`;
  const product = {
    id: 'product-1',
    sku: 'SKU-1',
    name: 'Test product',
    slug: 'test-product',
    shortDescription: null,
    shortDescAr: null,
    description: null,
    descriptionAr: null,
    sellingPrice: 10,
    discountPrice: null,
    isFeatured: false,
    dimensionsJson: null,
    images: [{ url: inlineImage, isPrimary: true }],
    category: null,
    brand: null,
    variants: [
      {
        id: 'variant-1',
        sku: 'SKU-1',
        name: 'Default',
        imageUrl: inlineImage,
        sellingPrice: null,
        attributesJson: null,
        stock: [],
      },
    ],
    reviews: [],
    _count: { reviews: 0 },
    createdAt: new Date(),
    updatedAt: new Date(),
    createdBy: null,
    updatedBy: null,
    isUpdated: false,
    isDeleted: false,
    viewCount: 0,
    likeCount: 0,
    favoriteCount: 0,
  };

  it('limits product images to the first image when compact mode is requested', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      product: {
        count: jest.fn().mockResolvedValue(0),
        findMany,
      },
    };
    const service = new ProductsService(prisma as any);

    await service.findStorefront({ compact: 'true' });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          images: expect.objectContaining({ take: 1 }),
        }),
      }),
    );
  });

  it('replaces embedded base64 images in compact product and variant results', async () => {
    const prisma = {
      product: {
        count: jest.fn().mockResolvedValue(1),
        findMany: jest.fn().mockResolvedValue([product]),
      },
    };
    const service = new ProductsService(prisma as any);

    const result = await service.findStorefront({ compact: 'true' });

    expect(result.data[0].primaryImage).toBe('/images/products/placeholder.jpg');
    expect(result.data[0].images).toEqual(['/images/products/placeholder.jpg']);
    expect(result.data[0].variants[0].imageUrl).toBeNull();
  });

  it('preserves full image data when compact mode is not requested', async () => {
    const prisma = {
      product: {
        count: jest.fn().mockResolvedValue(1),
        findMany: jest.fn().mockResolvedValue([product]),
      },
    };
    const service = new ProductsService(prisma as any);

    const result = await service.findStorefront({});

    expect(result.data[0].primaryImage).toBe(inlineImage);
    expect(result.data[0].variants[0].imageUrl).toBe(inlineImage);
  });

  it('returns the updated product when hiding (ACTIVE -> INACTIVE) instead of throwing 404', async () => {
    const existing = {
      ...product,
      status: 'ACTIVE',
      deletedAt: null,
      publishedAt: new Date(),
      basePrice: 5,
      taxRate: 19,
      weight: null,
      supplierId: null,
      categoryId: null,
      brandId: null,
      isComparable: true,
      freeDelivery: false,
      variants: [],
      images: [],
    };
    const updatedRow = { ...existing, status: 'INACTIVE' };
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(updatedRow);
    const update = jest.fn().mockResolvedValue(updatedRow);
    const prisma = {
      product: {
        findFirst,
        update,
      },
      user: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = new ProductsService(prisma as any);

    const result: any = await service.update('product-1', { status: 'INACTIVE' as any });

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'product-1' },
        data: expect.objectContaining({ status: 'INACTIVE' }),
      }),
    );
    expect(findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: 'product-1', deletedAt: null },
      }),
    );
    expect(result.status).toBe('INACTIVE');
  });
});
