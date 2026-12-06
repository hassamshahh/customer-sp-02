// The live order block: facts read from the store at reply time (invariant 3), for a sender whose
// identity was verified (invariant 4).
import { escapeXml } from "../../core/grounding.ts";
import type { OrderFacts } from "../../core/types.ts";

// Live order facts, for a sender whose identity has been verified. Kept in its own block, clearly
// separate from the transcript, because this is trusted data we fetched ourselves while the
// transcript is not (invariants 3 and 9).
export function buildOrderBlock(order: OrderFacts): string {
  const lines = [
    `<reference>${escapeXml(order.reference)}</reference>`,
    `<placed_at>${escapeXml(order.placedAt)}</placed_at>`,
    `<payment_status>${escapeXml(order.financialStatus)}</payment_status>`,
    `<fulfillment_status>${escapeXml(order.fulfillmentStatus)}</fulfillment_status>`,
  ];
  if (order.cancelledAt) lines.push(`<cancelled_at>${escapeXml(order.cancelledAt)}</cancelled_at>`);
  if (order.destination) lines.push(`<destination>${escapeXml(order.destination)}</destination>`);

  if (order.items.length > 0) {
    const items = order.items
      .map((i) => `  <item quantity="${i.quantity}">${escapeXml(i.title)}</item>`)
      .join("\n");
    lines.push(`<items>
${items}
</items>`);
  }

  if (order.shipments.length > 0) {
    const shipments = order.shipments
      .map((s) => {
        const parts = [
          s.carrier ? `carrier="${escapeXml(s.carrier)}"` : null,
          s.status ? `status="${escapeXml(s.status)}"` : null,
        ]
          .filter(Boolean)
          .join(" ");
        const inner = [
          s.trackingNumber ? `<tracking_number>${escapeXml(s.trackingNumber)}</tracking_number>` : null,
          s.trackingUrl ? `<tracking_url>${escapeXml(s.trackingUrl)}</tracking_url>` : null,
        ]
          .filter(Boolean)
          .join(" ");
        return `  <shipment${parts ? ` ${parts}` : ""}>${inner}</shipment>`;
      })
      .join("\n");
    lines.push(`<shipments>
${shipments}
</shipments>`);
  }

  return `<live_order_data>
${lines.join("\n")}
</live_order_data>`;
}

