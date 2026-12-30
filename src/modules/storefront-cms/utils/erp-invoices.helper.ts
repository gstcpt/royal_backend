import { OrderStatus } from "@prisma/client";
import { syncOrderErpDocuments } from "../../orders/order-erp-cascade.helper";

export async function getErpInvoicesFromPrisma(
  prisma: any,
  getSysConfig: (key: string) => Promise<any>,
) {
  const [dbInvoices, sysRes, genRes] = await Promise.all([
    prisma.invoice.findMany({
      where: { order: { isDeleted: false } },
      include: {
        order: {
          include: {
            items: true,
            customer: true,
            payments: { orderBy: { createdAt: "desc" } },
          },
        },
      },
      orderBy: { issuedAt: "desc" },
    }),
    getSysConfig("invoicesList"),
    getSysConfig("generalSettings"),
  ]);

  const sysList: any[] = Array.isArray(sysRes?.value) ? sysRes.value : [];
  const sysByNumber = new Map<string, any>();
  for (const s of sysList) {
    if (s?.invoiceNumber) {
      sysByNumber.set(String(s.invoiceNumber).trim().toUpperCase(), s);
    }
  }

  const genCfg: any = genRes?.value || {};
  const defaultVat = Number(genCfg?.vatStandard ?? 19);

  const mapped = dbInvoices.map((inv: any) => {
    const ord: any = inv.order;
    const addr: any =
      ord?.shippingAddressJson && typeof ord.shippingAddressJson === "object"
        ? ord.shippingAddressJson
        : {};
    const billingAddr: any =
      ord?.billingAddressJson && typeof ord.billingAddressJson === "object"
        ? ord.billingAddressJson
        : {};
    const guestData: any =
      ord?.guestData && typeof ord.guestData === "object" ? ord.guestData : {};

    const sysMatch = sysByNumber.get(String(inv.number).trim().toUpperCase());
    const payments: any[] = Array.isArray(ord?.payments) ? ord.payments : [];
    const isCancelled = ["CANCELLED", "REFUNDED"].includes(
      String(ord?.status || ""),
    );
    const isPaid =
      Boolean(inv.paidAt) ||
      payments.some((p) => String(p?.status || "") === "COMPLETED");

    const status = isCancelled ? "CANCELLED" : isPaid ? "PAID" : "UNPAID";

    const customerName = ord?.customer
      ? `${ord.customer.firstName || ""} ${ord.customer.lastName || ""}`.trim() ||
        "Client Royal"
      : String(ord?.guestName || sysMatch?.customerName || "Client Royal");

    const lines = Array.isArray(ord?.items)
      ? ord.items.map((it: any, idx: number) => {
          const qty = Math.max(1, Number(it.quantity || 1));
          const rawRate = Number(it.taxRate ?? defaultVat);
          const tvaRate =
            rawRate > 0 && rawRate <= 1 ? rawRate * 100 : rawRate || defaultVat;
          const totalTtc = Number(
            it.totalPrice ?? Number(it.unitPrice || 0) * qty,
          );
          const totalHt =
            Math.round((totalTtc / (1 + tvaRate / 100)) * 1000) / 1000;
          return {
            id: it.id || `il-${inv.id}-${idx}`,
            variantId: it.variantId || undefined,
            name: it.productName || "Article Royal",
            sku: it.sku || "SKU",
            quantity: qty,
            unitPriceHt: Math.round((totalHt / qty) * 1000) / 1000,
            tvaRate,
            totalHt,
            totalTtc,
          };
        })
      : sysMatch?.lines || [];

    const totalTtc = Number(
      inv.totalAmount || ord?.totalAmount || sysMatch?.totalTtc || 0,
    );
    const totalHt =
      sysMatch?.totalHt ??
      Math.round(
        lines.reduce((s: number, l: any) => s + Number(l.totalHt || 0), 0) *
          1000,
      ) / 1000;
    const totalTva =
      sysMatch?.totalTva ??
      Math.max(0, Math.round((totalTtc - totalHt) * 1000) / 1000);

    return {
      id: inv.id,
      dbId: inv.id,
      invoiceNumber: inv.number,
      orderReference: ord?.reference || sysMatch?.orderReference || "",
      customerName,
      customerPhone:
        ord?.guestPhone || ord?.customer?.phone || addr?.phone || "",
      customerEmail:
        ord?.guestEmail || ord?.customer?.email || addr?.email || "",
      customerType:
        guestData?.taxId || billingAddr?.taxId ? "COMPANY" : "INDIVIDUAL",
      customerTaxId: guestData?.taxId || billingAddr?.taxId || undefined,
      customerCin: guestData?.cin || billingAddr?.cin || undefined,
      customerAddress:
        [addr?.street, addr?.street2].filter(Boolean).join(", ") ||
        sysMatch?.customerAddress ||
        "Tunisie",
      customerCity:
        [addr?.city, addr?.state].filter(Boolean).join(" — ") ||
        sysMatch?.customerCity ||
        "Tunis",
      type: sysMatch?.type || "STANDARD",
      status,
      warehouseId: sysMatch?.warehouseId,
      stockApplied: true,
      totalHt,
      totalTva,
      fiscalStampTnd: Number(sysMatch?.fiscalStampTnd ?? 0),
      totalTtc,
      createdAt:
        inv.issuedAt?.toISOString?.() ||
        sysMatch?.createdAt ||
        new Date().toISOString(),
      dueDate:
        inv.dueAt?.toISOString?.().slice(0, 10) ||
        sysMatch?.dueDate ||
        new Date(inv.issuedAt.getTime() + 15 * 86400000)
          .toISOString()
          .slice(0, 10),
      paidAt: inv.paidAt?.toISOString?.() || null,
      lines,
    };
  });

  const dbNums = new Set(
    mapped.map((m: any) => String(m.invoiceNumber).toUpperCase()),
  );
  const standaloneManual = sysList.filter(
    (s) =>
      s?.invoiceNumber &&
      !dbNums.has(String(s.invoiceNumber).toUpperCase()) &&
      !s?.orderReference,
  );

  return [...mapped, ...standaloneManual];
}

