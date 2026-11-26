/* eslint-disable @typescript-eslint/no-explicit-any */
// Gift box analytics computed on the fly from Shopify orders (no database).
//
// How a box is recognised in an order: every line added by the builder carries the
// `_gift_box` property (same value for all lines of one box). The parent line (packaging
// or fixed "gift box" product) also carries `_gift_builder` (builder handle).
//
// Shopify can't search orders by line item property, so:
//  - "tag" mode:  only orders tagged (e.g. by Shopify Flow) are downloaded → fast.
//  - "all" mode:  every order in the period is downloaded and inspected → heavier.
//  - "auto":      tag mode if at least one tagged order exists in the period, else all.
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";

type Admin = AdminApiContext;

export type SourceMode = "auto" | "tag" | "all";

export interface AnalyticsParams {
  days: number;
  tag: string;
  source: SourceMode;
  builder: string; // "" = all builders
}

interface RawLine {
  title: string;
  variantTitle: string | null;
  quantity: number;
  attributes: Record<string, string>;
  total: number;
}

interface RawOrder {
  id: string;
  name: string;
  createdAt: string;
  cancelled: boolean;
  test: boolean;
  lines: RawLine[];
}

export interface Box {
  orderId: string;
  orderName: string;
  createdAt: string;
  builder: string;
  packaging: string;
  total: number;
  items: number; // units inside the box (excluding the parent line)
  hasMessage: boolean;
  contents: { title: string; quantity: number; total: number }[];
}

export interface RankRow {
  title: string;
  units: number;
  boxes: number;
  revenue: number;
}

export interface AnalyticsResult {
  currency: string;
  timezone: string;
  modeUsed: "tag" | "all";
  ordersScanned: number;
  truncated: boolean;
  builders: string[];
  kpis: {
    boxes: number;
    revenue: number;
    avgBoxValue: number;
    ordersWithBoxes: number;
    avgItemsPerBox: number;
    messageRate: number; // 0..1
  };
  daily: { date: string; boxes: number; revenue: number }[];
  topPackaging: RankRow[];
  topProducts: RankRow[];
  recent: {
    orderId: string;
    orderName: string;
    createdAt: string;
    boxes: number;
    total: number;
  }[];
}

const MAX_ORDERS = 2500;
const TARGET_QUERY_COST = 900; // single-query limit is 1,000

