import {
  DeliveryStatus,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  StockMovementType,
} from "@prisma/client";
import { allocateSystemDocumentReference } from "../deliveries/delivery-pricing.helper";

export interface ErpCascadeInventoryAdapter {
  deductStock?: (
    variantId: string,
    warehouseId: string,
    quantity: number,
    referenceType: string,
    referenceId: string,
    userId: string,
    fromReserved?: boolean,
    txClient?: Prisma.TransactionClient,
  ) => Promise<any>;
}

export interface SyncOrderErpOptions {
  oldStatus?: OrderStatus | string;
  newStatus?: OrderStatus | string;
  operatorName?: string;
  inventoryService?: ErpCascadeInventoryAdapter;
}

const CONFIRMED_OR_BEYOND_STATUSES = new Set<string>([
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.PREPARING,
  OrderStatus.READY_FOR_SHIPMENT,
  OrderStatus.SHIPPED,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
]);

export function normalizeOrderRef(ref?: string | null): string {
  return String(ref || "")
    .trim()
    .replace(/^#+/, "")
    .toUpperCase();
}

function asObj(val: unknown): Record<string, any> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, any>)
    : {};
}

function roundTnd(value: number): number {
  return Math.round((Number(value || 0) + Number.EPSILON) * 1000) / 1000;
}

async function readJsonSetting<T>(
  tx: any,
  key: string,
  fallback: T,
): Promise<T> {
  const row = await tx.settings.findUnique({ where: { key } });
  if (!row?.value) return fallback;
  try {
    return typeof row.value === "string"
      ? (JSON.parse(row.value) as T)
      : (row.value as T);
  } catch {
    return fallback;
  }
}

async function writeJsonSetting(
  tx: any,
  key: string,
  value: unknown,
  updatedBy: string,
) {
  const serialized = JSON.stringify(value);
  await tx.settings.upsert({
    where: { key },
    update: { value: serialized, group: "system", updatedBy },
    create: { key, value: serialized, group: "system", updatedBy },
  });
}

function mapPaymentMethodToTreasury(
  method?: string | null,
): "CASH" | "CARD" | "TRANSFER" | "CHECK" {
  const m = String(method || "").toUpperCase();
  if (m === "CARD" || m === "CARD_ONLINE") return "CARD";
  if (m === "BANK_TRANSFER" || m === "TRANSFER") return "TRANSFER";
  if (m === "CHECK") return "CHECK";
  return "CASH";
}

function isOnlineOrPosImmediatePaid(order: any, orderPayments: any[]): boolean {
  if (String(order?.channel || "").toUpperCase() === "POS") {
    return true;
  }
  if (
    Array.isArray(orderPayments) &&
    orderPayments.some((p) => String(p?.status || "").toUpperCase() === "COMPLETED")
  ) {
    return true;
  }
  const method = String(orderPayments?.[0]?.method || "").toUpperCase();
  return ["CARD", "CARD_ONLINE", "FLOUCI", "KONNECT"].includes(method);
}

async function allocateUniqueInvoiceNumber(
  tx: any,
  existingSysInvoices: any[],
): Promise<string> {
  const existingNumbers = new Set<string>();
  for (const inv of existingSysInvoices) {
    if (inv?.invoiceNumber) {
      existingNumbers.add(String(inv.invoiceNumber).trim().toUpperCase());
    }
  }
  const dbInvoices = await tx.invoice
    .findMany({ select: { number: true } })
    .catch(() => []);
  for (const inv of dbInvoices || []) {
    if (inv?.number) {
      existingNumbers.add(String(inv.number).trim().toUpperCase());
    }
  }

  let candidate = await allocateSystemDocumentReference(
    tx,
    "FAC",
    "{PREFIX}-{YYYY}-{SEQ5}",
  );
  if (!existingNumbers.has(candidate.toUpperCase())) {
    return candidate;
  }

  const year = new Date().getFullYear();
  let maxSeq = 0;
  for (const num of existingNumbers) {
    const match = num.match(/FAC-\d{4}-(\d+)/i);
    if (match) {
      maxSeq = Math.max(maxSeq, Number(match[1] || 0));
    }
  }
  let nextSeq = maxSeq + 1;
  do {
    candidate = `FAC-${year}-${String(nextSeq).padStart(5, "0")}`;
    nextSeq += 1;
  } while (existingNumbers.has(candidate.toUpperCase()));

  try {
    const prefRow = await tx.settings.findUnique({
      where: { key: "sys.prefixes" },
    });
    if (prefRow?.value) {
      const list = JSON.parse(prefRow.value);
      if (Array.isArray(list)) {
        const nextList = list.map((p: any) =>
          String(p?.code || "").toUpperCase() === "FAC"
            ? { ...p, nextSeq, preview: candidate }
            : p,
        );
        await writeJsonSetting(tx, "sys.prefixes", nextList, "SYSTEM_CASCADE");
      }
    }
  } catch {
    // Prefix rule update is best-effort only
  }

  return candidate;
}

