import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service";
import { InventoryService } from "../inventory/inventory.service";
import { CouponsService } from "../coupons/coupons.service";
import { DeliveriesService } from "../deliveries/deliveries.service";
import { allocateSystemDocumentReference } from "../deliveries/delivery-pricing.helper";
import { syncOrderErpDocuments } from "./order-erp-cascade.helper";
import {
  generateOrderProofToken,
  verifyOrderProofToken,
} from "../../common/utils/security.util";
import {
  dispatchConfirmedOrderMetaPurchase,
  dispatchOrderStageMetaEvent,
  mapOrderStatusToMetaStage,
  sanitizeValidMetaFbc,
  sanitizeValidMetaFbp,
} from "../storefront-cms/utils/meta-capi.helper";
import { CreateOrderDto } from "./dto/create-order.dto";
import { UpdateOrderDetailsDto } from "./dto/update-order-details.dto";
import { QueryOrdersDto } from "./dto/query-orders.dto";
import { OrderChannel, OrderStatus, PaymentMethod } from "@royal/shared-types";
import {
  DeliveryCalculationMethod,
  DeliveryStatus,
  NotificationType,
  ProductStatus,
  StockTransferStatus,
} from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";
import { calculateTaxInclusiveTotals } from "../../common/utils/tax-inclusive";

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventoryService: InventoryService,
    private readonly couponsService: CouponsService,
    private readonly deliveriesService: DeliveriesService,
  ) {}

  async create(
    dto: CreateOrderDto,
    userId?: string,
    reqCtx?: { clientIp?: string; userAgent?: string; refererUrl?: string; fbp?: string; fbc?: string; externalId?: string },
  ) {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException("Le panier de commande est vide.");
    }

    // 1. Resolve Warehouse
    let warehouse = null;
    if (dto.warehouseId) {
      warehouse = await this.prisma.warehouse.findUnique({
        where: { id: dto.warehouseId },
      });
    }
    if (!warehouse) {
      warehouse = await this.prisma.warehouse.findFirst({
        where: { isDefault: true, isActive: true },
      });
    }
    if (!warehouse) {
      warehouse = await this.prisma.warehouse.findFirst({
        where: { isActive: true },
      });
    }
    if (!warehouse) {
      throw new BadRequestException(
        "Aucun entrepôt actif disponible pour honorer la commande.",
      );
    }

    // 2. Resolve Customer (Authenticated vs Guest)
    let customerId: string | null = null;
    if (userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        include: { customer: true },
      });

      if (user?.customer) {
        customerId = user.customer.id;
      } else if (user) {
        const newCust = await this.prisma.customer.create({
          data: {
            userId: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            phone: user.phone,
          },
        });
        customerId = newCust.id;
      }
    }

    // If guest, ensure guest details are provided and ensure customer record exists for foreign key
    if (!customerId && !dto.guestInfo) {
      throw new BadRequestException(
        "Les informations de contact (email, nom, téléphone) sont obligatoires pour une commande invité.",
      );
    }

    if (!customerId && dto.guestInfo) {
      const phoneClean =
        (dto.guestInfo.phone || "").replace(/\D+/g, "") || String(Date.now());
      const guestEmail = dto.guestInfo.email?.trim()
        ? dto.guestInfo.email.trim().toLowerCase()
        : `guest.${phoneClean}@royalelectro.tn`;
      let guestCust = await this.prisma.customer.findUnique({
        where: { email: guestEmail },
      });

      if (!guestCust) {
        guestCust = await this.prisma.customer.create({
          data: {
            email: guestEmail,
            firstName: dto.guestInfo.firstName?.trim() || "Client",
            lastName: dto.guestInfo.lastName?.trim() || "",
            phone: dto.guestInfo.phone || null,
          },
        });
      }
      customerId = guestCust.id;
    }

    // Ensure FK `orders_guestEmail_fkey` is always satisfied even if logged-in user enters a distinct guestEmail
    const resolvedGuestEmail = dto.guestInfo?.email
      ? dto.guestInfo.email.trim().toLowerCase()
      : null;
    if (resolvedGuestEmail) {
      await this.prisma.customer.upsert({
        where: { email: resolvedGuestEmail },
        update: {},
        create: {
          email: resolvedGuestEmail,
          firstName: dto.guestInfo?.firstName?.trim() || "Client",
          lastName: dto.guestInfo?.lastName?.trim() || "",
          phone: dto.guestInfo?.phone || null,
        },
      });
    }

    // 3. Load variants & snapshot pricing
    let subtotal = new Decimal(0);
    const itemsToSnapshot: any[] = [];

    for (const itemInput of dto.items) {
      const variant = await this.prisma.productVariant.findUnique({
        where: { id: itemInput.variantId },
        include: {
          product: {
            include: {
              images: { where: { isPrimary: true }, take: 1 },
            },
          },
        },
      });

      if (!variant) {
        throw new NotFoundException(
          `Variante de produit introuvable : ${itemInput.variantId}`,
        );
      }

      if (
        !variant.isActive ||
        variant.product.status !== ProductStatus.ACTIVE
      ) {
        throw new BadRequestException(
          `Le produit "${variant.product.name}" n'est plus actif à la vente.`,
        );
      }

      const baseSelling = Number(
        variant.product.sellingPrice ?? variant.product.basePrice ?? 0,
      );
      const disc = variant.product.discountPrice
        ? Number(variant.product.discountPrice)
        : null;
      const effectiveBase =
        disc !== null && disc > 0 && disc < baseSelling ? disc : baseSelling;
      const adjRaw = Number((variant.attributesJson as any)?.priceAdjustment || 0);
      const adj = Number.isFinite(adjRaw) ? adjRaw : 0;
      const rawPrice =
        variant.sellingPrice !== null &&
        variant.sellingPrice !== undefined &&
        Number(variant.sellingPrice) > 0
          ? Number(variant.sellingPrice)
          : Math.max(0, effectiveBase + adj);
      const unitPrice = new Decimal(rawPrice.toString());
      const lineTotal = unitPrice.times(itemInput.quantity);
      subtotal = subtotal.plus(lineTotal);

      itemsToSnapshot.push({
        productId: variant.productId,
        variantId: variant.id,
        productName: variant.product.name,
        variantName: variant.name,
        sku: variant.sku,
        imageUrl: variant.product.images[0]?.url || null,
        unitPrice,
        taxRate: new Decimal(variant.product.taxRate ?? 0.19),
        quantity: itemInput.quantity,
        totalPrice: lineTotal,
      });
    }

    // 4. Calculate promotions & shipping
    let discountAmount = new Decimal(0);
    let appliedCoupon: any = null;
    let isFreeShippingCoupon = false;

    if (dto.couponCode) {
      const couponValRes = await this.couponsService.validate({
        code: dto.couponCode,
        orderAmount: subtotal.toNumber(),
        customerId: customerId || undefined,
        customerEmail: dto.guestInfo?.email?.trim().toLowerCase() || undefined,
        items: itemsToSnapshot.map((it) => ({
          productId: it.productId,
          variantId: it.variantId,
          quantity: it.quantity,
          unitPrice: it.unitPrice.toNumber(),
        })),
      });

      if (couponValRes.valid) {
        appliedCoupon = couponValRes.coupon;
        isFreeShippingCoupon = Boolean(
          couponValRes.freeShipping ||
          couponValRes.coupon?.type === "FREE_SHIPPING",
        );
        discountAmount = isFreeShippingCoupon
          ? new Decimal(0)
          : new Decimal(couponValRes.discountAmount);
      }
    }

    const subtotalAfterDiscount = Decimal.max(
      0,
      subtotal.minus(discountAmount),
    );

    const isShowroomPickup =
      dto.fulfillmentType === "SHOWROOM_PICKUP" ||
      Boolean(dto.pickupShowroomId) ||
      dto.deliveryMethod === "SHOWROOM_PICKUP";

    let pickupShowroom: any = null;
    let selectedQuote: any = null;
    let shippingAmount = new Decimal(0);

    if (isShowroomPickup) {
      if (dto.pickupShowroomId) {
        pickupShowroom = await this.prisma.pointOfSale.findUnique({
          where: { id: dto.pickupShowroomId },
          include: { warehouse: true },
        });
      }
      if (!pickupShowroom) {
        pickupShowroom = await this.prisma.pointOfSale.findFirst({
          where: { isActive: true },
          include: { warehouse: true },
        });
      }
      if (!pickupShowroom) {
        throw new BadRequestException(
          "Aucun showroom actif trouvé pour le retrait en magasin.",
        );
      }
      shippingAmount = new Decimal(0);
    } else {
      const quoteRes = await this.deliveriesService.calculateDeliveryQuotes({
        destinationCountry: dto.shippingAddress?.country || "TN",
        destinationState: dto.shippingAddress?.state || "Tunis",
        items: dto.items.map((it) => ({
          variantId: it.variantId,
          quantity: it.quantity,
        })),
        subtotalTnd: subtotalAfterDiscount.toNumber(),
        freeShippingCoupon: isFreeShippingCoupon,
      });

      const activeQuotes = quoteRes.quotes.filter(
        (q) => q.available && q.feeTnd !== null,
      );
      if (!dto.deliveryCompanyId) {
        throw new BadRequestException(
          "Veuillez sélectionner une société de livraison active.",
        );
      }
      selectedQuote = activeQuotes.find(
        (q) => q.companyId === dto.deliveryCompanyId,
      );
      if (!selectedQuote) {
        throw new BadRequestException(
          "La société de livraison sélectionnée ne propose pas de tarif pour cette adresse.",
        );
      }

      shippingAmount = new Decimal(selectedQuote.feeTnd);
    }

    const taxAmount = calculateTaxInclusiveTotals(
      itemsToSnapshot.map((item) => ({
        amountTtc: item.totalPrice,
        taxRate: item.taxRate,
      })),
      discountAmount,
    ).taxAmount;
    const totalAmount = subtotalAfterDiscount.plus(shippingAmount);

    // 5. Generate human-readable reference from System Prefix rules (CMD)
    const reference = await allocateSystemDocumentReference(
      this.prisma,
      "CMD",
      "{PREFIX}-{YYYY}{MM}-{SEQ4}",
    );

    // 6. Execute atomic creation, stock deduction or Showroom Transfer Request in Prisma transaction
    const createdOrder = await this.prisma.$transaction(async (tx) => {
      const transferRequestsNeeded = new Map<
        string,
        Array<{
          variantId: string;
          requestedQty: number;
          productName: string;
          sku: string;
        }>
      >();

      if (isShowroomPickup && pickupShowroom) {
        const targetWhId = pickupShowroom.warehouseId;
        const otherWarehouses = await tx.warehouse.findMany({
          where: { isActive: true, id: { not: targetWhId } },
          orderBy: [{ isDefault: "desc" }, { name: "asc" }],
        });

        for (const item of dto.items) {
          const showroomStock = await tx.stock.findUnique({
            where: {
              variantId_warehouseId: {
                variantId: item.variantId,
                warehouseId: targetWhId,
              },
            },
          });
          const localQty = Math.max(0, Number(showroomStock?.physicalQty || 0));

          if (localQty >= item.quantity) {
            await this.inventoryService.deductStock(
              item.variantId,
              targetWhId,
              item.quantity,
              "ONLINE_SALE",
              reference,
              userId || "GUEST",
              false,
              tx,
            );
          } else {
            const missingQty = item.quantity - localQty;
            if (localQty > 0) {
              await this.inventoryService.deductStock(
                item.variantId,
                targetWhId,
                localQty,
                "ONLINE_SALE",
                reference,
                userId || "GUEST",
                false,
                tx,
              );
            }

            const donorStocks = await tx.stock.findMany({
              where: {
                variantId: item.variantId,
                warehouseId: { not: targetWhId },
                physicalQty: { gt: 0 },
              },
              orderBy: { physicalQty: "desc" },
            });

            const bestDonor =
              donorStocks.find((s) => s.physicalQty >= missingQty)
                ?.warehouseId ||
              donorStocks[0]?.warehouseId ||
              otherWarehouses[0]?.id ||
              warehouse.id;

            if (bestDonor && bestDonor !== targetWhId) {
              const snap = itemsToSnapshot.find(
                (s) => s.variantId === item.variantId,
              );
              const list = transferRequestsNeeded.get(bestDonor) || [];
              list.push({
                variantId: item.variantId,
                requestedQty: missingQty,
                productName: snap?.productName || "Article",
                sku: snap?.sku || item.variantId,
              });
              transferRequestsNeeded.set(bestDonor, list);
            }
          }
        }
      } else {
        // Deduct stock for delivery order from assigned/available warehouse
        for (const item of dto.items) {
          let targetWhId = warehouse.id;
          const defaultStock = await tx.stock.findUnique({
            where: {
              variantId_warehouseId: {
                variantId: item.variantId,
                warehouseId: warehouse.id,
              },
            },
          });
          if (!defaultStock || defaultStock.physicalQty < item.quantity) {
            const anyStock = await tx.stock.findFirst({
              where: {
                variantId: item.variantId,
                physicalQty: { gte: item.quantity },
              },
            });
            if (anyStock) {
              targetWhId = anyStock.warehouseId;
            } else if (!defaultStock) {
              const variantRec = await tx.productVariant.findUnique({
                where: { id: item.variantId },
                include: { product: { select: { dimensionsJson: true } } },
              });
              const metaQty = Number(
                (variantRec?.product?.dimensionsJson as any)?.stockQuantity ??
                  0,
              );
              if (metaQty >= item.quantity) {
                await tx.stock.create({
                  data: {
                    variantId: item.variantId,
                    warehouseId: warehouse.id,
                    physicalQty: metaQty,
                    reservedQty: 0,
                  },
                });
              }
            }
          }
          await this.inventoryService.deductStock(
            item.variantId,
            targetWhId,
            item.quantity,
            "ONLINE_SALE",
            reference,
            userId || "GUEST",
            false,
            tx,
          );
        }
      }

      // If coupon used, increment usage count & create usage record
      if (appliedCoupon) {
        await tx.coupon.update({
          where: { id: appliedCoupon.id },
          data: { usageCount: { increment: 1 } },
        });
      }

      // Create Order
      const newOrder = await tx.order.create({
        data: {
          reference,
          customerId,
          guestEmail: resolvedGuestEmail,
          guestPhone: dto.guestInfo?.phone || null,
          guestName: dto.guestInfo
            ? `${dto.guestInfo.firstName || ""} ${dto.guestInfo.lastName || ""}`.trim() || null
            : null,
          guestData: dto.guestInfo?.extraFields || null,
          status: OrderStatus.PENDING,
          channel: dto.channel || OrderChannel.ONLINE,
          subtotalAmount: subtotal,
          discountAmount,
          taxAmount,
          shippingAmount,
          totalAmount,
          currency: "TND",
          couponId: appliedCoupon?.id || null,
          couponCode: appliedCoupon?.code || null,
          couponDiscount: appliedCoupon ? discountAmount : null,
          shippingAddressJson: dto.shippingAddress as any,
          billingAddressJson: (dto.billingAddress ||
            dto.shippingAddress) as any,
          deliveryMethodId: isShowroomPickup
            ? `SHOWROOM_PICKUP:${pickupShowroom?.code || ""}`
            : selectedQuote.code,
          fulfillmentType: isShowroomPickup ? "SHOWROOM_PICKUP" : "DELIVERY",
          deliveryCompanyId: isShowroomPickup
            ? null
            : selectedQuote?.companyId || null,
          deliveryMethodType: isShowroomPickup
            ? null
            : (selectedQuote?.method as DeliveryCalculationMethod) || null,
          deliveryDistanceKm:
            !isShowroomPickup && selectedQuote?.distanceKm !== undefined
              ? new Decimal(selectedQuote.distanceKm)
              : null,
          deliveryTotalWeightKg:
            !isShowroomPickup && selectedQuote?.totalWeightKg !== undefined
              ? new Decimal(selectedQuote.totalWeightKg)
              : null,
          pickupShowroomId: isShowroomPickup
            ? pickupShowroom?.id || null
            : null,
          notes: dto.notes,
          items: {
            create: itemsToSnapshot.map((it) => ({
              productId: it.productId,
              variantId: it.variantId,
              productName: it.productName,
              variantName: it.variantName,
              sku: it.sku,
              imageUrl: it.imageUrl,
              unitPrice: it.unitPrice,
              taxRate: it.taxRate,
              quantity: it.quantity,
              totalPrice: it.totalPrice,
            })),
          },
          statusHistory: {
            create: {
              fromStatus: null,
              toStatus: OrderStatus.PENDING,
              changedBy: userId || "GUEST",
              comment: isShowroomPickup
                ? `Retrait Showroom (${pickupShowroom?.name})${
                    transferRequestsNeeded.size > 0
                      ? " — Demande de transfert interne inter-dépôts créée"
                      : " — Stock disponible en showroom"
                  }`
                : `Commande en livraison${selectedQuote ? ` (${selectedQuote.name})` : ""}`,
            },
          },
        },
        include: {
          items: true,
          deliveryCompany: {
            select: { id: true, name: true, code: true, defaultMethod: true },
          },
          pickupShowroom: {
            include: {
              warehouse: { select: { id: true, name: true, code: true } },
            },
          },
          statusHistory: { orderBy: { createdAt: "desc" } },
        },
      });

      // Create DB Delivery tracking record if using DeliveryCompany
      if (!isShowroomPickup && selectedQuote?.companyId) {
        const blRef = await allocateSystemDocumentReference(
          tx,
          "BL",
          "{PREFIX}-{YY}{MM}-{SEQ4}",
        );
        await tx.delivery.create({
          data: {
            orderId: newOrder.id,
            companyId: selectedQuote.companyId,
            trackingNumber: blRef,
            status: DeliveryStatus.ASSIGNED,
            notes: `Calcul ${selectedQuote.method} (${selectedQuote.matchedBracketLabel || "Standard"})`,
          },
        });
      }

      // Create Pending Internal Transfer Requests & Notifications for Showroom Pickup shortfalls
      const createdTransfers: any[] = [];
      if (
        isShowroomPickup &&
        pickupShowroom &&
        transferRequestsNeeded.size > 0
      ) {
        for (const [fromWhId, reqItems] of transferRequestsNeeded.entries()) {
          const requestRef = await allocateSystemDocumentReference(
            tx,
            "DTR",
            "{PREFIX}-{YYYY}-{SEQ4}",
          );
          const trfRef = await allocateSystemDocumentReference(
            tx,
            "TRF",
            "{PREFIX}-{YYYY}-{SEQ4}",
          );
          const fromWh = await tx.warehouse.findUnique({
            where: { id: fromWhId },
          });

          const transfer = await tx.stockTransfer.create({
            data: {
              reference: trfRef,
              requestRef,
              requestType: "SHOWROOM_PICKUP",
              orderId: newOrder.id,
              showroomId: pickupShowroom.id,
              fromWarehouseId: fromWhId,
              toWarehouseId: pickupShowroom.warehouseId,
              status: StockTransferStatus.PENDING,
              requestedBy: userId || dto.guestInfo?.email || "CHECKOUT_CLIENT",
              notes: `Réassort automatique pour commande ${reference} — Retrait showroom ${pickupShowroom.name}`,
              items: {
                create: reqItems.map((ri) => ({
                  variantId: ri.variantId,
                  requestedQty: ri.requestedQty,
                  transferredQty: 0,
                })),
              },
            },
            include: {
              fromWarehouse: true,
              toWarehouse: true,
              items: true,
            },
          });

          await tx.notification.create({
            data: {
              type: NotificationType.TRANSFER_REQUEST,
              title: `Demande de transfert Showroom (${requestRef})`,
              body: `Commande ${reference} (${pickupShowroom.name}) : transfert requis de ${reqItems
                .map((x) => `${x.requestedQty}x ${x.productName}`)
                .join(", ")} depuis ${fromWh?.name || fromWhId} vers ${
                pickupShowroom.warehouse?.name || pickupShowroom.warehouseId
              }.`,
              link: `/dashboard/transfers/${transfer.id}`,
              metadata: {
                channel: "STOCK",
                severity: "WARNING",
                targetRoles: "ROOT / SUPER_ADMIN / WEBSITE_MANAGER",
                transferId: transfer.id,
                orderId: newOrder.id,
                orderReference: reference,
                requestRef,
                bonRef: trfRef,
              },
            },
          });

          createdTransfers.push(transfer);
        }
      }

      if (appliedCoupon) {
        await tx.couponUsage.create({
          data: {
            couponId: appliedCoupon.id,
            orderId: newOrder.id,
            customerId,
          },
        });
      }

      // Record initial payment record
      await tx.payment.create({
        data: {
          order: { connect: { id: newOrder.id } },
          amount: totalAmount,
          currency: "TND",
          method: dto.paymentMethod as any,
          status: "PENDING",
          idempotencyKey: `PAY-${newOrder.reference}-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        },
      });

      return {
        ...newOrder,
        transferRequests: createdTransfers,
      };
    });

    // Persist browser matching context and immediately notify Meta Conversions API of OrderPending
    // (custom event, separate from Purchase which fires strictly on CONFIRMED+).
    try {
      const prevGd = ((createdOrder as any).guestData || {}) as Record<string, any>;
      await this.prisma.order.update({
        where: { id: createdOrder.id },
        data: {
          guestData: {
            ...(prevGd && typeof prevGd === "object" ? prevGd : {}),
            metaCtx: {
              clientIp: reqCtx?.clientIp || null,
              userAgent: reqCtx?.userAgent || null,
              sourceUrl: reqCtx?.refererUrl || null,
              fbp: sanitizeValidMetaFbp(reqCtx?.fbp) || null,
              fbc: sanitizeValidMetaFbc(reqCtx?.fbc) || null,
              externalId: reqCtx?.externalId || null,
              marketingConsent: dto.marketingConsent === true,
              capturedAt: new Date().toISOString(),
            },
          } as any,
        },
      });
      void dispatchOrderStageMetaEvent(this.prisma, createdOrder.id, "PENDING").catch(
        () => null,
      );
    } catch {
      // Non-blocking
    }

    return {
      ...createdOrder,
      confirmationToken: generateOrderProofToken(
        createdOrder.id,
        createdOrder.reference,
      ),
    };
  }

  async findMyOrders(userId: string, query: QueryOrdersDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { customer: true },
    });

    if (!user) {
      return {
        data: [],
        meta: { page: 1, limit: 20, total: 0, totalPages: 0 },
      };
    }

    let customerId = user.customer?.id;
    if (!customerId) {
      const byEmail = await this.prisma.customer.findUnique({
        where: { email: user.email.toLowerCase() },
      });
      if (byEmail) {
        customerId = byEmail.id;
      }
    }

    if (customerId) {
      return this.findAll({ ...query, customerId });
    }

    const page = query.page ? Number(query.page) : 1;
    const limit = query.limit ? Number(query.limit) : 20;
    return { data: [], meta: { page, limit, total: 0, totalPages: 0 } };
  }

  async findAll(query: QueryOrdersDto) {
    const page = query.page ? Number(query.page) : 1;
    const limit = query.limit ? Number(query.limit) : 20;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (query.status) {
      where.status = query.status;
    }

    if (query.channel) {
      where.channel = query.channel;
    }

    if (query.customerId) {
      where.customerId = query.customerId;
    }

    if (query.search) {
      where.OR = [
        { reference: { contains: query.search, mode: "insensitive" } },
        { guestName: { contains: query.search, mode: "insensitive" } },
        { guestEmail: { contains: query.search, mode: "insensitive" } },
        { guestPhone: { contains: query.search, mode: "insensitive" } },
        {
          customer: {
            OR: [
              { firstName: { contains: query.search, mode: "insensitive" } },
              { lastName: { contains: query.search, mode: "insensitive" } },
              { email: { contains: query.search, mode: "insensitive" } },
            ],
          },
        },
      ];
    }

    if (query.startDate || query.endDate) {
      where.createdAt = {};
      if (query.startDate) where.createdAt.gte = new Date(query.startDate);
      if (query.endDate) where.createdAt.lte = new Date(query.endDate);
    }

    if (!where.isDeleted) {
      where.isDeleted = false;
    }

    const [total, orders] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
        include: {
          customer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              phone: true,
            },
          },
          deliveryCompany: {
            select: { id: true, name: true, code: true, defaultMethod: true },
          },
          pickupShowroom: { select: { id: true, name: true, code: true } },
          stockTransfers: {
            select: {
              id: true,
              reference: true,
              requestRef: true,
              status: true,
            },
          },
          items: true,
          payments: { take: 1, orderBy: { createdAt: "desc" } },
        },
      }),
    ]);

    return {
      data: orders,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  private maskContactEmail(raw?: string | null): string | null {
    const val = String(raw || "").trim();
    const at = val.indexOf("@");
    if (at <= 1) return val ? "***" : null;
    return `${val[0]}***${val.slice(at)}`;
  }

  private maskContactPhone(raw?: string | null): string | null {
    const val = String(raw || "").trim();
    if (!val) return null;
    return val.length <= 4 ? "***" : `***${val.slice(-4)}`;
  }

  async findOne(
    idOrReference: string,
    accessContext?: { user?: any; proofToken?: string },
  ) {
    const order = await this.prisma.order.findFirst({
      where: {
        OR: [{ id: idOrReference }, { reference: idOrReference }],
      },
      include: {
        customer: {
          select: {
            id: true,
            userId: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
        items: {
          include: {
            product: {
              select: { id: true, name: true, nameAr: true, slug: true },
            },
            variant: { select: { id: true, sku: true, name: true } },
          },
        },
        statusHistory: { orderBy: { createdAt: "desc" } },
        payments: true,
        delivery: {
          include: {
            company: { select: { id: true, name: true, code: true } },
          },
        },
        deliveryCompany: {
          select: { id: true, name: true, code: true, defaultMethod: true },
        },
        pickupShowroom: {
          include: {
            warehouse: { select: { id: true, name: true, code: true } },
          },
        },
        stockTransfers: {
          include: {
            fromWarehouse: { select: { id: true, name: true, code: true } },
            toWarehouse: { select: { id: true, name: true, code: true } },
          },
        },
        invoices: true,
      },
    });

    if (!order) {
      throw new NotFoundException(`Commande introuvable : ${idOrReference}`);
    }

    if (!accessContext) {
      return order;
    }

    const user = accessContext.user;
    const roles: string[] = Array.isArray(user?.roles) ? user.roles : [];
    const isStaff = roles.some((r) => r && r !== "CLIENT");
    if (isStaff) {
      return order;
    }

    const userEmail = String(user?.email || "")
      .trim()
      .toLowerCase();
    const isOwner = Boolean(
      user &&
      ((order.customer?.userId && order.customer.userId === user.id) ||
        (userEmail && order.customer?.email?.toLowerCase() === userEmail) ||
        (userEmail && order.guestEmail?.toLowerCase() === userEmail)),
    );
    if (isOwner) {
      return order;
    }

    if (
      verifyOrderProofToken(order.id, order.reference, accessContext.proofToken)
    ) {
      return {
        id: order.id,
        reference: order.reference,
        status: order.status,
        channel: order.channel,
        fulfillmentType: order.fulfillmentType,
        deliveryMethodId: order.deliveryMethodId,
        paymentMethod: order.payments?.[0]?.method || null,
        subtotalAmount: order.subtotalAmount,
        discountAmount: order.discountAmount,
        shippingAmount: order.shippingAmount,
        taxAmount: order.taxAmount,
        totalAmount: order.totalAmount,
        couponCode: order.couponCode,
        createdAt: order.createdAt,
        guestName: order.guestName,
        guestData: order.guestData,
        guestEmail: this.maskContactEmail(
          order.guestEmail || order.customer?.email,
        ),
        guestPhone: this.maskContactPhone(
          order.guestPhone || order.customer?.phone,
        ),
        deliveryCompany: order.deliveryCompany,
        pickupShowroom: order.pickupShowroom
          ? {
              id: order.pickupShowroom.id,
              name: order.pickupShowroom.name,
              code: order.pickupShowroom.code,
              address: order.pickupShowroom.address,
            }
          : null,
        items: order.items,
        statusHistory: order.statusHistory.map((h) => ({
          id: h.id,
          fromStatus: h.fromStatus,
          toStatus: h.toStatus,
          createdAt: h.createdAt,
        })),
        payments: (order.payments || []).map((p) => ({
          id: p.id,
          amount: p.amount,
          currency: p.currency,
          method: p.method,
          status: p.status,
        })),
        confirmationToken: generateOrderProofToken(order.id, order.reference),
      };
    }

    if (!user) {
      throw new UnauthorizedException(
        "Authentification ou jeton de confirmation requis pour consulter cette commande.",
      );
    }
    throw new ForbiddenException(
      "Vous n’êtes pas autorisé à consulter cette commande.",
    );
  }

  private isHighRankedUser(user?: any): boolean {
    if (!user) return true; // Internal system call without HTTP user context
    const roles: string[] = Array.isArray(user?.roles) ? user.roles : [];
    return roles.includes('ROOT') || roles.includes('SUPER_ADMIN');
  }

  private async notifyHighRankedUsers(title: string, message: string, link: string) {
    try {
      const admins = await this.prisma.user.findMany({
        where: {
          isActive: true,
          userRoles: { some: { role: { name: { in: ['ROOT', 'SUPER_ADMIN'] } } } },
        },
        select: { id: true },
      });
      if (admins.length === 0) return;
      await this.prisma.notification.createMany({
        data: admins.map((a) => ({
          userId: a.id,
          type: 'SYSTEM' as any,
          title,
          body: message,
          link,
          metadata: {
            channel: 'ORDER_GOVERNANCE',
            severity: 'WARNING',
            targetRoles: 'ROOT,SUPER_ADMIN',
          } as any,
          isRead: false,
        })),
      });
    } catch {
      // Non-blocking notification
    }
  }

  private async appendAutoStockOut(order: any, operatorName: string) {
    try {
      const genSetting = await this.prisma.settings.findUnique({ where: { key: 'sys.generalSettings' } });
      const genVal = genSetting?.value ? JSON.parse(genSetting.value) : {};
      if (genVal?.stockDeductionMode === 'MANUAL') return;

      const stockOutSetting = await this.prisma.settings.findUnique({ where: { key: 'sys.stockOuts' } });
      const existingList: any[] = stockOutSetting?.value ? JSON.parse(stockOutSetting.value) : [];
      const arr = Array.isArray(existingList) ? existingList : [];
      if (arr.some((s) => s?.destinationReference === order.reference)) return;

      const showroomPos = order.pickupShowroomId
        ? await this.prisma.pointOfSale.findUnique({
            where: { id: order.pickupShowroomId },
            include: { warehouse: true },
          })
        : null;
      const defaultWh =
        showroomPos?.warehouse ||
        (await this.prisma.warehouse.findFirst({ where: { isDefault: true } }));

      const items = (order.items || []).map((it: any) => ({
        variantId: it.variantId || undefined,
        name: it.productName || 'Article',
        sku: it.sku || 'CMD',
        locationCode: defaultWh?.code || 'WH-CENTRAL',
        quantity: Number(it.quantity || 1),
      }));
      const totalPieces = items.reduce((s: number, it: any) => s + it.quantity, 0);

      const newEntry = {
        id: `bs-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        reference: `BS-${order.reference}`,
        warehouseId: defaultWh?.id,
        warehouseName: defaultWh?.name || 'Dépôt Principal',
        destinationType: 'CUSTOMER_DELIVERY',
        destinationReference: order.reference,
        destinationRecipient: order.guestName || 'Client',
        status: order.status === OrderStatus.DELIVERED ? 'DISPATCHED' : 'PACKED',
        operatorName,
        totalPieces,
        packageCount: 1,
        stockApplied: true,
        createdAt: new Date().toISOString(),
        dispatchedAt: order.status === OrderStatus.DELIVERED ? new Date().toISOString() : null,
        items,
      };
      const serialized = JSON.stringify([newEntry, ...arr]);
      await this.prisma.settings.upsert({
        where: { key: 'sys.stockOuts' },
        update: { value: serialized, updatedBy: operatorName },
        create: { key: 'sys.stockOuts', value: serialized, group: 'system', updatedBy: operatorName },
      });
    } catch {
      // Non-blocking stock-out sync
    }
  }

  async updateOrderDetails(
    idOrReference: string,
    dto: UpdateOrderDetailsDto,
    user: any,
  ) {
    const roles: string[] = Array.isArray(user?.roles) ? user.roles : [];
    if (!user || (!roles.includes("ROOT") && !roles.includes("SUPER_ADMIN"))) {
      throw new ForbiddenException(
        "Seuls les utilisateurs ROOT et SUPER_ADMIN peuvent modifier une commande.",
      );
    }

    const order = await this.prisma.order.findFirst({
      where: {
        isDeleted: false,
        OR: [{ id: idOrReference }, { reference: idOrReference }],
      },
      include: {
        items: true,
        customer: true,
        delivery: true,
        payments: true,
      },
    });

    if (!order) {
      throw new NotFoundException(`Commande introuvable : ${idOrReference}`);
    }

    const operatorName = user?.email || user?.id || "ROOT";
    const existingAddr = ((order.shippingAddressJson || {}) as Record<string, any>);
    const incomingAddr = dto.shippingAddress || {};

    let derivedFirstName = incomingAddr.firstName ?? existingAddr.firstName ?? "";
    let derivedLastName = incomingAddr.lastName ?? existingAddr.lastName ?? "";
    const cleanCustomerName =
      dto.customerName !== undefined ? dto.customerName.trim() : undefined;
    if (cleanCustomerName) {
      const parts = cleanCustomerName.split(/\s+/);
      if (incomingAddr.firstName === undefined) derivedFirstName = parts[0] || "";
      if (incomingAddr.lastName === undefined) {
        derivedLastName = parts.slice(1).join(" ") || "";
      }
    }

    const cleanPhone =
      dto.customerPhone !== undefined
        ? dto.customerPhone.trim()
        : incomingAddr.phone !== undefined
          ? incomingAddr.phone.trim()
          : existingAddr.phone || order.guestPhone || "";

    const cleanEmail =
      dto.customerEmail !== undefined
        ? dto.customerEmail.trim()
        : incomingAddr.email !== undefined
          ? incomingAddr.email.trim()
          : existingAddr.email || order.guestEmail || "";

    const mergedShippingAddr: Record<string, any> = {
      ...existingAddr,
      ...(incomingAddr.street !== undefined ? { street: incomingAddr.street.trim() } : {}),
      ...(incomingAddr.street2 !== undefined ? { street2: incomingAddr.street2.trim() } : {}),
      ...(incomingAddr.city !== undefined ? { city: incomingAddr.city.trim() } : {}),
      ...(incomingAddr.state !== undefined ? { state: incomingAddr.state.trim() } : {}),
      ...(incomingAddr.postalCode !== undefined ? { postalCode: incomingAddr.postalCode.trim() } : {}),
      ...(incomingAddr.country !== undefined ? { country: incomingAddr.country.trim() } : {}),
      firstName: derivedFirstName,
      lastName: derivedLastName,
      phone: cleanPhone,
      ...(cleanEmail ? { email: cleanEmail } : {}),
    };

    const nextFulfillmentType =
      dto.fulfillmentType ?? order.fulfillmentType ?? "DELIVERY";

    let nextDeliveryCompanyId: string | null =
      dto.deliveryCompanyId !== undefined
        ? dto.deliveryCompanyId || null
        : order.deliveryCompanyId;
    let nextDeliveryMethodType: DeliveryCalculationMethod | null =
      dto.deliveryMethodType !== undefined
        ? dto.deliveryMethodType || null
        : order.deliveryMethodType;
    let nextPickupShowroomId: string | null =
      dto.pickupShowroomId !== undefined
        ? dto.pickupShowroomId || null
        : order.pickupShowroomId;

    if (nextFulfillmentType === "SHOWROOM_PICKUP") {
      if (dto.pickupShowroomId !== undefined && nextPickupShowroomId) {
        const sr = await this.prisma.pointOfSale.findUnique({
          where: { id: nextPickupShowroomId },
        });
        if (!sr) {
          throw new BadRequestException("Showroom introuvable.");
        }
      }
      if (dto.deliveryCompanyId === undefined) {
        nextDeliveryCompanyId = null;
        nextDeliveryMethodType = null;
      }
    } else if (nextDeliveryCompanyId) {
      const comp = await this.prisma.deliveryCompany.findUnique({
        where: { id: nextDeliveryCompanyId },
      });
      if (!comp) {
        throw new BadRequestException("Société de livraison introuvable.");
      }
      if (dto.deliveryMethodType === undefined) {
        nextDeliveryMethodType = comp.defaultMethod;
      }
    }

    const nextShippingAmount =
      dto.shippingAmount !== undefined
        ? Decimal.max(0, new Decimal(dto.shippingAmount))
        : nextFulfillmentType === "SHOWROOM_PICKUP" && dto.fulfillmentType === "SHOWROOM_PICKUP"
          ? new Decimal(0)
          : new Decimal(order.shippingAmount || 0);

    // Prepare updated items list
    const existingItemMap = new Map(order.items.map((it) => [it.id, it]));
    const finalItems: Array<{
      id?: string;
      productId: string;
      variantId: string | null;
      productName: string;
      variantName: string | null;
      sku: string;
      imageUrl: string | null;
      unitPrice: Decimal;
      discountPrice: Decimal | null;
      taxRate: Decimal;
      quantity: number;
      totalPrice: Decimal;
    }> = [];

    if (Array.isArray(dto.items) && dto.items.length > 0) {
      for (const line of dto.items) {
        const prev = line.id ? existingItemMap.get(line.id) : undefined;
        if (prev) {
          const unitPrice =
            line.unitPrice !== undefined
              ? Decimal.max(0, new Decimal(line.unitPrice))
              : new Decimal(prev.unitPrice);
          const quantity = Math.max(1, Number(line.quantity ?? prev.quantity ?? 1));
          const totalPrice = unitPrice.times(quantity);
          finalItems.push({
            id: prev.id,
            productId: prev.productId,
            variantId: prev.variantId,
            productName:
              line.productName !== undefined
                ? line.productName.trim() || prev.productName
                : prev.productName,
            variantName:
              line.variantName !== undefined ? line.variantName : prev.variantName,
            sku: line.sku !== undefined ? line.sku.trim() || prev.sku : prev.sku,
            imageUrl: prev.imageUrl,
            unitPrice,
            discountPrice: prev.discountPrice,
            taxRate: new Decimal(prev.taxRate || 0.19),
            quantity,
            totalPrice,
          });
        } else if (line.productId) {
          const prod = await this.prisma.product.findUnique({
            where: { id: line.productId },
            include: { images: { orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }], take: 1 } },
          });
          if (!prod) {
            throw new BadRequestException(`Article introuvable : ${line.productId}`);
          }
          const unitPrice = Decimal.max(
            0,
            new Decimal(
              line.unitPrice !== undefined
                ? line.unitPrice
                : prod.discountPrice ?? prod.sellingPrice,
            ),
          );
          const quantity = Math.max(1, Number(line.quantity ?? 1));
          finalItems.push({
            productId: prod.id,
            variantId: line.variantId || null,
            productName: line.productName?.trim() || prod.name,
            variantName: line.variantName ?? null,
            sku: line.sku?.trim() || prod.sku,
            imageUrl: prod.images?.[0]?.url || null,
            unitPrice,
            discountPrice: null,
            taxRate: new Decimal(prod.taxRate || 0.19),
            quantity,
            totalPrice: unitPrice.times(quantity),
          });
        }
      }
      if (finalItems.length === 0) {
        throw new BadRequestException("Une commande doit contenir au moins un article.");
      }
    } else {
      for (const prev of order.items) {
        finalItems.push({
          id: prev.id,
          productId: prev.productId,
          variantId: prev.variantId,
          productName: prev.productName,
          variantName: prev.variantName,
          sku: prev.sku,
          imageUrl: prev.imageUrl,
          unitPrice: new Decimal(prev.unitPrice),
          discountPrice: prev.discountPrice,
          taxRate: new Decimal(prev.taxRate || 0.19),
          quantity: prev.quantity,
          totalPrice: new Decimal(prev.totalPrice),
        });
      }
    }

    const subtotalAmount = finalItems.reduce(
      (sum, it) => sum.plus(it.totalPrice),
      new Decimal(0),
    );
    const nextDiscountAmount = Decimal.min(
      subtotalAmount,
      dto.discountAmount !== undefined
        ? Decimal.max(0, new Decimal(dto.discountAmount))
        : new Decimal(order.discountAmount || 0),
    );
    const subtotalAfterDiscount = Decimal.max(0, subtotalAmount.minus(nextDiscountAmount));
    const taxAmount = calculateTaxInclusiveTotals(
      finalItems.map((it) => ({
        amountTtc: it.totalPrice,
        taxRate: it.taxRate,
      })),
      nextDiscountAmount,
    ).taxAmount;
    const totalAmount = subtotalAfterDiscount.plus(nextShippingAmount);

    const updatedOrder = await this.prisma.$transaction(async (tx) => {
      if (Array.isArray(dto.items) && dto.items.length > 0) {
        const keptIds = new Set(finalItems.map((it) => it.id).filter(Boolean) as string[]);
        for (const existing of order.items) {
          if (!keptIds.has(existing.id)) {
            await tx.orderItem.delete({ where: { id: existing.id } });
          }
        }
        for (const line of finalItems) {
          if (line.id) {
            await tx.orderItem.update({
              where: { id: line.id },
              data: {
                productName: line.productName,
                variantName: line.variantName,
                sku: line.sku,
                unitPrice: line.unitPrice,
                quantity: line.quantity,
                totalPrice: line.totalPrice,
              },
            });
          } else {
            await tx.orderItem.create({
              data: {
                orderId: order.id,
                productId: line.productId,
                variantId: line.variantId,
                productName: line.productName,
                variantName: line.variantName,
                sku: line.sku,
                imageUrl: line.imageUrl,
                unitPrice: line.unitPrice,
                taxRate: line.taxRate,
                quantity: line.quantity,
                totalPrice: line.totalPrice,
              },
            });
          }
        }
      }

      const nextGuestName =
        cleanCustomerName !== undefined
          ? cleanCustomerName || order.guestName
          : `${derivedFirstName} ${derivedLastName}`.trim() || order.guestName;

      await tx.order.update({
        where: { id: order.id },
        data: {
          guestName: nextGuestName,
          ...(cleanPhone ? { guestPhone: cleanPhone } : {}),
          ...(cleanEmail ? { guestEmail: cleanEmail } : {}),
          shippingAddressJson: mergedShippingAddr as any,
          billingAddressJson: mergedShippingAddr as any,
          fulfillmentType: nextFulfillmentType,
          deliveryCompanyId: nextDeliveryCompanyId,
          deliveryMethodType: nextDeliveryMethodType,
          pickupShowroomId: nextPickupShowroomId,
          subtotalAmount,
          discountAmount: nextDiscountAmount,
          taxAmount,
          shippingAmount: nextShippingAmount,
          totalAmount,
          ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
          isUpdated: true,
          updatedBy: operatorName,
        },
      });

      if (order.delivery && nextDeliveryCompanyId !== order.delivery.companyId) {
        await tx.delivery.update({
          where: { id: order.delivery.id },
          data: { companyId: nextDeliveryCompanyId },
        });
      }

      await tx.payment.updateMany({
        where: { orderId: order.id, status: "PENDING" as any },
        data: { amount: totalAmount },
      });

      const changesSummary: string[] = [];
      if (dto.shippingAddress || cleanCustomerName || cleanPhone) {
        changesSummary.push(
          `Livraison: ${mergedShippingAddr.street || ""}, ${mergedShippingAddr.city || ""} (${mergedShippingAddr.state || ""})`,
        );
      }
      if (dto.shippingAmount !== undefined || dto.deliveryCompanyId !== undefined) {
        changesSummary.push(`Frais livraison: ${nextShippingAmount.toFixed(3)} TND`);
      }
      if (dto.items?.length || dto.discountAmount !== undefined) {
        changesSummary.push(`Total TTC: ${totalAmount.toFixed(3)} TND`);
      }

      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: order.status,
          toStatus: order.status,
          changedBy: operatorName,
          comment:
            dto.editReason?.trim() ||
            `Édition commande par ROOT/SUPER_ADMIN (${changesSummary.join(" | ") || "Mise à jour fiche"})`,
        },
      });

      await syncOrderErpDocuments(tx, order.id, {
        oldStatus: order.status,
        newStatus: order.status,
        operatorName,
        inventoryService: this.inventoryService,
      });

      return tx.order.findUnique({
        where: { id: order.id },
        include: {
          customer: {
            select: {
              id: true,
              userId: true,
              firstName: true,
              lastName: true,
              email: true,
              phone: true,
            },
          },
          items: {
            include: {
              product: {
                select: { id: true, name: true, nameAr: true, slug: true },
              },
              variant: { select: { id: true, sku: true, name: true } },
            },
          },
          statusHistory: { orderBy: { createdAt: "desc" } },
          payments: true,
          delivery: {
            include: {
              company: { select: { id: true, name: true, code: true } },
            },
          },
          deliveryCompany: {
            select: { id: true, name: true, code: true, defaultMethod: true },
          },
          pickupShowroom: {
            include: {
              warehouse: { select: { id: true, name: true, code: true } },
            },
          },
          stockTransfers: {
            include: {
              fromWarehouse: { select: { id: true, name: true, code: true } },
              toWarehouse: { select: { id: true, name: true, code: true } },
            },
          },
          invoices: true,
        },
      });
    });

    return updatedOrder;
  }

  async updateStatus(
    id: string,
    newStatus: OrderStatus,
    changedBy: string,
    comment?: string,
    user?: any,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: { items: true },
    });

    if (!order) {
      throw new NotFoundException("Commande introuvable.");
    }

    const oldStatus = order.status;
    if (oldStatus === newStatus) {
      return order;
    }

    // State machine check
    if (oldStatus === OrderStatus.CANCELLED) {
      throw new BadRequestException(
        "Une commande déjà annulée ne peut pas être modifiée.",
      );
    }

    if (
      oldStatus === OrderStatus.DELIVERED &&
      newStatus !== OrderStatus.REFUNDED
    ) {
      throw new BadRequestException(
        "Une commande livrée ne peut plus changer de statut hormis pour remboursement.",
      );
    }

    if (user && !this.isHighRankedUser(user)) {
      const existingGd = ((order.guestData || {}) as Record<string, any>);
      const pendingEdit = {
        requestedBy: changedBy,
        requestedAt: new Date().toISOString(),
        nextStatus: newStatus,
        comment: comment || '',
        changes: [
          {
            field: 'status',
            label: 'Statut commande',
            from: oldStatus,
            to: newStatus,
          },
        ],
      };
      const updatedPending = await this.prisma.order.update({
        where: { id: order.id },
        data: {
          guestData: { ...existingGd, pendingEdit } as any,
        },
        include: {
          statusHistory: { orderBy: { createdAt: 'desc' } },
          items: true,
        },
      });
      await this.notifyHighRankedUsers(
        `Validation modification requise — ${order.reference}`,
        `${changedBy} demande le passage de ${oldStatus} à ${newStatus}.`,
        `/dashboard/orders/${order.id}`,
      );
      return {
        pendingApproval: true,
        order: updatedPending,
        message: 'Modification enregistrée en attente de validation par un responsable (ROOT / Super Admin).',
      };
    }

    const updateData: any = {
      status: newStatus,
    };

    if (newStatus === OrderStatus.CONFIRMED && !order.confirmedAt) {
      updateData.confirmedAt = new Date();
    } else if (newStatus === OrderStatus.SHIPPED && !order.shippedAt) {
      updateData.shippedAt = new Date();
    } else if (newStatus === OrderStatus.DELIVERED && !order.deliveredAt) {
      updateData.deliveredAt = new Date();
    } else if (newStatus === OrderStatus.CANCELLED && !order.cancelledAt) {
      updateData.cancelledAt = new Date();
    }

    const finalUpdated = await this.prisma.$transaction(async (tx) => {
      // If cancelled, restore physical stock to default warehouse
      if (newStatus === OrderStatus.CANCELLED) {
        const defaultWh = await tx.warehouse.findFirst({
          where: { isDefault: true },
        });
        if (defaultWh) {
          for (const item of order.items) {
            if (item.variantId) {
              const existingStock = await tx.stock.findUnique({
                where: {
                  variantId_warehouseId: {
                    variantId: item.variantId,
                    warehouseId: defaultWh.id,
                  },
                },
              });
              const currentQty = existingStock?.physicalQty ?? 0;
              await this.inventoryService.adjustStock(
                {
                  variantId: item.variantId,
                  warehouseId: defaultWh.id,
                  newPhysicalQty: currentQty + item.quantity,
                  reason: `Rétablissement stock suite annulation commande ${order.reference}`,
                },
                changedBy,
                tx,
              );
            }
          }
        }
      }

      // Record status history
      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: oldStatus,
          toStatus: newStatus,
          changedBy,
          comment: comment || `Passage de l'état ${oldStatus} à ${newStatus}`,
        },
      });

      const updated = await tx.order.update({
        where: { id: order.id },
        data: updateData,
        include: {
          statusHistory: { orderBy: { createdAt: "desc" } },
          items: true,
          customer: true,
        },
      });

      if (updated.customer?.userId) {
        const notifType =
          newStatus === OrderStatus.CANCELLED
            ? "ORDER_CANCELLED"
            : newStatus === OrderStatus.DELIVERED
              ? "ORDER_DELIVERED"
              : newStatus === OrderStatus.SHIPPED ||
                  newStatus === OrderStatus.OUT_FOR_DELIVERY
                ? "ORDER_SHIPPED"
                : "ORDER_CONFIRMED";

        await tx.notification
          .create({
            data: {
              userId: updated.customer.userId,
              type: notifType as any,
              title: `Commande ${updated.reference} : statut mis à jour`,
              body: `Votre commande est passée de ${oldStatus} à ${newStatus}.${comment ? ` Note : ${comment}` : ""}`,
              link: `/order-confirmation/${updated.reference}`,
              metadata: {
                channel: "ORDER",
                severity:
                  newStatus === OrderStatus.CANCELLED ? "WARNING" : "INFO",
                targetRoles: "CLIENT",
                orderReference: updated.reference,
                oldStatus,
                newStatus,
              } as any,
            },
          })
          .catch(() => null);
      }

      await syncOrderErpDocuments(tx, updated.id, {
        oldStatus,
        newStatus,
        operatorName: changedBy,
        inventoryService: this.inventoryService,
      });

      const reloaded = await tx.order.findUnique({
        where: { id: order.id },
        include: {
          statusHistory: { orderBy: { createdAt: "desc" } },
          items: true,
          customer: true,
          payments: { orderBy: { createdAt: "desc" } },
          delivery: { include: { company: true } },
          invoices: true,
        },
      });

      return reloaded || updated;
    });

    const stage = mapOrderStatusToMetaStage(newStatus);
    if (stage) {
      void dispatchOrderStageMetaEvent(this.prisma, order.id, stage, {
        oldStatus,
        newStatus,
      }).catch(() => null);
    } else if (newStatus === OrderStatus.CONFIRMED) {
      void this.sendMetaPurchaseIfConfirmed(order.id).catch(() => null);
    }

    return finalUpdated;
  }

  /**
   * Sends exactly one Meta CAPI "Purchase" per order, only once it reaches CONFIRMED (or beyond).
   * Idempotent via guestData.metaPurchaseSentAt + stable event_id `purchase_<REF>`.
   */
  async sendMetaPurchaseIfConfirmed(orderId: string) {
    return dispatchConfirmedOrderMetaPurchase(this.prisma, orderId);
  }

  async trackGuestOrder(reference?: string, emailOrPhone?: string) {
    const cleanRef = String(reference || "")
      .trim()
      .toUpperCase();
    const cleanContact = String(emailOrPhone || "")
      .trim()
      .toLowerCase();
    if (!cleanRef || cleanContact.length < 4) {
      throw new BadRequestException(
        "Référence de commande et contact (e-mail ou téléphone d’au moins 4 caractères) requis.",
      );
    }

    const digits = cleanContact.replace(/\D+/g, "");
    const contactFilters: any[] = [
      { guestEmail: { equals: cleanContact, mode: "insensitive" } },
      { customer: { email: { equals: cleanContact, mode: "insensitive" } } },
    ];
    if (digits.length >= 6) {
      contactFilters.push(
        { guestPhone: { endsWith: digits.slice(-8) } },
        { customer: { phone: { endsWith: digits.slice(-8) } } },
      );
    }

    const order = await this.prisma.order.findFirst({
      where: {
        reference: cleanRef,
        isDeleted: false,
        OR: contactFilters,
      },
      include: {
        items: true,
        statusHistory: { orderBy: { createdAt: "desc" } },
        payments: {
          select: {
            id: true,
            amount: true,
            currency: true,
            method: true,
            status: true,
          },
        },
        deliveryCompany: { select: { id: true, name: true, code: true } },
        pickupShowroom: {
          select: { id: true, name: true, code: true, address: true },
        },
      },
    });

    if (!order) {
      throw new NotFoundException("Aucune commande correspondante trouvée.");
    }

    return {
      ...order,
      guestEmail: this.maskContactEmail(order.guestEmail),
      guestPhone: this.maskContactPhone(order.guestPhone),
      confirmationToken: generateOrderProofToken(order.id, order.reference),
    };
  }

  async reviewPendingEdit(id: string, decision: "APPROVE" | "REJECT", user: any) {
    if (!this.isHighRankedUser(user)) {
      throw new ForbiddenException("Seuls ROOT et SUPER_ADMIN peuvent valider ou rejeter une modification.");
    }
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) throw new NotFoundException("Commande introuvable.");
    const gd = ((order.guestData || {}) as Record<string, any>);
    const pendingEdit = gd.pendingEdit;
    if (!pendingEdit) {
      return { ok: true, order, message: "Aucune modification en attente." };
    }
    const cleanGd = { ...gd };
    delete cleanGd.pendingEdit;

    if (decision === "APPROVE" && pendingEdit.nextStatus) {
      await this.prisma.order.update({
        where: { id: order.id },
        data: { guestData: cleanGd as any },
      });
      const updated = await this.updateStatus(
        order.id,
        pendingEdit.nextStatus,
        user?.email || "root",
        `Modification validée (${pendingEdit.requestedBy})${pendingEdit.comment ? `: ${pendingEdit.comment}` : ""}`,
        user,
      );
      return { ok: true, decision: "APPROVE", order: updated };
    }

    const rejected = await this.prisma.order.update({
      where: { id: order.id },
      data: { guestData: cleanGd as any },
    });
    return { ok: true, decision: "REJECT", order: rejected };
  }

  async bulkAction(
    ids: string[],
    action: "STATUS" | "DELETE",
    status?: OrderStatus,
    changedBy = "admin",
    comment?: string,
    user?: any,
  ) {
    const uniqueIds = Array.from(new Set((ids || []).filter(Boolean)));
    if (uniqueIds.length === 0) {
      return { updated: 0, skipped: 0, errors: [] as string[] };
    }
    if (action === "DELETE") {
      if (user && !this.isHighRankedUser(user)) {
        await this.notifyHighRankedUsers(
          `Tentative de suppression de commande (${uniqueIds.length})`,
          `${changedBy} a tenté de supprimer ${uniqueIds.length} commande(s). Action bloquée.`,
          `/dashboard/orders`,
        );
        return {
          restricted: true,
          updated: 0,
          deleted: 0,
          skipped: uniqueIds.length,
          errors: [] as string[],
          message: "Action restreinte uniquement aux utilisateurs de haut rang (ROOT / Super Admin). Une notification a été envoyée aux responsables.",
        };
      }
      const res = await this.prisma.order.updateMany({
        where: { id: { in: uniqueIds } },
        data: { isDeleted: true },
      });
      for (const id of uniqueIds) {
        await syncOrderErpDocuments(this.prisma, id, {
          newStatus: OrderStatus.CANCELLED,
          operatorName: changedBy,
        }).catch(() => null);
      }
      return {
        updated: res.count,
        skipped: uniqueIds.length - res.count,
        errors: [] as string[],
      };
    }
    let updated = 0;
    let pendingApprovalCount = 0;
    let skipped = 0;
    const errors: string[] = [];
    if (status) {
      for (const id of uniqueIds) {
        try {
          const r: any = await this.updateStatus(id, status, changedBy, comment, user);
          if (r?.pendingApproval) pendingApprovalCount++;
          updated++;
        } catch (err: any) {
          skipped++;
          errors.push(err?.message || `Erreur sur ${id}`);
        }
      }
    }
    return {
      updated,
      pendingApproval: pendingApprovalCount > 0,
      skipped,
      errors,
    };
  }
}
