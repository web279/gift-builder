import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useNavigation, useSearchParams } from "react-router";
import { useState } from "react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  getGiftBoxAnalytics,
  type AnalyticsResult,
  type RankRow,
  type SourceMode,
} from "../lib/analytics.server";
import { SelectField, TextField } from "../components/fields";

const DAY_OPTIONS = [7, 14, 30, 60];
const DEFAULT_TAG = "gift-box";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const url = new URL(request.url);
  const days = Number(url.searchParams.get("days")) || 30;
  const params = {
    // read_orders only exposes the last 60 days of orders.
    days: DAY_OPTIONS.includes(days) ? days : 30,
    tag: url.searchParams.get("tag") ?? DEFAULT_TAG,
    source: (["auto", "tag", "all"].includes(url.searchParams.get("source") || "")
      ? url.searchParams.get("source")
      : "auto") as SourceMode,
    builder: url.searchParams.get("builder") || "",
  };
  try {
    const data = await getGiftBoxAnalytics(admin, params);
    return { params, data, error: null as string | null };
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    return { params, data: null as AnalyticsResult | null, error: message };
  }
};

export default function Analytics() {
  const { params, data, error } = useLoaderData<typeof loader>();
  const [, setSearchParams] = useSearchParams();
  const navigation = useNavigation();
  const loading = navigation.state === "loading";
  const [tagDraft, setTagDraft] = useState(params.tag);

  const update = (patch: Record<string, string>) => {
    const next = new URLSearchParams({
      days: String(params.days),
      tag: params.tag,
      source: params.source,
      builder: params.builder,
      ...patch,
    });
    setSearchParams(next);
  };

  const money = (n: number) =>
    new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: data?.currency || "USD",
    }).format(n);

  return (
    <s-page heading="Gift box analytics" inlineSize="large">
      {/* ---------------- Filters ---------------- */}
      <s-section>
        <s-grid gridTemplateColumns="1fr 1fr 1fr 1fr" gap="base" alignItems="end">
          <SelectField
            label="Period"
            value={String(params.days)}
            options={DAY_OPTIONS.map((d) => ({ value: String(d), label: `Last ${d} days` }))}
            onChange={(v) => update({ days: v })}
          />
          <SelectField
            label="Orders to analyze"
            value={params.source}
            options={[
              { value: "auto", label: "Auto (tagged orders if any)" },
              { value: "tag", label: "Only tagged orders (fast)" },
              { value: "all", label: "All orders (slower)" },
            ]}
            onChange={(v) => update({ source: v })}
          />
          <s-stack direction="block" gap="small-200">
            <TextField
              label="Order tag"
              value={tagDraft}
              onChange={setTagDraft}
              details="Tag added by Shopify Flow"
            />
          </s-stack>
          <SelectField
            label="Builder"
            value={params.builder}
            options={[
              { value: "", label: "All builders" },
              ...(data?.builders || []).map((b) => ({ value: b, label: b })),
            ]}
            onChange={(v) => update({ builder: v })}
          />
        </s-grid>
        <s-stack direction="inline" gap="base" alignItems="center">
          <s-button
            onClick={() => update({ tag: tagDraft })}
            {...(loading ? { loading: true } : {})}
          >
            Refresh
          </s-button>
          {data && (
            <s-text color="subdued">
              {data.modeUsed === "tag"
                ? `Analyzed ${data.ordersScanned} orders tagged “${params.tag}”.`
                : `Analyzed all ${data.ordersScanned} orders of the period (no tag filter).`}
              {data.truncated ? " Limit reached: showing the most recent orders only." : ""}
            </s-text>
          )}
        </s-stack>
      </s-section>

      {error && (
        <s-banner tone="critical" heading="Analytics couldn't be loaded">
          <s-paragraph>{error}</s-paragraph>
          {/access|scope|denied/i.test(error) && (
            <s-paragraph>
              The app needs the read_orders scope. Restart `npm run dev` and approve the
              new permission.
            </s-paragraph>
          )}
        </s-banner>
      )}

      {data && (
        <>
          {/* ---------------- KPIs ---------------- */}
          <s-section>
            <s-grid gridTemplateColumns="repeat(3, 1fr)" gap="base">
              <Kpi label="Boxes sold" value={String(data.kpis.boxes)} />
              <Kpi label="Box revenue" value={money(data.kpis.revenue)} />
              <Kpi label="Average box value" value={money(data.kpis.avgBoxValue)} />
              <Kpi label="Orders with boxes" value={String(data.kpis.ordersWithBoxes)} />
              <Kpi label="Avg. items per box" value={data.kpis.avgItemsPerBox.toFixed(1)} />
              <Kpi
                label="Boxes with gift message"
                value={`${Math.round(data.kpis.messageRate * 100)}%`}
              />
            </s-grid>
          </s-section>

          {/* ---------------- Chart ---------------- */}
          <s-section heading="Boxes per day">
            {data.kpis.boxes === 0 ? (
              <s-paragraph>No gift boxes in this period.</s-paragraph>
            ) : (
              <DailyChart daily={data.daily} money={money} />
            )}
          </s-section>

          {/* ---------------- Rankings ---------------- */}
          <s-grid gridTemplateColumns="1fr 1fr" gap="base">
            <s-section heading="Best-selling box (packaging)">
              <RankTable rows={data.topPackaging} unitsLabel="Boxes" money={money} showBoxes={false} />
            </s-section>
            <s-section heading="Most included products">
              <RankTable rows={data.topProducts} unitsLabel="Units" money={money} showBoxes />
            </s-section>
          </s-grid>

          {/* ---------------- Recent orders ---------------- */}
          <s-section heading="Recent orders with boxes" padding="none">
            {data.recent.length === 0 ? (
              <s-box padding="base">
                <s-paragraph>No orders yet.</s-paragraph>
              </s-box>
            ) : (
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Order</s-table-header>
                  <s-table-header>Date</s-table-header>
                  <s-table-header format="numeric">Boxes</s-table-header>
                  <s-table-header format="currency">Box total</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {data.recent.map((o) => (
                    <s-table-row key={o.orderId}>
                      <s-table-cell>
                        <s-link
                          href={`shopify://admin/orders/${o.orderId.split("/").pop()}`}
                          target="_top"
                        >
                          {o.orderName}
                        </s-link>
                      </s-table-cell>
                      <s-table-cell>
                        {new Date(o.createdAt).toLocaleDateString(undefined, {
                          timeZone: data.timezone,
                        })}
                      </s-table-cell>
                      <s-table-cell>{o.boxes}</s-table-cell>
                      <s-table-cell>{money(o.total)}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            )}
          </s-section>
        </>
      )}

      <s-section slot="aside" heading="How boxes are detected">
        <s-paragraph>
          Every line added by the builder carries the hidden property _gift_box; the box
          line (packaging) also carries _gift_builder. Cancelled and test orders are
          excluded. Revenue includes discounts applied to the lines.
        </s-paragraph>
      </s-section>
      <s-section slot="aside" heading="Faster with a Flow tag">
        <s-paragraph>
          Shopify cannot search orders by line item property, so without a tag the app
          downloads every order of the period. A Shopify Flow workflow (Order created →
          any line item has property _gift_box → Add order tag “gift-box”) lets it fetch
          only box orders. The same tag lets you filter orders in Shopify admin.
        </s-paragraph>
      </s-section>
      <s-section slot="aside" heading="Data range">
        <s-paragraph>
          The read_orders permission covers the last 60 days. Request read_all_orders in
          the Dev Dashboard for older history.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <s-box padding="base" borderWidth="base" borderRadius="base">
      <s-stack direction="block" gap="small-200">
        <s-text color="subdued">{label}</s-text>
        <s-heading>{value}</s-heading>
      </s-stack>
    </s-box>
  );
}

function RankTable(props: {
  rows: RankRow[];
  unitsLabel: string;
  showBoxes: boolean;
  money: (n: number) => string;
}) {
  if (!props.rows.length) return <s-paragraph>No data for this period.</s-paragraph>;
  return (
    <s-table>
      <s-table-header-row>
        <s-table-header listSlot="primary">Product</s-table-header>
        <s-table-header format="numeric">{props.unitsLabel}</s-table-header>
        {props.showBoxes && <s-table-header format="numeric">In boxes</s-table-header>}
        <s-table-header format="currency">Revenue</s-table-header>
      </s-table-header-row>
      <s-table-body>
        {props.rows.map((r) => (
          <s-table-row key={r.title}>
            <s-table-cell>{r.title}</s-table-cell>
            <s-table-cell>{r.units}</s-table-cell>
            {props.showBoxes && <s-table-cell>{r.boxes}</s-table-cell>}
            <s-table-cell>{props.money(r.revenue)}</s-table-cell>
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
  );
}

function DailyChart({
  daily,
  money,
}: {
  daily: AnalyticsResult["daily"];
  money: (n: number) => string;
}) {
  const width = 720;
  const height = 180;
  const pad = { top: 10, right: 8, bottom: 22, left: 28 };
  const max = Math.max(1, ...daily.map((d) => d.boxes));
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const slot = innerW / daily.length;
  const barW = Math.max(2, slot * 0.7);
  const ticks = [0, Math.ceil(max / 2), max].filter((v, i, a) => a.indexOf(v) === i);
  const labelEvery = Math.ceil(daily.length / 8);

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      role="img"
      aria-label="Gift boxes sold per day"
      style={{ display: "block", fontFamily: "inherit", fontSize: 10 }}
    >
      {ticks.map((t) => {
        const y = pad.top + innerH - (t / max) * innerH;
        return (
          <g key={t}>
            <line x1={pad.left} x2={width - pad.right} y1={y} y2={y} stroke="#e3e3e3" />
            <text x={pad.left - 6} y={y + 3} textAnchor="end" fill="#616161">
              {t}
            </text>
          </g>
        );
      })}
      {daily.map((d, i) => {
        const h = (d.boxes / max) * innerH;
        const x = pad.left + i * slot + (slot - barW) / 2;
        return (
          <g key={d.date}>
            <rect
              x={x}
              y={pad.top + innerH - h}
              width={barW}
              height={h}
              rx={2}
              fill="#2c6ecb"
            >
              <title>{`${d.date}: ${d.boxes} boxes · ${money(d.revenue)}`}</title>
            </rect>
            {i % labelEvery === 0 && (
              <text
                x={x + barW / 2}
                y={height - 6}
                textAnchor="middle"
                fill="#616161"
              >
                {d.date.slice(5)}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