async function allocateUniqueDeliveryTracking(
  tx: any,
  existingSlips: any[],
): Promise<string> {
  const existingTracks = new Set<string>();
  for (const slip of existingSlips) {
    if (slip?.trackingNumber) {
      existingTracks.add(String(slip.trackingNumber).trim().toUpperCase());
    }
  }
  let candidate = await allocateSystemDocumentReference(
    tx,
    "BL",
    "{PREFIX}-{YY}{MM}-{SEQ4}",
  );
  if (!existingTracks.has(candidate.toUpperCase())) {
    return candidate;
  }
  const now = new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  let seq = existingTracks.size + 100;
  do {
    candidate = `BL-${yy}${mm}-${String(seq).padStart(4, "0")}`;
    seq += 1;
  } while (existingTracks.has(candidate.toUpperCase()));
  return candidate;
}

function buildOrderClientCoords(order: any) {
  const cleanOrderRef = normalizeOrderRef(order.reference);
  const shippingAddr = asObj(order.shippingAddressJson);
  const billingAddr = asObj(order.billingAddressJson);
  const guestData = asObj(order.guestData);

  const customerName = order.customer
    ? `${order.customer.firstName || ""} ${order.customer.lastName || ""}`.trim() ||
      "Client Royal"
    : String(
        order.guestName ||
          `${shippingAddr.firstName || ""} ${shippingAddr.lastName || ""}`.trim() ||
          "Client Royal",
      );

  const customerPhone = String(
    order.guestPhone ||
      order.customer?.phone ||
      shippingAddr.phone ||
      billingAddr.phone ||
      "",
  ).trim();

  const customerEmail = String(
    order.guestEmail ||
      order.customer?.email ||
      shippingAddr.email ||
      billingAddr.email ||
      "",
  ).trim();

  const customerAddress =
    [shippingAddr.street, shippingAddr.street2, shippingAddr.postalCode]
      .filter(Boolean)
      .join(", ") ||
    String(shippingAddr.address || "").trim() ||
    [shippingAddr.city, shippingAddr.state].filter(Boolean).join(", ") ||
    "Tunisie";

  const customerCity =
    [shippingAddr.city, shippingAddr.state].filter(Boolean).join(" — ") ||
    String(shippingAddr.city || shippingAddr.state || "Tunis").trim();

  const customerState = String(
    shippingAddr.state || shippingAddr.city || "Tunis",
  ).trim();

  const customerCin = String(guestData.cin || billingAddr.cin || "").trim();
  const customerTaxId = String(
    guestData.taxId || billingAddr.taxId || "",
  ).trim();
  const customerType: "COMPANY" | "INDIVIDUAL" =
    customerTaxId || guestData.companyName ? "COMPANY" : "INDIVIDUAL";

  return {
    cleanOrderRef,
    customerName,
    customerPhone,
    customerEmail,
    customerAddress,
    customerCity,
    customerState,
    customerCin,
    customerTaxId,
    customerType,
  };
}

