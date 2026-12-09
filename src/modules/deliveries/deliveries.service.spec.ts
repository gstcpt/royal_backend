import { BadRequestException } from "@nestjs/common";
import { DeliveriesService } from "./deliveries.service";

describe("DeliveriesService active company minimum", () => {
  const activeCompany = { id: "carrier-1", isActive: true };
  let tx: any;
  let prisma: any;
  let service: DeliveriesService;

  beforeEach(() => {
    tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      deliveryCompany: {
        findUnique: jest.fn().mockResolvedValue(activeCompany),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          ...activeCompany,
          defaultMethod: "FIXED",
          fixedPrice: 8,
          pricingMethods: [],
          _count: { deliveries: 0, orders: 0 },
        }),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(1),
        update: jest.fn().mockResolvedValue({
          ...activeCompany,
          isActive: false,
          pricingMethods: [],
          _count: { deliveries: 0, orders: 0 },
        }),
      },
      deliveryCompanyMethod: {
        upsert: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    prisma = {
      ...tx,
      $transaction: jest.fn((callback: (client: any) => Promise<unknown>) => callback(tx)),
    };
    service = new DeliveriesService(prisma);
  });

  it("prevents deactivating the last active delivery company", async () => {
    await expect(service.toggleCompanyActive(activeCompany.id)).rejects.toBeInstanceOf(
      BadRequestException,
    );

    expect(tx.$executeRaw).toHaveBeenCalled();
    expect(tx.deliveryCompany.update).not.toHaveBeenCalled();
  });

  it("allows deactivation when another active delivery company remains", async () => {
    tx.deliveryCompany.count.mockResolvedValue(2);

    const updated = await service.toggleCompanyActive(activeCompany.id);

    expect(tx.$executeRaw).toHaveBeenCalled();
    expect(updated.isActive).toBe(false);
    expect(tx.deliveryCompany.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { isActive: false } }),
    );
  });

  it("updates an inactive carrier without 500 error when using $executeRaw advisory lock", async () => {
    tx.deliveryCompany.findUnique.mockResolvedValue({
      id: "royal-id",
      isActive: false,
      defaultMethod: "DISTANCE",
      fixedPrice: 9,
      pricingMethods: [],
    });

    const updated = await service.updateCompany("royal-id", {
      isActive: false,
      defaultMethod: "FIXED" as any,
      fixedPrice: 8,
    });

    expect(tx.$executeRaw).toHaveBeenCalled();
    expect(updated.defaultMethod).toBe("FIXED");
    expect(updated.fixedPrice).toBe(8);
  });
});