const ORDERS_QUERY = `#graphql
  query GiftBoxOrders($first: Int!, $after: String, $query: String!) {
    orders(first: $first, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        name
        createdAt
        cancelledAt
        test
        lineItems(first: 30) {
          nodes {
            title
            variantTitle
            quantity
            customAttributes { key value }
            discountedTotalSet { shopMoney { amount } }
          }
        }
      }
    }
  }
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchOrders(
  admin: Admin,
  search: string,
  maxOrders = MAX_ORDERS,
): Promise<{ orders: RawOrder[]; truncated: boolean }> {
  const orders: RawOrder[] = [];
  let after: string | null = null;
  let first = 5; // first page is small; then sized from the reported query cost
  let truncated = false;

  for (;;) {
    const res = await admin.graphql(ORDERS_QUERY, {
      variables: { first, after, query: search },
    });
    const json: any = await res.json();
    if (json.errors?.length) {
      throw new Error(json.errors.map((e: any) => e.message).join("; "));
    }
    const conn = json.data.orders;
    for (const o of conn.nodes) {
      orders.push({
        id: o.id,
        name: o.name,
        createdAt: o.createdAt,
        cancelled: !!o.cancelledAt,
        test: !!o.test,
        lines: o.lineItems.nodes.map((l: any) => ({
          title: l.title,
          variantTitle: l.variantTitle,
          quantity: l.quantity,
          attributes: Object.fromEntries(
            (l.customAttributes || []).map((a: any) => [a.key, a.value ?? ""]),
          ),
          total: Number(l.discountedTotalSet?.shopMoney?.amount || 0),
        })),
      });
    }

    if (!conn.pageInfo.hasNextPage) break;
    if (orders.length >= maxOrders) {
      truncated = true;
      break;
    }
    after = conn.pageInfo.endCursor;

    // Adapt the page size to the real cost and respect the throttle bucket.
    const cost = json.extensions?.cost;
    if (cost?.requestedQueryCost) {
      const perOrder = cost.requestedQueryCost / Math.max(1, first);
      first = Math.max(1, Math.min(50, Math.floor(TARGET_QUERY_COST / perOrder)));
      const available = cost.throttleStatus?.currentlyAvailable ?? Infinity;
      const restore = cost.throttleStatus?.restoreRate ?? 50;
      const needed = perOrder * first;
      if (available < needed) {
        await sleep(Math.ceil(((needed - available) / restore) * 1000));
      }
    }
  }
  return { orders, truncated };
}

function extractBoxes(order: RawOrder): Box[] {
  const groups = new Map<string, RawLine[]>();
  for (const line of order.lines) {
    const id = line.attributes._gift_box;
    if (!id) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(line);
  }
  const boxes: Box[] = [];
  for (const lines of groups.values()) {
    const parent = lines.find((l) => l.attributes._gift_builder) || lines[0];
    const children = lines.filter((l) => l !== parent);
    const visibleProps = Object.entries(parent.attributes).filter(
      ([k, v]) => !k.startsWith("_") && String(v).trim() !== "",
    );
    boxes.push({
      orderId: order.id,
      orderName: order.name,
      createdAt: order.createdAt,
      builder: parent.attributes._gift_builder || "",
      packaging: [parent.title, parent.variantTitle]
        .filter((x) => x && x !== "Default Title")
        .join(" – "),
      total: lines.reduce((n, l) => n + l.total, 0),
      items: children.reduce((n, l) => n + l.quantity, 0),
      hasMessage: visibleProps.length > 0,
      contents: children.map((l) => ({
        title: [l.title, l.variantTitle]
          .filter((x) => x && x !== "Default Title")
          .join(" – "),
        quantity: l.quantity,
        total: l.total,
      })),
    });
  }
  return boxes;
}

function rank(rows: Map<string, RankRow>, limit = 10) {
  return [...rows.values()]
    .sort((a, b) => b.units - a.units || b.revenue - a.revenue)
    .slice(0, limit);
}

export async function getGiftBoxAnalytics(
  admin: Admin,
  params: AnalyticsParams,
): Promise<AnalyticsResult> {
  const shopRes = await admin.graphql(
    `#graphql
    query GiftBoxShop { shop { currencyCode ianaTimezone } }`,
  );
  const shopJson: any = await shopRes.json();
  const currency = shopJson.data.shop.currencyCode;
  const timezone = shopJson.data.shop.ianaTimezone || "UTC";

  const since = new Date(Date.now() - params.days * 86400000);
  const dateFilter = `created_at:>='${since.toISOString()}'`;
  const tag = params.tag.trim().replace(/'/g, "");

  // Decide which orders to download.
  let modeUsed: "tag" | "all" = params.source === "tag" ? "tag" : "all";
  let fetched: { orders: RawOrder[]; truncated: boolean } | null = null;
  if (params.source !== "all" && tag) {
    fetched = await fetchOrders(admin, `${dateFilter} tag:'${tag}'`);
    if (params.source === "tag" || fetched.orders.length > 0) modeUsed = "tag";
    else fetched = null; // auto mode with no tagged orders → scan everything
  }
  if (!fetched) {
    modeUsed = "all";
    fetched = await fetchOrders(admin, dateFilter);
  }

  // Boxes (ignore cancelled and test orders).
  let boxes = fetched.orders
    .filter((o) => !o.cancelled && !o.test)
    .flatMap(extractBoxes);
  const builders = [...new Set(boxes.map((b) => b.builder).filter(Boolean))].sort();
  if (params.builder) boxes = boxes.filter((b) => b.builder === params.builder);

  // KPIs
  const revenue = boxes.reduce((n, b) => n + b.total, 0);
  const orderIds = new Set(boxes.map((b) => b.orderId));
  const kpis = {
    boxes: boxes.length,
    revenue,
    avgBoxValue: boxes.length ? revenue / boxes.length : 0,
    ordersWithBoxes: orderIds.size,
    avgItemsPerBox: boxes.length
      ? boxes.reduce((n, b) => n + b.items, 0) / boxes.length
      : 0,
    messageRate: boxes.length
      ? boxes.filter((b) => b.hasMessage).length / boxes.length
      : 0,
  };

  // Daily series in the shop's time zone (every day of the period, zeros included).
  const dayKey = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const daily = new Map<string, { date: string; boxes: number; revenue: number }>();
  for (let i = params.days - 1; i >= 0; i--) {
    const key = dayKey.format(new Date(Date.now() - i * 86400000));
    daily.set(key, { date: key, boxes: 0, revenue: 0 });
  }
  for (const b of boxes) {
    const key = dayKey.format(new Date(b.createdAt));
    const row = daily.get(key);
    if (row) {
      row.boxes += 1;
      row.revenue += b.total;
    }
  }

  // Rankings
  const packaging = new Map<string, RankRow>();
  const products = new Map<string, RankRow>();
  for (const b of boxes) {
    const p = packaging.get(b.packaging) || { title: b.packaging, units: 0, boxes: 0, revenue: 0 };
    p.units += 1;
    p.boxes += 1;
    p.revenue += b.total;
    packaging.set(b.packaging, p);

    const seen = new Set<string>();
    for (const c of b.contents) {
      const row = products.get(c.title) || { title: c.title, units: 0, boxes: 0, revenue: 0 };
      row.units += c.quantity;
      row.revenue += c.total;
      if (!seen.has(c.title)) {
        row.boxes += 1;
        seen.add(c.title);
      }
      products.set(c.title, row);
    }
  }

  // Recent orders with boxes
  const byOrder = new Map<string, AnalyticsResult["recent"][number]>();
  for (const b of boxes) {
    const row = byOrder.get(b.orderId) || {
      orderId: b.orderId,
      orderName: b.orderName,
      createdAt: b.createdAt,
      boxes: 0,
      total: 0,
    };
    row.boxes += 1;
    row.total += b.total;
    byOrder.set(b.orderId, row);
  }
  const recent = [...byOrder.values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 15);

  return {
    currency,
    timezone,
    modeUsed,
    ordersScanned: fetched.orders.length,
    truncated: fetched.truncated,
    builders,
    kpis,
    daily: [...daily.values()],
    topPackaging: rank(packaging),
    topProducts: rank(products),
    recent,
  };
}