function buildInvoiceFinancials(
  order: any,
  defaultVatRate: number,
): {
  lines: any[];
  totalHt: number;
  totalTva: number;
  fiscalStampTnd: number;
  totalTtc: number;
} {
  const orderItems: any[] = Array.isArray(order.items) ? order.items : [];
  const rawSubtotal = Number(order.subtotalAmount || 0);
  const discountAmount = Math.max(0, Number(order.discountAmount || 0));
  const shippingAmount = Math.max(0, Number(order.shippingAmount || 0));
  const targetTotalTtc = roundTnd(Number(order.totalAmount || 0));

  const factor =
    rawSubtotal > 0 && discountAmount > 0
      ? Math.max(0, (rawSubtotal - discountAmount) / rawSubtotal)
      : 1;

  const lines: any[] = orderItems.map((it: any, idx: number) => {
    const qty = Math.max(1, Number(it.quantity || 1));
    const rawRate = Number(it.taxRate ?? defaultVatRate);
    const tvaRate =
      rawRate > 0 && rawRate <= 1
        ? roundTnd(rawRate * 100)
        : rawRate || defaultVatRate;
    const rawLineTtc = Number(
      it.totalPrice ?? Number(it.unitPrice || 0) * qty,
    );
    const lineTtc = roundTnd(rawLineTtc * factor);
    const lineHt = roundTnd(lineTtc / (1 + tvaRate / 100));
    const unitPriceHt = roundTnd(lineHt / qty);

    return {
      id: `il-${order.id}-${idx}`,
      variantId: it.variantId || undefined,
      name: it.productName || it.name || "Article Royal",
      sku: it.sku || "SKU",
      quantity: qty,
      unitPriceHt,
      tvaRate,
      totalHt: lineHt,
      totalTtc: lineTtc,
    };
  });

  if (shippingAmount > 0) {
    const shipTvaRate = defaultVatRate || 19;
    const shipTtc = roundTnd(shippingAmount);
    const shipHt = roundTnd(shipTtc / (1 + shipTvaRate / 100));
    lines.push({
      id: `il-${order.id}-shipping`,
      name: "Frais de livraison",
      sku: "LIVRAISON",
      quantity: 1,
      unitPriceHt: shipHt,
      tvaRate: shipTvaRate,
      totalHt: shipHt,
      totalTtc: shipTtc,
    });
  }

  const linesSumTtc = roundTnd(
    lines.reduce((acc, l) => acc + Number(l.totalTtc || 0), 0),
  );
  const diff = roundTnd(targetTotalTtc - linesSumTtc);
  if (Math.abs(diff) > 0 && Math.abs(diff) <= 1 && lines.length > 0) {
    const last = lines[lines.length - 1];
    const adjustedTtc = roundTnd(Math.max(0, last.totalTtc + diff));
    last.totalTtc = adjustedTtc;
    last.totalHt = roundTnd(adjustedTtc / (1 + Number(last.tvaRate || 19) / 100));
    last.unitPriceHt = roundTnd(last.totalHt / Math.max(1, last.quantity));
  }

  const totalHt = roundTnd(
    lines.reduce((acc, l) => acc + Number(l.totalHt || 0), 0),
  );
  const finalTtc =
    targetTotalTtc > 0
      ? targetTotalTtc
      : roundTnd(lines.reduce((acc, l) => acc + Number(l.totalTtc || 0), 0));
  const totalTva = roundTnd(Math.max(0, finalTtc - totalHt));

  return {
    lines,
    totalHt,
    totalTva,
    fiscalStampTnd: 0,
    totalTtc: finalTtc,
  };
}

async function resolveTargetCashAccount(
  tx: any,
  treasuryAccounts: any[],
  nowIso: string,
  defaultInstitution: string,
): Promise<{ accounts: any[]; targetIndex: number }> {
  const accounts = Array.isArray(treasuryAccounts) ? [...treasuryAccounts] : [];
  let idx = accounts.findIndex(
    (a) =>
      a?.accountType === "CASH_REGISTER" &&
      a?.isActive !== false &&
      a?.status === "OPEN",
  );
  if (idx === -1) {
    idx = accounts.findIndex(
      (a) => a?.accountType === "CASH_REGISTER" && a?.isActive !== false,
    );
  }
  if (idx === -1) {
    idx = accounts.findIndex((a) => a?.isActive !== false);
  }
  if (idx === -1) {
    const dbReg = await tx.cashRegister
      .findFirst({
        where: { isActive: true },
        include: { pos: true },
      })
      .catch(() => null);
    const createdAcc = {
      id: "tr-caisse-principale",
      name: dbReg?.name || "Caisse Principale Royal",
      code: "CSH-MAIN",
      accountType: "CASH_REGISTER",
      institution: dbReg?.pos?.name || defaultInstitution || "Showroom Royal",
      showroomOrDepot: dbReg?.pos?.name || "Dépôt & Showroom Principal",
      currentBalanceTnd: 0,
      initialBalanceTnd: 0,
      managerName: "Direction Financière",
      status: "OPEN",
      isActive: true,
      lastMovementAmountTnd: 0,
      lastMovementDate: nowIso,
      createdAt: nowIso,
    };
    accounts.unshift(createdAcc);
    idx = 0;
  }
  return { accounts, targetIndex: idx };
}

async function runInTransaction<T>(
  prismaOrTx: any,
  fn: (tx: any) => Promise<T>,
): Promise<T> {
  if (typeof prismaOrTx?.$transaction === "function") {
    return prismaOrTx.$transaction(fn);
  }
  return fn(prismaOrTx);
}

/**
 * Synchronizes all ERP documents, stock state, and treasury cash register
 * movements for a customer order transition atomically and idempotently.
 */
