import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { InventoryService } from '../inventory/inventory.service';
import { CreatePointOfSaleDto } from './dto/create-pos.dto';
import { CreateCashRegisterDto } from './dto/create-register.dto';
import { OpenSessionDto, CloseSessionDto, CashMovementDto } from './dto/session-actions.dto';
import { PosCheckoutDto, PosPaymentMethod } from './dto/pos-checkout.dto';
import { CashMovementType, OrderChannel, OrderStatus, StockMovementType } from '@prisma/client';
import { Decimal } from 'decimal.js';
import { generateOrderProofToken } from '../../common/utils/security.util';
import { CouponsService } from '../coupons/coupons.service';
import { resolvePosUnitPrice } from './pos-pricing';
import { calculateTaxInclusiveTotals } from '../../common/utils/tax-inclusive';

@Injectable()
export class PosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventoryService: InventoryService,
    private readonly couponsService: CouponsService,
  ) {}

  // 1. Points of Sale (POS)
  async findAllPos() {
    return this.prisma.pointOfSale.findMany({
      orderBy: { name: 'asc' },
      include: {
        warehouse: { select: { id: true, name: true, code: true } },
        cashRegisters: {
          include: {
            sessions: {
              where: { closedAt: null },
              take: 1,
            },
          },
        },
      },
    });
  }

  async createPos(dto: CreatePointOfSaleDto) {
    const existing = await this.prisma.pointOfSale.findUnique({
      where: { code: dto.code },
    });
    if (existing) {
      throw new ConflictException(`Le code point de vente ${dto.code} existe déjà.`);
    }

    return this.prisma.pointOfSale.create({
      data: dto,
      include: { warehouse: true },
    });
  }

  // 2. Cash Registers
  async findAllRegisters(posId?: string) {
    const where: any = {};
    if (posId) where.posId = posId;

    const registers = await this.prisma.cashRegister.findMany({
      where,
      include: {
        pos: { select: { id: true, name: true, code: true, warehouseId: true } },
        sessions: {
          where: { closedAt: null },
          take: 1,
          orderBy: { openedAt: 'desc' },
        },
      },
    });

    return registers.map((reg) => {
      const activeSession = reg.sessions?.[0] || null;
      return {
        id: reg.id,
        name: reg.name,
        posId: reg.posId,
        posName: reg.pos.name,
        warehouseId: reg.pos.warehouseId,
        isActive: reg.isActive,
        hasActiveSession: !!activeSession,
        activeSession: activeSession
          ? {
              id: activeSession.id,
              cashierId: activeSession.cashierId,
              openingBalance: Number(activeSession.openingBalance),
              openedAt: activeSession.openedAt,
            }
          : null,
      };
    });
  }

  async createRegister(dto: CreateCashRegisterDto) {
    return this.prisma.cashRegister.create({
      data: dto,
      include: { pos: true },
    });
  }

  // 3. Cash Register Sessions
  private async readJsonSetting<T>(key: string, fallback: T): Promise<T> {
    const row = await this.prisma.settings.findUnique({ where: { key } });
    if (!row?.value) return fallback;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return fallback;
    }
  }

  private async writeJsonSetting(key: string, value: unknown, updatedBy = 'pos-system') {
    const serialized = JSON.stringify(value);
    await this.prisma.settings.upsert({
      where: { key },
      update: { value: serialized, updatedBy },
      create: { key, value: serialized, group: 'system', updatedBy },
    });
  }

  private async appendStockOutRecord(entry: {
    reference: string;
    warehouseId?: string;
    warehouseName: string;
    destinationType: 'CUSTOMER_DELIVERY' | 'INTER_WAREHOUSE_TRANSFER' | 'DAMAGED_SCRAP';
    destinationReference: string;
    destinationRecipient: string;
    operatorName: string;
    stockApplied: boolean;
    items: Array<{ variantId?: string; name: string; sku: string; locationCode: string; quantity: number }>;
  }) {
    const existingList = await this.readJsonSetting<any[]>('sys.stockOuts', []);
    const arr = Array.isArray(existingList) ? existingList : [];
    if (arr.some((s) => s?.destinationReference === entry.destinationReference)) {
      return;
    }
    const totalPieces = entry.items.reduce((s, it) => s + Number(it.quantity || 0), 0);
    const record = {
      id: `bs-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      reference: entry.reference,
      warehouseId: entry.warehouseId,
      warehouseName: entry.warehouseName,
      destinationType: entry.destinationType,
      destinationReference: entry.destinationReference,
      destinationRecipient: entry.destinationRecipient,
      status: entry.stockApplied ? 'DISPATCHED' : 'PICKING',
      operatorName: entry.operatorName,
      totalPieces,
      packageCount: 1,
      stockApplied: entry.stockApplied,
      createdAt: new Date().toISOString(),
      dispatchedAt: entry.stockApplied ? new Date().toISOString() : null,
      items: entry.items,
    };
    await this.writeJsonSetting('sys.stockOuts', [record, ...arr], entry.operatorName);
  }

  async pauseSession(sessionId: string, cashierId: string) {
    const session = await this.getCurrentSessionById(sessionId);
    if (!session) throw new NotFoundException('Session de caisse introuvable.');
    const pausedMap = await this.readJsonSetting<Record<string, any>>('sys.posPausedSessions', {});
    pausedMap[sessionId] = {
      pausedAt: new Date().toISOString(),
      pausedBy: cashierId,
      balanceAtPause: session.currentExpectedCash,
    };
    await this.writeJsonSetting('sys.posPausedSessions', pausedMap, cashierId);
    return { ...session, isPaused: true, pausedAt: pausedMap[sessionId].pausedAt };
  }

  async resumeSession(sessionId: string) {
    const pausedMap = await this.readJsonSetting<Record<string, any>>('sys.posPausedSessions', {});
    if (pausedMap[sessionId]) {
      delete pausedMap[sessionId];
      await this.writeJsonSetting('sys.posPausedSessions', pausedMap, 'pos-resume');
    }
    const session = await this.getCurrentSessionById(sessionId);
    if (!session) throw new NotFoundException('Session de caisse introuvable.');
    return { ...session, isPaused: false, pausedAt: null };
  }

  private async getCurrentSessionById(sessionId: string) {
    const session = await this.prisma.cashRegisterSession.findUnique({
      where: { id: sessionId },
    });
    if (!session || session.closedAt) return null;
    return this.getCurrentSession(session.registerId);
  }

  async findPosSales(limit = 50, registerId?: string) {
    const take = Math.min(200, Math.max(1, Number(limit || 50)));
    const orders = await this.prisma.order.findMany({
      where: {
        channel: OrderChannel.POS,
        isDeleted: false,
      },
      include: {
        items: true,
        payments: true,
        pickupShowroom: { select: { id: true, name: true, code: true, address: true, phone: true } },
      },
      orderBy: { createdAt: 'desc' },
      take,
    });

    const filtered = registerId
      ? orders.filter((o) => (o.guestData as any)?.registerId === registerId)
      : orders;

    return filtered.map((o) => ({
      ...o,
      totalAmount: Number(o.totalAmount || 0),
      subtotalAmount: Number(o.subtotalAmount || 0),
      discountAmount: Number(o.discountAmount || 0),
      taxAmount: Number(o.taxAmount || 0),
      ticketToken: generateOrderProofToken(o.id, o.reference),
    }));
  }

  async getCurrentSession(registerId: string) {
    const session = await this.prisma.cashRegisterSession.findFirst({
      where: { registerId, closedAt: null },
      orderBy: { openedAt: 'desc' },
      include: {
        register: { include: { pos: true } },
        movements: { orderBy: { createdAt: 'desc' } },
      },
    });

    if (!session) {
      return null;
    }

    // Calculate current running total in drawer
    let cashSalesTotal = new Decimal(0);
    let cashInTotal = new Decimal(session.openingBalance.toString());
    let cashOutTotal = new Decimal(0);

    for (const mov of session.movements) {
      const amt = new Decimal(mov.amount.toString());
      if (mov.type === CashMovementType.SALE) {
        cashSalesTotal = cashSalesTotal.plus(amt);
        cashInTotal = cashInTotal.plus(amt);
      } else if (mov.type === CashMovementType.DEPOSIT) {
        cashInTotal = cashInTotal.plus(amt);
      } else if (mov.type === CashMovementType.WITHDRAWAL || mov.type === CashMovementType.EXPENSE) {
        cashOutTotal = cashOutTotal.plus(amt);
      }
    }

    const expectedCurrentCash = cashInTotal.minus(cashOutTotal);
    const pausedMap = await this.readJsonSetting<Record<string, any>>('sys.posPausedSessions', {});
    const pauseInfo = pausedMap[session.id] || null;

    const shiftCandidates = await this.prisma.order.findMany({
      where: {
        channel: OrderChannel.POS,
        isDeleted: false,
        createdAt: { gte: session.openedAt },
      },
      include: { items: true, payments: true },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const shiftOrders = shiftCandidates
      .filter((o) => {
        const gd = (o.guestData || {}) as Record<string, any>;
        return !gd.registerId || gd.registerId === session.registerId;
      })
      .map((o) => ({
        id: o.id,
        reference: o.reference,
        status: o.status,
        guestName: o.guestName,
        guestPhone: o.guestPhone,
        guestData: o.guestData,
        totalAmount: Number(o.totalAmount || 0),
        discountAmount: Number(o.discountAmount || 0),
        taxAmount: Number(o.taxAmount || 0),
        createdAt: o.createdAt,
        items: o.items,
        payments: o.payments,
        ticketToken: generateOrderProofToken(o.id, o.reference),
      }));

    return {
      id: session.id,
      registerId: session.registerId,
      registerName: session.register.name,
      posName: session.register.pos.name,
      warehouseId: session.register.pos.warehouseId,
      cashierId: session.cashierId,
      openedAt: session.openedAt,
      openingBalance: Number(session.openingBalance),
      currentExpectedCash: expectedCurrentCash.toNumber(),
      isPaused: Boolean(pauseInfo),
      pausedAt: pauseInfo?.pausedAt || null,
      shiftOrders,
      movementsCount: session.movements.length,
      movements: session.movements.map((m) => ({
        id: m.id,
        type: m.type,
        amount: Number(m.amount),
        description: m.description,
        createdAt: m.createdAt,
      })),
    };
  }

  async openSession(registerId: string, dto: OpenSessionDto, cashierId: string) {
    const existingActive = await this.prisma.cashRegisterSession.findFirst({
      where: { registerId, closedAt: null },
    });

    if (existingActive) {
      throw new ConflictException('Une session de caisse est déjà active et ouverte sur ce poste.');
    }

    return this.prisma.$transaction(async (tx) => {
      const session = await tx.cashRegisterSession.create({
        data: {
          registerId,
          cashierId,
          openingBalance: new Decimal(dto.openingBalance),
          notes: dto.notes,
        },
      });

      // Log opening float movement
      await tx.cashMovement.create({
        data: {
          sessionId: session.id,
          type: CashMovementType.OPENING,
          amount: new Decimal(dto.openingBalance),
          description: 'Fond de caisse initial',
        },
      });

      return session;
    });
  }

  async closeSession(sessionId: string, dto: CloseSessionDto, cashierId: string) {
    const session = await this.prisma.cashRegisterSession.findUnique({
      where: { id: sessionId },
      include: { movements: true },
    });

    if (!session) {
      throw new NotFoundException('Session de caisse introuvable.');
    }

    if (session.closedAt) {
      throw new BadRequestException('Cette session de caisse est déjà clôturée.');
    }

    // Calculate theoretical cash expected
    let expected = new Decimal(session.openingBalance.toString());
    for (const mov of session.movements) {
      const amt = new Decimal(mov.amount.toString());
      if (mov.type === CashMovementType.SALE || mov.type === CashMovementType.DEPOSIT) {
        expected = expected.plus(amt);
      } else if (mov.type === CashMovementType.WITHDRAWAL || mov.type === CashMovementType.EXPENSE) {
        expected = expected.minus(amt);
      }
    }

    const actual = new Decimal(dto.closingBalance);
    const discrepancy = actual.minus(expected);

    const closed = await this.prisma.cashRegisterSession.update({
      where: { id: sessionId },
      data: {
        closedAt: new Date(),
        closingBalance: actual,
        expectedBalance: expected,
        discrepancy,
        notes: dto.notes,
      },
      include: {
        register: { include: { pos: true } },
      },
    });

    const pausedMap = await this.readJsonSetting<Record<string, any>>('sys.posPausedSessions', {});
    if (pausedMap[sessionId]) {
      delete pausedMap[sessionId];
      await this.writeJsonSetting('sys.posPausedSessions', pausedMap, cashierId);
    }

    if (Array.isArray(dto.stockConfirmations) && dto.stockConfirmations.length > 0) {
      const genSettings = await this.readJsonSetting<Record<string, any>>('sys.generalSettings', {});
      const isManualStock = genSettings?.stockDeductionMode === 'MANUAL';
      const byWarehouse = new Map<string, typeof dto.stockConfirmations>();

      for (const sc of dto.stockConfirmations) {
        const whId = sc.warehouseId || closed.register?.pos?.warehouseId || '';
        if (!byWarehouse.has(whId)) byWarehouse.set(whId, []);
        byWarehouse.get(whId)!.push(sc);

        if (isManualStock && sc.variantId) {
          const stock = await this.prisma.stock.findUnique({
            where: { variantId_warehouseId: { variantId: sc.variantId, warehouseId: whId } },
          });
          if (stock && stock.physicalQty >= sc.quantity) {
            const before = stock.physicalQty;
            const after = before - sc.quantity;
            await this.prisma.stockMovement.create({
              data: {
                stockId: stock.id,
                type: StockMovementType.SALE_OUT,
                quantityDelta: -sc.quantity,
                quantityBefore: before,
                quantityAfter: after,
                referenceType: 'POS_SHIFT_CLOSE',
                referenceId: sessionId,
                reason: `Clôture caisse ${closed.register?.name || 'POS'} (${closed.register?.pos?.name || ''})`,
                performedBy: cashierId,
              },
            });
            await this.prisma.stock.update({
              where: { id: stock.id },
              data: { physicalQty: after },
            });
          }
        }
      }

      for (const [whId, whItems] of byWarehouse.entries()) {
        const wh = whId ? await this.prisma.warehouse.findUnique({ where: { id: whId } }) : null;
        await this.appendStockOutRecord({
          reference: `BS-POS-${sessionId.slice(-6).toUpperCase()}`,
          warehouseId: whId || undefined,
          warehouseName: wh?.name || closed.register?.pos?.name || 'Dépôt Showroom',
          destinationType: 'CUSTOMER_DELIVERY',
          destinationReference: `SHIFT-${sessionId.slice(-6).toUpperCase()}`,
          destinationRecipient: `Ventes Showroom (${closed.register?.pos?.name || 'POS'})`,
          operatorName: cashierId,
          stockApplied: true,
          items: whItems.map((it) => ({
            variantId: it.variantId,
            name: it.productName,
            sku: it.sku || 'POS',
            locationCode: wh?.code || 'SHOWROOM',
            quantity: it.quantity,
          })),
        });
      }
    }

    return closed;
  }

  async addMovement(sessionId: string, dto: CashMovementDto) {
    const session = await this.prisma.cashRegisterSession.findUnique({
      where: { id: sessionId },
    });

    if (!session || session.closedAt) {
      throw new BadRequestException('La session de caisse n’existe pas ou est déjà fermée.');
    }

    return this.prisma.cashMovement.create({
      data: {
        sessionId,
        type: dto.type,
        amount: new Decimal(dto.amount),
        description: dto.description,
      },
    });
  }

  // 4. POS Checkout & Sales Execution
  async checkout(dto: PosCheckoutDto, cashierId: string) {
    // 1. Resolve cash register / active session & cashier identity
    const register = await this.prisma.cashRegister.findUnique({
      where: { id: dto.registerId },
      include: { pos: true },
    });
    if (!register) {
      throw new NotFoundException('Caisse enregistreuse introuvable.');
    }

    const activeSession = await this.prisma.cashRegisterSession.findFirst({
      where: { registerId: dto.registerId, closedAt: null },
    });

    const cashierUser = await this.prisma.user.findUnique({
      where: { id: cashierId },
      select: { id: true, firstName: true, lastName: true, email: true },
    });
    const cashierLabel = cashierUser
      ? `${cashierUser.firstName} ${cashierUser.lastName}`.trim() || cashierUser.email
      : cashierId;

    const pos = register.pos;
    const warehouseId = pos.warehouseId;

    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('Le panier de vente est vide.');
    }

    // 2. Calculate amounts and totals
    let totalGross = new Decimal(0);
    let totalDiscount = new Decimal(0);
    const itemsDetails: any[] = [];

    for (const item of dto.items) {
      const variant = await this.prisma.productVariant.findUnique({
        where: { id: item.variantId },
        include: {
          product: {
            include: {
              images: { where: { isPrimary: true }, take: 1, select: { url: true } },
            },
          },
        },
      });

      if (!variant) {
        throw new NotFoundException(`Variante de produit introuvable : ${item.variantId}`);
      }

      const unitPrice = resolvePosUnitPrice(variant);
      const lineTotal = unitPrice.times(item.quantity);
      totalGross = totalGross.plus(unitPrice.times(item.quantity));

      itemsDetails.push({
        productId: variant.productId,
        variantId: item.variantId,
        sku: variant.sku,
        productName: variant.product.name,
        variantName: variant.name,
        imageUrl: variant.product.images?.[0]?.url || null,
        name: `${variant.product.name} — ${variant.name}`,
        quantity: item.quantity,
        unitPrice: unitPrice.toNumber(),
        discount: 0,
        taxRate: Number(variant.product.taxRate ?? 0.19),
        lineTotal: lineTotal.toNumber(),
      });
    }

    let appliedCoupon: {
      id: string;
      code: string;
      type: string;
      usageLimit?: number | null;
      perUserLimit?: number | null;
      minOrderAmount?: Decimal | null;
      startsAt?: Date | null;
      expiresAt?: Date | null;
    } | null = null;
    if (dto.couponCode?.trim()) {
      const couponResult = await this.couponsService.validate({
        code: dto.couponCode,
        orderAmount: totalGross.toNumber(),
        customerId: dto.customerId,
        customerEmail: dto.customerEmail?.trim().toLowerCase(),
        items: itemsDetails.map((item) => ({
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        })),
      });
      appliedCoupon = couponResult.coupon;
      totalDiscount = new Decimal(couponResult.discountAmount);
    }

    const netPayable = totalGross.minus(totalDiscount);
    const taxTotals = calculateTaxInclusiveTotals(
      itemsDetails.map((item) => ({
        amountTtc: item.lineTotal,
        taxRate: item.taxRate,
      })),
      totalDiscount,
    );

    // 3. Verify payment amounts
    let totalPaid = new Decimal(0);
    let cashPaid = new Decimal(0);

    for (const pay of dto.payments) {
      const pAmt = new Decimal(pay.amount);
      totalPaid = totalPaid.plus(pAmt);
      if (pay.method === PosPaymentMethod.CASH) {
        cashPaid = cashPaid.plus(pAmt);
      }
    }

    if (totalPaid.lessThan(netPayable)) {
      throw new BadRequestException(
        `Montant réglé insuffisant. Total à payer : ${netPayable.toNumber()} TND, Payé : ${totalPaid.toNumber()} TND`,
      );
    }

    const changeGiven =
      dto.amountTendered && dto.amountTendered > netPayable.toNumber()
        ? new Decimal(dto.amountTendered).minus(netPayable).toNumber()
        : 0;

    const receiptNumber = `POS-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(
      1000 + Math.random() * 9000,
    )}`;

    const mappedStatus: OrderStatus =
      dto.fulfillmentMode === 'PENDING_PICKUP'
        ? OrderStatus.READY_FOR_SHIPMENT
        : dto.fulfillmentMode === 'DELIVERY'
          ? OrderStatus.CONFIRMED
          : OrderStatus.DELIVERED;

    const genSettings = await this.readJsonSetting<Record<string, any>>('sys.generalSettings', {});
    const isAutoStock = genSettings?.stockDeductionMode !== 'MANUAL';

    // 4. Atomic stock decrement (if automatic mode), cash ledger & persistent Order record
    const createdOrder = await this.prisma.$transaction(async (tx) => {
      if (isAutoStock) {
        for (const item of dto.items) {
          let stock = await tx.stock.findUnique({
            where: {
              variantId_warehouseId: {
                variantId: item.variantId,
                warehouseId,
              },
            },
          });

          if (!stock || stock.physicalQty - stock.reservedQty < item.quantity) {
            const alternateStocks = await tx.stock.findMany({
              where: {
                variantId: item.variantId,
                physicalQty: { gte: item.quantity },
                ...(stock ? { id: { not: stock.id } } : {}),
              },
              orderBy: { physicalQty: 'desc' },
            });
            stock = alternateStocks.find(
              (candidate) =>
                candidate.physicalQty - candidate.reservedQty >= item.quantity,
            ) || null;
          }

          if (!stock || stock.physicalQty - stock.reservedQty < item.quantity) {
            throw new BadRequestException(
              `Stock insuffisant pour l’article ${item.variantId}. La vente n’a pas été enregistrée.`,
            );
          }

          const before = stock.physicalQty;
          const after = before - item.quantity;
          const stockUpdate = await tx.stock.updateMany({
            where: {
              id: stock.id,
              physicalQty: before,
              reservedQty: stock.reservedQty,
            },
            data: { physicalQty: after },
          });
          if (stockUpdate.count !== 1) {
            throw new ConflictException(
              `Le stock de l’article ${item.variantId} a changé. Veuillez réessayer la vente.`,
            );
          }
          await tx.stockMovement.create({
            data: {
              stockId: stock.id,
              type: StockMovementType.SALE_OUT,
              quantityDelta: -item.quantity,
              quantityBefore: before,
              quantityAfter: after,
              referenceType: 'POS_SALE',
              referenceId: receiptNumber,
              reason: `Vente POS ${pos.name} (${receiptNumber})`,
              performedBy: cashierLabel,
            },
          });
        }
      }

      if (appliedCoupon) {
        const coupon = await tx.coupon.findUnique({
          where: { id: appliedCoupon.id },
        });
        const now = new Date();
        if (
          !coupon ||
          !coupon.isActive ||
          (coupon.startsAt && coupon.startsAt > now) ||
          (coupon.expiresAt && coupon.expiresAt < now) ||
          (coupon.usageLimit !== null && coupon.usageCount >= coupon.usageLimit)
        ) {
          throw new ConflictException(
            'Ce code promo vient d’expirer ou d’atteindre sa limite d’utilisation. Veuillez réessayer.',
          );
        }
        if (dto.customerId && coupon.perUserLimit) {
          const usageCount = await tx.couponUsage.count({
            where: { couponId: coupon.id, customerId: dto.customerId },
          });
          if (usageCount >= coupon.perUserLimit) {
            throw new BadRequestException(
              'Ce client a déjà utilisé ce code promo le nombre maximum de fois autorisé.',
            );
          }
        }
        const couponUpdate = await tx.coupon.updateMany({
          where: { id: coupon.id, usageCount: coupon.usageCount, isActive: true },
          data: { usageCount: { increment: 1 } },
        });
        if (couponUpdate.count !== 1) {
          throw new ConflictException(
            'Ce code promo vient d’être utilisé. Veuillez réessayer.',
          );
        }
      }

      if (activeSession && cashPaid.greaterThan(0)) {
        await tx.cashMovement.create({
          data: {
            sessionId: activeSession.id,
            type: CashMovementType.SALE,
            amount: cashPaid,
            referenceId: receiptNumber,
            description: `Vente comptoir ticket ${receiptNumber} (${cashierLabel})`,
          },
        });
      }

      const taxAmount = taxTotals.taxAmount;
      const subtotalHT = taxTotals.subtotalHT;

      const order = await tx.order.create({
        data: {
          reference: receiptNumber,
          customerId: dto.customerId || null,
          guestName: dto.customerName || 'Client Showroom',
          guestPhone: dto.customerPhone || null,
          guestEmail: dto.customerEmail || null,
          guestData: {
            showroomId: pos.id,
            showroomName: pos.name,
            showroomCode: pos.code,
            registerId: register.id,
            registerName: register.name,
            cashierId,
            cashierName: cashierLabel,
            fulfillmentMode: dto.fulfillmentMode || 'IN_STORE_PICKUP',
            payments: dto.payments,
            amountTendered: dto.amountTendered || netPayable.toNumber(),
            changeGiven,
          } as any,
          status: mappedStatus,
          channel: OrderChannel.POS,
          subtotalAmount: subtotalHT,
          discountAmount: totalDiscount,
          taxAmount,
          shippingAmount: new Decimal(0),
          totalAmount: netPayable,
          couponId: appliedCoupon?.id || null,
          couponCode: appliedCoupon?.code || null,
          couponDiscount: appliedCoupon ? totalDiscount : null,
          shippingAddressJson: dto.deliveryAddress
            ? ({ address: dto.deliveryAddress, source: 'POS_DELIVERY' } as any)
            : ({ showroom: pos.name, city: pos.address || 'Mahdia' } as any),
          notes: dto.notes || `Vente POS ${pos.name} • Caisse ${register.name}`,
          confirmedAt: new Date(),
          deliveredAt: mappedStatus === OrderStatus.DELIVERED ? new Date() : null,
          createdBy: cashierLabel,
          items: {
            create: itemsDetails.map((d) => ({
              productId: d.productId,
              variantId: d.variantId,
              productName: d.productName,
              variantName: d.variantName,
              sku: d.sku,
              imageUrl: d.imageUrl,
              unitPrice: new Decimal(d.unitPrice),
              taxRate: new Decimal(d.taxRate),
              quantity: d.quantity,
              totalPrice: new Decimal(d.lineTotal),
            })),
          },
          statusHistory: {
            create: {
              fromStatus: null,
              toStatus: mappedStatus,
              changedBy: cashierLabel,
              comment: `Commande enregistrée depuis POS ${pos.name} (${register.name})`,
            },
          },
        },
      });

      if (appliedCoupon) {
        await tx.couponUsage.create({
          data: {
            couponId: appliedCoupon.id,
            orderId: order.id,
            customerId: dto.customerId || null,
          },
        });
      }

      return order;
    });

    if (isAutoStock) {
      const wh = warehouseId
        ? await this.prisma.warehouse.findUnique({ where: { id: warehouseId } })
        : null;
      await this.appendStockOutRecord({
        reference: `BS-${receiptNumber}`,
        warehouseId: warehouseId || undefined,
        warehouseName: wh?.name || pos.name,
        destinationType: 'CUSTOMER_DELIVERY',
        destinationReference: receiptNumber,
        destinationRecipient: dto.customerName || 'Client Showroom',
        operatorName: cashierLabel,
        stockApplied: true,
        items: itemsDetails.map((d) => ({
          variantId: d.variantId,
          name: d.productName,
          sku: d.sku,
          locationCode: wh?.code || pos.code || 'SHOWROOM',
          quantity: d.quantity,
        })),
      }).catch(() => null);
    }

    // 5. Structure thermal receipt payload
    const ticketToken = generateOrderProofToken(createdOrder.id, createdOrder.reference);
    return {
      orderId: createdOrder.id,
      receiptNumber,
      ticketToken,
      status: mappedStatus,
      dateTime: new Date().toISOString(),
      pos: {
        name: pos.name,
        code: pos.code,
        address: pos.address || 'Mahdia 5100, Tunisie',
        phone: pos.phone || '48 091 914',
      },
      register: {
        id: register.id,
        name: register.name,
        sessionActive: !!activeSession,
      },
      cashier: {
        id: cashierId,
        name: cashierLabel,
      },
      customer: {
        name: dto.customerName || 'Client Showroom',
        phone: dto.customerPhone || null,
        email: dto.customerEmail || null,
      },
      fulfillmentMode: dto.fulfillmentMode || 'IN_STORE_PICKUP',
      items: itemsDetails,
      totals: {
        gross: totalGross.toNumber(),
        discount: totalDiscount.toNumber(),
        vatAmount: taxTotals.taxAmount.toNumber(),
        netPayable: netPayable.toNumber(),
      },
      payments: dto.payments.map((p) => ({
        method: p.method,
        amount: Number(p.amount),
        reference: p.reference,
      })),
      amountTendered: dto.amountTendered || netPayable.toNumber(),
      changeGiven,
      footer: 'Merci pour votre confiance. Royal — Électro de Maison.',
    };
  }
}