export async function updateErpInvoiceStatusInPrisma(
  prisma: any,
  getSysConfig: (key: string) => Promise<any>,
  id: string,
  status: string,
  operatorName = "admin",
) {
  const cleanStatus = String(status || "").toUpperCase();
  const dbInv = await prisma.invoice.findFirst({
    where: { OR: [{ id }, { number: id }] },
  });

  if (dbInv) {
    const now = new Date();
    if (cleanStatus === "PAID") {
      await prisma.invoice.update({
        where: { id: dbInv.id },
        data: { paidAt: now },
      });
      await syncOrderErpDocuments(prisma, dbInv.orderId, {
        newStatus: OrderStatus.DELIVERED,
        operatorName,
      }).catch(() => null);
    } else if (cleanStatus === "UNPAID") {
      await prisma.invoice.update({
        where: { id: dbInv.id },
        data: { paidAt: null },
      });
    } else if (cleanStatus === "CANCELLED") {
      await syncOrderErpDocuments(prisma, dbInv.orderId, {
        newStatus: OrderStatus.CANCELLED,
        operatorName,
      }).catch(() => null);
    }
    return { ok: true, id: dbInv.id, status: cleanStatus };
  }

  const sysRes = await getSysConfig("invoicesList");
  const sysList: any[] = Array.isArray(sysRes?.value) ? sysRes.value : [];
  const nextList = sysList.map((inv) =>
    inv?.id === id || inv?.invoiceNumber === id
      ? {
          ...inv,
          status: cleanStatus,
          paidAt:
            cleanStatus === "PAID"
              ? inv.paidAt || new Date().toISOString()
              : null,
        }
      : inv,
  );
  await prisma.settings.upsert({
    where: { key: "sys.invoicesList" },
    update: { value: JSON.stringify(nextList), updatedBy: operatorName },
    create: {
      key: "sys.invoicesList",
      value: JSON.stringify(nextList),
      group: "system",
      updatedBy: operatorName,
    },
  });
  return { ok: true, id, status: cleanStatus };
}
