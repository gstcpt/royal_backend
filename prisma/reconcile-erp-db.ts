import { PrismaClient, OrderStatus } from "@prisma/client";
import {
  normalizeOrderRef,
  syncOrderErpDocuments,
} from "../src/modules/orders/order-erp-cascade.helper";

/**
 * Idempotent ERP & Hygiene DB Reconciliation Script (A8 Option A):
 * - Keeps ALL 387 products and current warehouse stock quantities untouched
 * - Purges telemetry / quote-calculator noise from audit_logs
 * - Reconciles active CONFIRMED/PREPARING/SHIPPED/DELIVERED orders (unique FAC numbers, Delivery BL, Payment, Caisse)
 * - Removes soft-deleted order leaks from sys.deliverySlips / sys.invoicesList / sys.stockOuts
 * - Removes orphan 0-order guest.* customer records
 */
async function main() {
  const prisma = new PrismaClient();
  try {
    console.log("1. Purging telemetry/quote noise from audit_logs...");
    const deletedLogs = await prisma.auditLog.deleteMany({
      where: {
        OR: [
          { resourceId: { in: ["telemetry", "calculate-quote", "calculate-fee", "track"] } },
          { description: { contains: "/telemetry" } },
          { description: { contains: "/calculate-quote" } },
          { description: { contains: "/calculate-fee" } },
          {
            AND: [
              { actorEmail: "ANONYMOUS" },
              { resourceType: { in: ["STOREFRONT_CMS", "DELIVERIES"] } },
            ],
          },
        ],
      },
    });
    console.log(`   -> Removed ${deletedLogs.count} telemetry/noise audit rows.`);

    console.log("2. Cleaning orphaned deleted-order entries from JSON sys.* arrays...");
    const activeOrders = await prisma.order.findMany({
      where: { isDeleted: false },
      select: { id: true, reference: true, status: true },
      orderBy: { createdAt: "asc" },
    });
    const activeRefs = new Set(activeOrders.map((o) => normalizeOrderRef(o.reference)));

    const cleanArraySetting = async (key: string, refField: string) => {
      const row = await prisma.settings.findUnique({ where: { key } });
      if (!row?.value) return 0;
      const arr = JSON.parse(row.value);
      if (!Array.isArray(arr)) return 0;
      const next = arr.filter((item: any) => {
        const ref = normalizeOrderRef(item?.[refField]);
        return !ref || activeRefs.has(ref);
      });
      if (next.length !== arr.length) {
        await prisma.settings.update({
          where: { key },
          data: { value: JSON.stringify(next), updatedBy: "RECONCILE_ERP_A8" },
        });
      }
      return arr.length - next.length;
    };

    const rmSlips = await cleanArraySetting("sys.deliverySlips", "orderReference");
    const rmInvs = await cleanArraySetting("sys.invoicesList", "orderReference");
    const rmBs = await cleanArraySetting("sys.stockOuts", "destinationReference");
    console.log(`   -> Removed deleted-order entries: BL=${rmSlips}, FAC=${rmInvs}, BS=${rmBs}`);

    console.log("3. De-duplicating duplicate invoice numbers & reconciling active CONFIRMED+ orders...");
    const seenInvNums = new Set<string>();
    const sysInvRow = await prisma.settings.findUnique({ where: { key: "sys.invoicesList" } });
    if (sysInvRow?.value) {
      const invArr = JSON.parse(sysInvRow.value);
      if (Array.isArray(invArr)) {
        const dedupedSysInv = invArr.map((inv: any) => {
          const num = String(inv?.invoiceNumber || "").trim().toUpperCase();
          if (!num || !seenInvNums.has(num)) {
            if (num) seenInvNums.add(num);
            return inv;
          }
          // Duplicate invoice number detected (e.g. FAC-2026-00418): clear so cascade assigns unique sequential number
          return { ...inv, invoiceNumber: "" };
        });
        await prisma.settings.update({
          where: { key: "sys.invoicesList" },
          data: {
            value: JSON.stringify(dedupedSysInv.filter((i: any) => Boolean(i?.invoiceNumber))),
            updatedBy: "RECONCILE_ERP_A8",
          },
        });
      }
    }

    const activeStatuses = new Set<string>([
      OrderStatus.CONFIRMED,
      OrderStatus.PROCESSING,
      OrderStatus.PREPARING,
      OrderStatus.READY_FOR_SHIPMENT,
      OrderStatus.SHIPPED,
      OrderStatus.OUT_FOR_DELIVERY,
      OrderStatus.DELIVERED,
    ]);
    let reconciledCount = 0;
    for (const ord of activeOrders) {
      if (activeStatuses.has(ord.status)) {
        await syncOrderErpDocuments(prisma, ord.id, {
          newStatus: ord.status,
          operatorName: "RECONCILE_ERP_A8",
        });
        reconciledCount++;
      }
    }
    console.log(`   -> Reconciled ${reconciledCount} active orders.`);

    console.log("4. Cleaning orphan guest.* customer records (0 orders, no user)...");
    const orphanCustomers = await prisma.customer.findMany({
      where: {
        userId: null,
        email: { startsWith: "guest." },
        orders: { none: {} },
        guestOrders: { none: {} },
      },
      select: { id: true },
    });
    if (orphanCustomers.length > 0) {
      const delCust = await prisma.customer.deleteMany({
        where: { id: { in: orphanCustomers.map((c) => c.id) } },
      });
      console.log(`   -> Removed ${delCust.count} orphan guest.* customer rows.`);
    } else {
      console.log("   -> 0 orphan guest.* customer rows found.");
    }

    console.log("Reconciliation complete.");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("Reconciliation error:", err);
  process.exit(1);
});