export async function syncOrderErpDocuments(
  prismaOrTx: any,
  orderId: string,
  opts: SyncOrderErpOptions = {},
): Promise<{
  orderReference: string;
  invoiceNumber?: string;
  stockOutReference?: string;
  deliveryTrackingNumber?: string;
  caisseCredited?: boolean;
  caisseReversed?: boolean;
} | null> {
  return runInTransaction(prismaOrTx, async (tx) => {
    try {
      if (typeof tx.$executeRaw === "function") {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(918273645)`;
      }
    } catch {
      // Non-PostgreSQL or unit test mock client
    }

    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        customer: true,
        payments: { orderBy: { createdAt: "desc" } },
        delivery: { include: { company: true } },
        deliveryCompany: true,
        pickupShowroom: { include: { warehouse: true } },
        invoices: true,
      },
    });

    if (!order) return null;

    const targetStatus = String(opts.newStatus || order.status).toUpperCase();
    const operatorName = opts.operatorName || "Système Royal ERP";
    const now = new Date();
    const nowIso = now.toISOString();
    const coords = buildOrderClientCoords(order);
    const { cleanOrderRef } = coords;

    const genCfg = await readJsonSetting<Record<string, any>>(
      tx,
      "sys.generalSettings",
      {},
    );
    const defaultVatRate = Number(genCfg?.vatStandard ?? 19);

    let stockOuts = await readJsonSetting<any[]>(tx, "sys.stockOuts", []);
    if (!Array.isArray(stockOuts)) stockOuts = [];

    let invoicesList = await readJsonSetting<any[]>(tx, "sys.invoicesList", []);
    if (!Array.isArray(invoicesList)) invoicesList = [];

    let deliverySlips = await readJsonSetting<any[]>(
      tx,
      "sys.deliverySlips",
      [],
    );
    if (!Array.isArray(deliverySlips)) deliverySlips = [];

    let treasuryTransactions = await readJsonSetting<any[]>(
      tx,
      "sys.treasuryTransactions",
      [],
    );
    if (!Array.isArray(treasuryTransactions)) treasuryTransactions = [];

    let treasuryAccounts = await readJsonSetting<any[]>(
      tx,
      "sys.treasuryAccounts",
      [],
    );
    if (!Array.isArray(treasuryAccounts)) treasuryAccounts = [];

    const resultSummary: {
      orderReference: string;
      invoiceNumber?: string;
      stockOutReference?: string;
      deliveryTrackingNumber?: string;
      caisseCredited?: boolean;
      caisseReversed?: boolean;
    } = { orderReference: cleanOrderRef };

    if (CONFIRMED_OR_BEYOND_STATUSES.has(targetStatus)) {
      // 1. Resolve Warehouse & guarantee real Stock deduction once (no double deduction)
      let warehouse = order.pickupShowroom?.warehouse || null;
      if (!warehouse) {
        warehouse = await tx.warehouse.findFirst({
          where: { isDefault: true, isActive: true },
        });
      }
      if (!warehouse) {
        warehouse = await tx.warehouse.findFirst({ where: { isActive: true } });
      }
      if (!warehouse) {
        warehouse = await tx.warehouse.findFirst();
      }

      const existingStockOutIdx = stockOuts.findIndex(
        (s) =>
          normalizeOrderRef(s?.destinationReference) === cleanOrderRef ||
          String(s?.reference || "").toUpperCase() === `BS-${cleanOrderRef}`,
      );
      const existingStockOut =
        existingStockOutIdx >= 0 ? stockOuts[existingStockOutIdx] : null;

      const existingSaleMovement = await tx.stockMovement
        .findFirst({
          where: {
            type: StockMovementType.SALE_OUT,
            referenceId: {
              in: [order.reference, cleanOrderRef, `BS-${cleanOrderRef}`],
            },
          },
        })
        .catch(() => null);

      const orderItems: any[] = Array.isArray(order.items) ? order.items : [];
      if (
        !existingSaleMovement &&
        !existingStockOut?.stockApplied &&
        warehouse?.id &&
        orderItems.length > 0
      ) {
        for (const it of orderItems) {
          if (!it.variantId) continue;
          const qty = Math.max(1, Number(it.quantity || 1));
          if (opts.inventoryService?.deductStock) {
            await opts.inventoryService.deductStock(
              it.variantId,
              warehouse.id,
              qty,
              "ORDER_BS_DISPATCH",
              cleanOrderRef,
              operatorName,
              false,
              tx,
            );
          } else {
            const stock = await tx.stock.findUnique({
              where: {
                variantId_warehouseId: {
                  variantId: it.variantId,
                  warehouseId: warehouse.id,
                },
              },
            });
            if (stock) {
              const before = stock.physicalQty;
              const after = Math.max(0, before - qty);
              await tx.stockMovement.create({
                data: {
                  stockId: stock.id,
                  type: StockMovementType.SALE_OUT,
                  quantityDelta: -(before - after),
                  quantityBefore: before,
                  quantityAfter: after,
                  referenceType: "ORDER_BS_DISPATCH",
                  referenceId: cleanOrderRef,
                  reason: `Sortie stock Bon de Sortie BS-${cleanOrderRef}`,
                  performedBy: operatorName,
                },
              });
              await tx.stock.update({
                where: { id: stock.id },
                data: { physicalQty: after },
              });
            }
          }
        }
      }

      // 2. Upsert Bon de Sortie (PACKED at CONFIRMED/PREPARING, DISPATCHED at SHIPPED/DELIVERED)
      const isDispatchedStage = new Set<string>([
        OrderStatus.SHIPPED,
        OrderStatus.OUT_FOR_DELIVERY,
        OrderStatus.DELIVERED,
      ]).has(targetStatus);
      const bsStatus = isDispatchedStage ? "DISPATCHED" : "PACKED";
      const bsReference = existingStockOut?.reference || `BS-${cleanOrderRef}`;
      const bsItems = orderItems.map((it) => ({
        variantId: it.variantId || undefined,
        name: it.productName || "Article Royal",
        sku: it.sku || "SKU",
        locationCode: warehouse?.code || "WH-MAIN",
        quantity: Math.max(1, Number(it.quantity || 1)),
      }));
      const totalPieces = bsItems.reduce((sum, it) => sum + it.quantity, 0);

      const bsPayload = {
        ...(existingStockOut || {}),
        id:
          existingStockOut?.id ||
          `bs-${order.id}-${Date.now()}`,
        reference: bsReference,
        warehouseId: warehouse?.id || existingStockOut?.warehouseId,
        warehouseName:
          warehouse?.name || existingStockOut?.warehouseName || "Dépôt Principal",
        destinationType: "CUSTOMER_DELIVERY",
        destinationReference: cleanOrderRef,
        destinationRecipient: coords.customerName,
        destinationPhone: coords.customerPhone,
        destinationAddress: coords.customerAddress,
        destinationCity: coords.customerCity,
        customerEmail: coords.customerEmail,
        status: bsStatus,
        operatorName: existingStockOut?.operatorName || operatorName,
        totalPieces,
        packageCount: Math.max(1, existingStockOut?.packageCount || 1),
        stockApplied: true,
        createdAt: existingStockOut?.createdAt || nowIso,
        dispatchedAt: isDispatchedStage
          ? existingStockOut?.dispatchedAt || nowIso
          : existingStockOut?.dispatchedAt || null,
        items: bsItems.length > 0 ? bsItems : existingStockOut?.items || [],
      };

      if (existingStockOutIdx >= 0) {
        stockOuts[existingStockOutIdx] = bsPayload;
      } else {
        stockOuts = [bsPayload, ...stockOuts];
      }
      await writeJsonSetting(tx, "sys.stockOuts", stockOuts, operatorName);
      resultSummary.stockOutReference = bsReference;

      // 3. Upsert Facture: UNPAID at CONFIRMED (for COD/Bank Transfer), PAID strictly at DELIVERED or Immediate Online/POS Paid
      const orderPayments: any[] = Array.isArray(order.payments)
        ? order.payments
        : [];
      const isPaidNow =
        targetStatus === OrderStatus.DELIVERED ||
        isOnlineOrPosImmediatePaid(order, orderPayments);

      const existingInvIdx = invoicesList.findIndex(
        (inv) => normalizeOrderRef(inv?.orderReference) === cleanOrderRef,
      );
      const existingSysInv =
        existingInvIdx >= 0 ? invoicesList[existingInvIdx] : null;
      const existingDbInv =
        Array.isArray(order.invoices) && order.invoices.length > 0
          ? order.invoices[0]
          : null;

      const invoiceNumber =
        existingSysInv?.invoiceNumber ||
        existingDbInv?.number ||
        (await allocateUniqueInvoiceNumber(tx, invoicesList));

      const financials = buildInvoiceFinancials(order, defaultVatRate);
      const paidAtDate = isPaidNow
        ? existingDbInv?.paidAt || now
        : null;
      const paidAtIso = isPaidNow
        ? existingSysInv?.paidAt || paidAtDate?.toISOString?.() || nowIso
        : null;
      const dueDateIso =
        existingSysInv?.dueDate ||
        new Date(now.getTime() + 15 * 86400000).toISOString().slice(0, 10);

      const invoicePayload = {
        ...(existingSysInv || {}),
        id: existingSysInv?.id || `inv-ord-${order.id}`,
        invoiceNumber,
        orderReference: cleanOrderRef,
        customerName: coords.customerName,
        customerPhone: coords.customerPhone,
        customerEmail: coords.customerEmail,
        customerType: coords.customerType,
        customerCin: coords.customerCin,
        customerTaxId: coords.customerTaxId || undefined,
        customerAddress: coords.customerAddress,
        customerCity: coords.customerCity,
        type: existingSysInv?.type || "STANDARD",
        status: isPaidNow ? "PAID" : "UNPAID",
        warehouseId: warehouse?.id || existingSysInv?.warehouseId,
        stockApplied: true,
        totalHt: financials.totalHt,
        totalTva: financials.totalTva,
        fiscalStampTnd: financials.fiscalStampTnd,
        totalTtc: financials.totalTtc,
        createdAt: existingSysInv?.createdAt || nowIso,
        dueDate: dueDateIso,
        paidAt: paidAtIso,
        lines: financials.lines,
      };

      if (existingInvIdx >= 0) {
        invoicesList[existingInvIdx] = invoicePayload;
      } else {
        invoicesList = [invoicePayload, ...invoicesList];
      }
      await writeJsonSetting(tx, "sys.invoicesList", invoicesList, operatorName);
      resultSummary.invoiceNumber = invoiceNumber;

      if (existingDbInv) {
        await tx.invoice.update({
          where: { id: existingDbInv.id },
          data: {
            number: invoiceNumber,
            paidAt: paidAtDate,
            totalAmount: financials.totalTtc,
          },
        });
      } else {
        await tx.invoice
          .upsert({
            where: { number: invoiceNumber },
            update: {
              paidAt: paidAtDate,
              totalAmount: financials.totalTtc,
            },
            create: {
              orderId: order.id,
              number: invoiceNumber,
              issuedAt: now,
              paidAt: paidAtDate,
              totalAmount: financials.totalTtc,
            },
          })
          .catch(() => null);
      }

      // 4. Only mark Payment COMPLETED & Credit Caisse when PAID (DELIVERED or Immediate Online/POS Paid)
      if (isPaidNow) {
        if (orderPayments.length > 0) {
          await tx.payment.updateMany({
            where: {
              orderId: order.id,
              status: { not: PaymentStatus.COMPLETED },
            },
            data: {
              status: PaymentStatus.COMPLETED,
              paidAt: now,
            },
          });
        } else {
          await tx.payment
            .create({
              data: {
                orderId: order.id,
                amount: financials.totalTtc,
                currency: "TND",
                method: PaymentMethod.CASH_ON_DELIVERY,
                status: PaymentStatus.COMPLETED,
                paidAt: now,
                idempotencyKey: `PAY-ERP-${order.reference}`,
              },
            })
            .catch(() => null);
        }

        const inflowCount = treasuryTransactions.filter(
          (t) =>
            t?.type === "INFLOW" &&
            (t?.id === `tx-ord-${order.id}` ||
              normalizeOrderRef(t?.orderReference) === cleanOrderRef),
        ).length;
        const reversalCount = treasuryTransactions.filter(
          (t) =>
            t?.type === "OUTFLOW" &&
            (t?.id === `tx-rev-${order.id}` ||
              normalizeOrderRef(t?.orderReference) === cleanOrderRef),
        ).length;

        if (inflowCount <= reversalCount && financials.totalTtc > 0) {
          const resolved = await resolveTargetCashAccount(
            tx,
            treasuryAccounts,
            nowIso,
            genCfg?.address || "Royal Luxury Living",
          );
          treasuryAccounts = resolved.accounts;
          const targetAccount = treasuryAccounts[resolved.targetIndex];
          const primaryMethod = mapPaymentMethodToTreasury(
            orderPayments[0]?.method,
          );

          const newTxRecord = {
            id: `tx-ord-${order.id}`,
            reference: `ENC-${cleanOrderRef}`,
            orderReference: cleanOrderRef,
            invoiceNumber,
            customerName: coords.customerName,
            customerPhone: coords.customerPhone,
            customerAddress: coords.customerAddress,
            customerCity: coords.customerCity,
            type: "INFLOW",
            method: primaryMethod,
            amount: financials.totalTtc,
            label: `Encaissement ${invoiceNumber} — Commande ${cleanOrderRef} (${coords.customerName})`,
            account: targetAccount.name,
            accountCode: targetAccount.code,
            operator: operatorName,
            createdAt: nowIso,
          };

          treasuryTransactions = [newTxRecord, ...treasuryTransactions];
          treasuryAccounts[resolved.targetIndex] = {
            ...targetAccount,
            currentBalanceTnd: roundTnd(
              Number(targetAccount.currentBalanceTnd || 0) + financials.totalTtc,
            ),
            lastMovementAmountTnd: financials.totalTtc,
            lastMovementDate: nowIso,
          };

          await writeJsonSetting(
            tx,
            "sys.treasuryTransactions",
            treasuryTransactions,
            operatorName,
          );
          await writeJsonSetting(
            tx,
            "sys.treasuryAccounts",
            treasuryAccounts,
            operatorName,
          );
          resultSummary.caisseCredited = true;
        }
      }

      // 5. Sync Bon de Livraison (Delivery + sys.deliverySlips) across lifecycle (PREPARING -> IN_TRANSIT -> DELIVERED)
      const existingSlipIdx = deliverySlips.findIndex(
        (s) =>
          normalizeOrderRef(s?.orderReference) === cleanOrderRef ||
          (order.delivery?.trackingNumber &&
            s?.trackingNumber === order.delivery.trackingNumber) ||
          (order.delivery?.id && s?.id === order.delivery.id),
      );
      const existingSlip =
        existingSlipIdx >= 0 ? deliverySlips[existingSlipIdx] : null;

      const hasDelivery =
        order.fulfillmentType !== "SHOWROOM_PICKUP" &&
        (Boolean(order.delivery) ||
          Boolean(order.deliveryCompanyId) ||
          Boolean(existingSlip));

      if (hasDelivery) {
        const trackingNumber =
          order.delivery?.trackingNumber ||
          existingSlip?.trackingNumber ||
          (await allocateUniqueDeliveryTracking(tx, deliverySlips));

        const isDeliveredStage = targetStatus === OrderStatus.DELIVERED;
        const isTransitStage = new Set<string>([
          OrderStatus.SHIPPED,
          OrderStatus.OUT_FOR_DELIVERY,
        ]).has(targetStatus);

        const dbDeliveryStatus = isDeliveredStage
          ? DeliveryStatus.DELIVERED
          : isTransitStage
            ? DeliveryStatus.IN_TRANSIT
            : DeliveryStatus.ASSIGNED;

        const slipUiStatus = isDeliveredStage
          ? "DELIVERED"
          : isTransitStage
            ? "IN_TRANSIT"
            : "PREPARING";

        const deliveredAt = isDeliveredStage
          ? order.delivery?.deliveredAt || now
          : null;
        const deliveredAtIso = deliveredAt ? deliveredAt.toISOString() : null;

        if (order.delivery) {
          await tx.delivery.update({
            where: { id: order.delivery.id },
            data: {
              status: dbDeliveryStatus,
              ...(isDeliveredStage ? { deliveredAt } : {}),
              trackingNumber,
            },
          });
        } else if (order.deliveryCompanyId) {
          await tx.delivery
            .create({
              data: {
                orderId: order.id,
                companyId: order.deliveryCompanyId,
                trackingNumber,
                status: dbDeliveryStatus,
                ...(isDeliveredStage ? { deliveredAt } : {}),
                notes: `BL synchronisé automatiquement (${cleanOrderRef})`,
              },
            })
            .catch(() => null);
        }

        const slipItems = orderItems.map((it) => ({
          variantId: it.variantId || undefined,
          name: it.productName || "Article Royal",
          sku: it.sku || "SKU",
          quantity: Math.max(1, Number(it.quantity || 1)),
        }));

        const slipPayload = {
          ...(existingSlip || {}),
          id: existingSlip?.id || order.delivery?.id || `bl-${order.id}`,
          trackingNumber,
          orderReference: cleanOrderRef,
          customerName: coords.customerName,
          customerPhone: coords.customerPhone,
          deliveryAddress: coords.customerAddress,
          city: coords.customerState || coords.customerCity,
          carrierType:
            order.deliveryCompany || order.delivery?.company
              ? "PARTNER_EXPRESS"
              : existingSlip?.carrierType || "INTERNAL_FLEET",
          carrierName:
            order.delivery?.company?.name ||
            order.deliveryCompany?.name ||
            existingSlip?.carrierName ||
            "Transporteur Royal",
          status: slipUiStatus,
          codAmountTnd: financials.totalTtc,
          isCodCollected: isPaidNow,
          packageCount: Math.max(1, existingSlip?.packageCount || 1),
          createdAt:
            existingSlip?.createdAt ||
            order.delivery?.createdAt?.toISOString?.() ||
            nowIso,
          estimatedDeliveryDate:
            existingSlip?.estimatedDeliveryDate || nowIso.slice(0, 10),
          deliveredAt: existingSlip?.deliveredAt || deliveredAtIso,
          items:
            slipItems.length > 0 ? slipItems : existingSlip?.items || [],
        };

        if (existingSlipIdx >= 0) {
          deliverySlips[existingSlipIdx] = slipPayload;
        } else {
          deliverySlips = [slipPayload, ...deliverySlips];
        }
        await writeJsonSetting(
          tx,
          "sys.deliverySlips",
          deliverySlips,
          operatorName,
        );
        resultSummary.deliveryTrackingNumber = trackingNumber;
      }

      return resultSummary;
    }

    // Reversal when order moves to CANCELLED or REFUNDED
    if (
      targetStatus === OrderStatus.CANCELLED ||
      targetStatus === OrderStatus.REFUNDED
    ) {
      let stockOutsChanged = false;
      stockOuts = stockOuts.map((s) => {
        if (
          normalizeOrderRef(s?.destinationReference) === cleanOrderRef &&
          s?.status !== "CANCELLED"
        ) {
          stockOutsChanged = true;
          return { ...s, status: "CANCELLED", stockApplied: false };
        }
        return s;
      });
      if (stockOutsChanged) {
        await writeJsonSetting(tx, "sys.stockOuts", stockOuts, operatorName);
      }

      let invoicesChanged = false;
      let matchedInvoiceNumber = "";
      invoicesList = invoicesList.map((inv) => {
        if (normalizeOrderRef(inv?.orderReference) === cleanOrderRef) {
          matchedInvoiceNumber = inv?.invoiceNumber || "";
          if (inv?.status !== "CANCELLED") {
            invoicesChanged = true;
            return { ...inv, status: "CANCELLED" };
          }
        }
        return inv;
      });
      if (invoicesChanged) {
        await writeJsonSetting(
          tx,
          "sys.invoicesList",
          invoicesList,
          operatorName,
        );
      }

      await tx.payment.updateMany({
        where: { orderId: order.id },
        data: {
          status:
            targetStatus === OrderStatus.REFUNDED
              ? PaymentStatus.REFUNDED
              : PaymentStatus.CANCELLED,
        },
      });

      if (
        order.delivery &&
        order.delivery.status !== DeliveryStatus.DELIVERED &&
        order.delivery.status !== DeliveryStatus.CANCELLED
      ) {
        await tx.delivery.update({
          where: { id: order.delivery.id },
          data: { status: DeliveryStatus.CANCELLED },
        });
      }

      let slipsChanged = false;
      deliverySlips = deliverySlips.map((slip) => {
        if (
          normalizeOrderRef(slip?.orderReference) === cleanOrderRef &&
          slip?.status !== "DELIVERED" &&
          slip?.status !== "FAILED_RETURN"
        ) {
          slipsChanged = true;
          return { ...slip, status: "FAILED_RETURN", isCodCollected: false };
        }
        return slip;
      });
      if (slipsChanged) {
        await writeJsonSetting(
          tx,
          "sys.deliverySlips",
          deliverySlips,
          operatorName,
        );
      }

      const activeInflow = treasuryTransactions.find(
        (t) =>
          t?.type === "INFLOW" &&
          (t?.id === `tx-ord-${order.id}` ||
            normalizeOrderRef(t?.orderReference) === cleanOrderRef),
      );
      const alreadyReversed = treasuryTransactions.some(
        (t) =>
          t?.type === "OUTFLOW" &&
          (t?.id === `tx-rev-${order.id}` ||
            (normalizeOrderRef(t?.orderReference) === cleanOrderRef &&
              String(t?.reference || "").startsWith("EXT-"))),
      );

      if (activeInflow && !alreadyReversed) {
        const revAmount = roundTnd(Number(activeInflow.amount || 0));
        const reversalTx = {
          id: `tx-rev-${order.id}`,
          reference: `EXT-${cleanOrderRef}`,
          orderReference: cleanOrderRef,
          invoiceNumber:
            activeInflow.invoiceNumber || matchedInvoiceNumber || undefined,
          customerName: coords.customerName,
          type: "OUTFLOW",
          method: activeInflow.method || "CASH",
          amount: revAmount,
          label: `Extourne / Annulation ${activeInflow.invoiceNumber || cleanOrderRef} (${coords.customerName})`,
          account: activeInflow.account || "Caisse Principale Royal",
          operator: operatorName,
          createdAt: nowIso,
        };
        treasuryTransactions = [reversalTx, ...treasuryTransactions];

        treasuryAccounts = treasuryAccounts.map((acc) => {
          if (
            (activeInflow.accountCode && acc?.code === activeInflow.accountCode) ||
            acc?.name === activeInflow.account
          ) {
            return {
              ...acc,
              currentBalanceTnd: roundTnd(
                Number(acc.currentBalanceTnd || 0) - revAmount,
              ),
              lastMovementAmountTnd: -revAmount,
              lastMovementDate: nowIso,
            };
          }
          return acc;
        });

        await writeJsonSetting(
          tx,
          "sys.treasuryTransactions",
          treasuryTransactions,
          operatorName,
        );
        await writeJsonSetting(
          tx,
          "sys.treasuryAccounts",
          treasuryAccounts,
          operatorName,
        );
        resultSummary.caisseReversed = true;
      }

      return resultSummary;
    }

    return resultSummary;
  });
}
