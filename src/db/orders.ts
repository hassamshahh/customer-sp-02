import type { Queryable } from "./client.ts";

// Read-only lists for the settings page's Orders tab.

export type OrderRow = {
  order_number: string;
  customer_name: string | null;
  phone: string | null;
  items_summary: string;
  placed_at: Date;
  cod_status: string;
  cod_detail: string | null;
};

export async function recentCodOrders(db: Queryable, limit = 30): Promise<OrderRow[]> {
  const { rows } = await db.query<OrderRow>(
    "select order_number, customer_name, phone, items_summary, placed_at, cod_status, cod_detail from store_orders" +
      " where is_cod order by placed_at desc limit $1",
    [limit],
  );
  return rows;
}

export type CartRow = { customer_name: string | null; items_summary: string; abandoned_at: Date; status: string; detail: string | null };

export async function recentCarts(db: Queryable, limit = 30): Promise<CartRow[]> {
  const { rows } = await db.query<CartRow>(
    "select customer_name, items_summary, abandoned_at, status, detail from abandoned_carts order by abandoned_at desc limit $1",
    [limit],
  );
  return rows;
}
