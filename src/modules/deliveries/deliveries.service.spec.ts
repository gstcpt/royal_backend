import { BadRequestException } from "@nestjs/common";
import { DeliveriesService } from "./deliveries.service";

describe("DeliveriesService active company minimum", () => {
  const activeCompany = { id: "carrier-1", isActive: true };
  let tx: any;
  let prisma: any;
  let service: DeliveriesService;

  beforeEach(() => {
    tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      deliveryCompany: {
        findUnique: jest.fn().mockResolvedValue(activeCompany),
        count: jest.fn().mockResolvedValue(1),
        update: jest.fn().mockResolvedValue({
          ...activeCompany,
          isActive: false,
          pricingMethods: [],
          _count: { deliveries: 0, orders: 0 },
        }),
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

    expect(tx.deliveryCompany.update).not.toHaveBeenCalled();
  });

  it("allows deactivation when another active delivery company remains", async () => {
    tx.deliveryCompany.count.mockResolvedValue(2);

    const updated = await service.toggleCompanyActive(activeCompany.id);

    expect(updated.isActive).toBe(false);
    expect(tx.deliveryCompany.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { isActive: false } }),
    );
  });
});
