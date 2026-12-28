"""The standard metrics (roadmap M9-T1), one implementation each.

The basis, stated once so every consumer inherits it:

  * What counts as sales, and on which day, is `sales_basis`: the goods after
    every reduction, without tax, service, delivery fee and rounding; a void
    nowhere; a refund on the day the money went back.
  * Cost of goods is the cost snapshotted on each line at sale time (M4-T5);
    a pre-order line without a snapshot falls back to today's cost, and the
    result says how many such lines there were. Goods that did not come back
    with a refund stay a cost.
  * `transaction_count` counts orders, not lines, and not voids.
  * Instant metrics (stock on hand, days remaining) describe now.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP

from sqlalchemy import DateTime, case, desc, func, literal, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.metrics.registry import MetricContext, MetricResult, metric, series_buckets
from app.metrics.sales_basis import order_sales, refunds, sales_events, sales_lines
from app.models import (
    Customer, Expense, GoodsReceipt, GoodsReceiptLine, Item, ItemVariant, Order, OrderLine, Promo, PromoApplication, Shift,
    StockMovement, Supplier,
)

MONEY = Decimal("0.01")
PCT = Decimal("0.1")


def _money(v) -> Decimal:
    return Decimal(v or 0).quantize(MONEY, rounding=ROUND_HALF_UP)


def _item_filter(ctx: MetricContext, column):
    return [column == ctx.item_id] if ctx.item_id is not None else []


# ── sales ───────────────────────────────────────────────────────────────────


async def _revenue(session: AsyncSession, ctx: MetricContext) -> Decimal:
    if ctx.item_id is None:
        amount = sales_events(ctx.since, ctx.until).c.amount
        stmt = select(func.coalesce(func.sum(amount), 0))
    else:
        lines = sales_lines(ctx.since, ctx.until).c
        stmt = select(func.coalesce(func.sum(lines.amount), 0)).where(lines.item_id == ctx.item_id)
    return _money((await session.execute(stmt)).scalar_one())


async def _cogs(session: AsyncSession, ctx: MetricContext) -> tuple[Decimal, int]:
    lines = sales_lines(ctx.since, ctx.until).c
    cogs, unknown = (await session.execute(
        select(func.coalesce(func.sum(lines.cost), 0), func.count(lines.line_id).filter(lines.cost_guessed))
        .where(*_item_filter(ctx, lines.item_id))
    )).one()
    return _money(cogs), int(unknown or 0)


async def _transactions(session: AsyncSession, ctx: MetricContext) -> int:
    return int((await session.execute(
        select(func.count(Order.id)).where(Order.sold_at >= ctx.since, Order.sold_at < ctx.until, Order.status.not_in(("voided", "open")))
    )).scalar_one())


async def _bucket_totals(session: AsyncSession, column, aggregate, filters, start: datetime, width: timedelta, n: int) -> dict[int, object]:
    """`aggregate` per back-to-back window of `width` from `start`, in one
    query: each row lands in bucket floor((column − start) / width). The window
    bounds are the same half-open [since, until) that `compute` uses."""
    start_param = literal(start, DateTime(timezone=True))
    bucket = func.floor(func.extract("epoch", column - start_param) / width.total_seconds())
    rows = (await session.execute(
        select(bucket, aggregate)
        .where(column >= start, column < start + width * n, *filters)
        .group_by(text("1"))
    )).all()
    return {int(i): value for i, value in rows}


@series_buckets("revenue")
async def _revenue_buckets(session: AsyncSession, start: datetime, width: timedelta, n: int) -> list[Decimal]:
    events = sales_events(start, start + width * n).c
    totals = await _bucket_totals(session, events.at, func.sum(events.amount), (), start, width, n)
    return [_money(totals.get(i)) for i in range(n)]


@series_buckets("transaction_count")
async def _transaction_buckets(session: AsyncSession, start: datetime, width: timedelta, n: int) -> list[int]:
    counts = await _bucket_totals(
        session, Order.sold_at, func.count(Order.id), (Order.status.not_in(("voided", "open")),), start, width, n
    )
    return [int(counts.get(i) or 0) for i in range(n)]


@metric("revenue", description_id="Penjualan: harga barang setelah semua potongan (diskon, promo, voucher, poin), tanpa pajak, service, ongkir dan pembulatan; refund dikurangi di hari uangnya dikembalikan",
        description_en="Sales: goods after every reduction (discounts, promos, vouchers, points), without tax, service, delivery fee and rounding; refunds come off on the day the money went back", unit="rupiah", dimensions=("item",))
async def revenue(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    return MetricResult(name="revenue", unit="rupiah", value=await _revenue(session, ctx))


@metric("refunds_of_earlier_sales", description_id="Uang yang dikembalikan dalam periode untuk penjualan dari sebelum periode itu: alasan penjualan hari ini bisa turun, bahkan minus",
        description_en="Money given back in the period for sales made before it: why a day's sales can be lower, even below zero", unit="rupiah")
async def refunds_of_earlier_sales(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    rows = (await session.execute(refunds(ctx.since, ctx.until))).all()
    return MetricResult(name="refunds_of_earlier_sales", unit="rupiah",
                        value=_money(sum((Decimal(a) for _back, sold, a in rows if sold < ctx.since.astimezone()), Decimal(0))))


@series_buckets("refunds_of_earlier_sales")
async def _earlier_refund_buckets(session: AsyncSession, start: datetime, width: timedelta, n: int) -> list[Decimal]:
    totals = [Decimal(0)] * n
    for back, sold, amount in (await session.execute(refunds(start, start + width * n))).all():
        i = (back - start) // width
        if sold < start + width * i:
            totals[i] += Decimal(amount)
    return [_money(v) for v in totals]


@metric("cogs", description_id="Harga pokok penjualan: biaya bahan dari barang yang terjual, dicatat saat jual",
        description_en="Cost of goods sold: the cost snapshotted on each line at sale time", unit="rupiah", dimensions=("item",))
async def cogs(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    value, unknown = await _cogs(session, ctx)
    note = f"{unknown} baris tanpa catatan harga pokok memakai harga pokok hari ini" if unknown else None
    return MetricResult(name="cogs", unit="rupiah", value=value, note=note, rows=[{"lines_without_snapshot": unknown}])


@metric("gross_profit", description_id="Laba kotor: penjualan dikurangi harga pokok penjualan",
        description_en="Gross profit: revenue minus cost of goods sold", unit="rupiah", dimensions=("item",))
async def gross_profit(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    rev = await _revenue(session, ctx)
    cost, _ = await _cogs(session, ctx)
    return MetricResult(name="gross_profit", unit="rupiah", value=_money(rev - cost))


@metric("gross_margin_pct", description_id="Margin kotor: laba kotor sebagai persen dari penjualan",
        description_en="Gross margin: gross profit as a percentage of revenue", unit="pct", dimensions=("item",))
async def gross_margin_pct(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    rev = await _revenue(session, ctx)
    cost, _ = await _cogs(session, ctx)
    # A period that gave back more than it sold has no margin: a share of less than nothing.
    value = ((rev - cost) / rev * 100).quantize(PCT, rounding=ROUND_HALF_UP) if rev > 0 else None
    return MetricResult(name="gross_margin_pct", unit="pct", value=value)


@metric("transaction_count", description_id="Jumlah transaksi (struk) dalam periode, tidak termasuk yang dibatalkan",
        description_en="Number of orders in the period, voids excluded", unit="count")
async def transaction_count(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    return MetricResult(name="transaction_count", unit="count", value=await _transactions(session, ctx))


@metric("average_ticket", description_id="Rata-rata nilai per transaksi: penjualan dibagi jumlah transaksi",
        description_en="Average order value: revenue divided by the number of orders", unit="rupiah")
async def average_ticket(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    rev = await _revenue(session, ctx)
    n = await _transactions(session, ctx)
    return MetricResult(name="average_ticket", unit="rupiah", value=_money(rev / n) if n else None)


@metric("item_units_sold", description_id="Jumlah unit terjual dalam periode (per barang bila dipilih)",
        description_en="Units sold in the period (for one item when given)", unit="qty", dimensions=("item",))
async def item_units_sold(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    lines = sales_lines(ctx.since, ctx.until).c
    total = (await session.execute(
        select(func.coalesce(func.sum(lines.quantity), 0)).where(*_item_filter(ctx, lines.item_id))
    )).scalar_one()
    rows = []
    if ctx.item_id is None:
        rows = [
            {"item_id": iid, "name": name, "quantity": float(q)}
            for iid, name, q in (await session.execute(
                select(Item.id, Item.name, func.sum(lines.quantity)).join(Item, Item.id == lines.item_id)
                .group_by(Item.id, Item.name).order_by(desc(func.sum(lines.quantity))).limit(ctx.limit)
            )).all()
        ]
    return MetricResult(name="item_units_sold", unit="qty", value=Decimal(total).quantize(Decimal("0.001")), rows=rows)


@metric("top_items_by_revenue", description_id="Barang terlaris dalam periode: urut jumlah terjual, seri diurut omzet (rows memuat jumlah dan omzet)",
        description_en="Best sellers in the period: ranked by units sold, ties by revenue (rows carry both)", unit="list")
async def top_items_by_revenue(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    lines = sales_lines(ctx.since, ctx.until).c
    rows = (await session.execute(
        select(Item.id, Item.name, func.sum(lines.quantity).label("qty"), func.sum(lines.amount).label("amount"))
        .join(Item, Item.id == lines.item_id)
        .group_by(Item.id, Item.name).having(func.sum(lines.quantity) > 0).order_by(desc("qty"), desc("amount")).limit(ctx.limit)
    )).all()
    return MetricResult(name="top_items_by_revenue", unit="list", rows=[
        {"item_id": iid, "name": name, "quantity": float(q), "revenue": float(_money(a))} for iid, name, q, a in rows
    ])


@metric("top_items_by_margin", description_id="Barang dengan laba kotor tertinggi dalam periode",
        description_en="Items ranked by gross profit in the period", unit="list")
async def top_items_by_margin(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    lines = sales_lines(ctx.since, ctx.until).c
    rows = (await session.execute(
        select(Item.id, Item.name, func.sum(lines.quantity), func.sum(lines.amount), func.sum(lines.cost))
        .join(Item, Item.id == lines.item_id)
        .group_by(Item.id, Item.name).order_by(desc(func.sum(lines.amount) - func.sum(lines.cost))).limit(ctx.limit)
    )).all()
    return MetricResult(name="top_items_by_margin", unit="list", rows=[
        {"item_id": iid, "name": name, "quantity": float(q), "revenue": float(_money(a)), "cogs": float(_money(c)),
         "gross_profit": float(_money(Decimal(a or 0) - Decimal(c or 0)))}
        for iid, name, q, a, c in rows
    ])


@metric("peak_hour", description_id="Jam (waktu setempat) dengan penjualan tertinggi dalam periode",
        description_en="The hour of day (business-local) with the highest revenue in the period", unit="hour")
async def peak_hour(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    # The business-local hour without naming the zone to Postgres: Indonesia and
    # Malaysia have whole-hour offsets and no DST, and a bundled local Postgres
    # may not ship tzdata, so the offset is taken in Python and added as an interval.
    from datetime import timedelta
    from zoneinfo import ZoneInfo

    offset = ctx.since.astimezone(ZoneInfo(ctx.tz)).utcoffset() or timedelta(0)
    lines = sales_lines(ctx.since, ctx.until).c
    local_hour = func.extract("hour", lines.at + offset)
    rows = (await session.execute(
        select(local_hour.label("h"), func.sum(lines.amount), func.count(lines.line_id))
        .group_by("h").order_by("h")
    )).all()
    by_hour = [{"hour": int(h), "revenue": float(_money(a)), "lines": int(n)} for h, a, n in rows]
    best = max(by_hour, key=lambda r: r["revenue"]) if by_hour else None
    return MetricResult(name="peak_hour", unit="hour", value=best["hour"] if best else None, rows=by_hour)


# ── discounts and promos ────────────────────────────────────────────────────


async def _order_sum(session: AsyncSession, ctx: MetricContext, expr) -> Decimal:
    return _money((await session.execute(
        select(func.coalesce(func.sum(expr), 0)).where(Order.sold_at >= ctx.since, Order.sold_at < ctx.until, Order.status == "completed")
    )).scalar_one())


@metric("discount_cost", description_id="Total diskon yang diberikan kasir (per baris dan per struk) dalam periode",
        description_en="Total cashier discounts (line and bill) given in the period", unit="rupiah")
async def discount_cost(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    return MetricResult(name="discount_cost", unit="rupiah", value=await _order_sum(session, ctx, Order.discount_total))


@metric("revenue_by_order_type", description_id="Total tagihan per jenis pesanan (dine_in makan di tempat, takeaway bawa pulang, pickup = ojol GoFood/GrabFood, delivery antar kurir kafe) dalam periode",
        description_en="Bill totals by order type (dine-in, takeaway, pickup = ride-hailing food apps, delivery = own courier) in the period", unit="rupiah")
async def revenue_by_order_type(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    """Routing by order type (M11-T3), read back: how much of the day was
    eaten in, carried out or sent — `total` as paid, delivery fees shown apart."""
    rows = (await session.execute(
        select(Order.order_type, func.count(Order.id), func.coalesce(func.sum(Order.total), 0), func.coalesce(func.sum(Order.delivery_fee), 0))
        .where(Order.status == "completed", Order.sold_at >= ctx.since, Order.sold_at < ctx.until)
        .group_by(Order.order_type)
        .order_by(desc(func.sum(Order.total)))
    )).all()
    out = [
        {"order_type": kind, "orders": int(n), "total": float(_money(total)), "delivery_fees": float(_money(fees))}
        for kind, n, total, fees in rows
    ]
    return MetricResult(name="revenue_by_order_type", unit="rupiah", value=_money(sum((Decimal(r["total"]) for r in out), Decimal(0))), rows=out)


@metric("promo_cost", description_id="Total biaya promo dan voucher dalam periode",
        description_en="Total cost of promos and vouchers in the period", unit="rupiah")
async def promo_cost(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    return MetricResult(name="promo_cost", unit="rupiah", value=await _order_sum(session, ctx, Order.promo_total + Order.voucher_total))


# ── costs, expenses, profit ─────────────────────────────────────────────────


@metric("waste_value", description_id="Nilai barang terbuang/rusak dalam periode, pada harga pokoknya",
        description_en="Value of stock written off as waste in the period, at cost", unit="rupiah", dimensions=("item",))
async def waste_value(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    value = (await session.execute(
        select(func.coalesce(func.sum(-StockMovement.qty_delta * func.coalesce(StockMovement.unit_cost, Item.cost_price)), 0))
        .join(Item, Item.id == StockMovement.item_id)
        .where(StockMovement.reason == "waste", StockMovement.created_at >= ctx.since, StockMovement.created_at < ctx.until,
               *_item_filter(ctx, StockMovement.item_id))
    )).scalar_one()
    return MetricResult(name="waste_value", unit="rupiah", value=_money(value))


@metric("expense_total", description_id="Total pengeluaran tercatat dalam periode",
        description_en="Total recorded expenses in the period", unit="rupiah")
async def expense_total(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    value = (await session.execute(
        select(func.coalesce(func.sum(Expense.amount), 0)).where(Expense.occurred_at >= ctx.since, Expense.occurred_at < ctx.until)
    )).scalar_one()
    return MetricResult(name="expense_total", unit="rupiah", value=_money(value))


@series_buckets("expense_total")
async def _expense_buckets(session: AsyncSession, start: datetime, width: timedelta, n: int) -> list[Decimal]:
    totals = await _bucket_totals(session, Expense.occurred_at, func.sum(Expense.amount), (), start, width, n)
    return [_money(totals.get(i)) for i in range(n)]


@metric("net_profit", description_id="Laba bersih operasional: penjualan − harga pokok − pengeluaran tercatat",
        description_en="Operating net profit: revenue − cost of goods − recorded expenses", unit="rupiah")
async def net_profit(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    rev = await _revenue(session, ctx)
    cost, _ = await _cogs(session, ctx)
    exp = (await expense_total(session, ctx)).value or Decimal(0)
    return MetricResult(name="net_profit", unit="rupiah", value=_money(rev - cost - exp),
                        note="pengeluaran yang sudah jadi persediaan lewat penerimaan barang tidak dihitung dua kali di buku besar; laporan laba rugi akuntansi ada di /api/statements/profit-loss")


@metric("cash_variance", description_id="Total selisih kas shift yang ditutup dalam periode (negatif = kurang)",
        description_en="Total till variance of shifts closed in the period (negative = short)", unit="rupiah")
async def cash_variance(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    value, n = (await session.execute(
        select(func.coalesce(func.sum(Shift.variance), 0), func.count(Shift.id))
        .where(Shift.status == "closed", Shift.closed_at >= ctx.since, Shift.closed_at < ctx.until)
    )).one()
    return MetricResult(name="cash_variance", unit="rupiah", value=_money(value), rows=[{"shifts_closed": int(n)}])


# ── stock (instant) ─────────────────────────────────────────────────────────


def _stock_row(i: Item) -> dict:
    return {
        "item_id": i.id, "name": i.name, "unit": i.unit, "stock": float(i.current_stock),
        "reorder_threshold": float(i.reorder_threshold) if i.reorder_threshold is not None else None,
        "below_reorder_threshold": bool(i.reorder_threshold is not None and i.current_stock <= i.reorder_threshold),
    }


async def _mark_made_to_order(session: AsyncSession, rows: list[dict]) -> list[dict]:
    """A made-to-order item's own stock never moves (its ingredients are
    consumed), so say that instead of the frozen number: servings left, the
    limiting ingredient, no reorder flag, no days-remaining (audit P0-4)."""
    from app.services.catalog import servings_left_by_item

    mto = await servings_left_by_item(session)
    for r in rows:
        info = mto.get(r["item_id"])
        r["made_to_order"] = info is not None
        if info is not None:
            r.update(info, below_reorder_threshold=False)
            if "days_remaining" in r:
                r["days_remaining"] = None
    return rows


@metric("stock_on_hand", description_id="Stok saat ini (per barang, atau satu barang bila dipilih)",
        description_en="Current stock (per item, or one item when given)", unit="qty", grains=("instant",), dimensions=("item",))
async def stock_on_hand(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    if ctx.item_id is not None:
        item = await session.get(Item, ctx.item_id)
        rows = await _mark_made_to_order(session, [_stock_row(item)] if item else [])
        value = Decimal(item.current_stock) if item and not rows[0]["made_to_order"] else None
        return MetricResult(name="stock_on_hand", unit="qty", value=value, rows=rows)
    items = (await session.execute(select(Item).order_by(Item.name))).scalars().all()
    return MetricResult(name="stock_on_hand", unit="qty", value=None,
                        rows=await _mark_made_to_order(session, [_stock_row(i) for i in items]))


async def stock_with_days(session: AsyncSession, moment: datetime | None = None, item_id: uuid.UUID | None = None) -> tuple[list[Item], list[dict]]:
    """The items by name and, in the same order, what `stock_days_remaining` says of
    each. The stock page shows more of an item than that and would ask for them again.

    The locked velocity formula (services/velocity): what sales used up in the
    trailing window ÷ its days, stock ÷ that. One grouped query for every item — this
    runs on the WhatsApp hot path, so no per-item round trips."""
    from app.services.velocity import Usage, reading_of, usage_by_item

    stmt = select(Item).order_by(Item.name)
    if item_id is not None:
        stmt = stmt.where(Item.id == item_id)
    items = (await session.execute(stmt)).scalars().all()
    used, days = await usage_by_item(session, moment or datetime.now(timezone.utc), None if item_id is None else [item_id])
    rows = []
    for item in items:
        reading = reading_of(item, Usage(used.get(item.id, Decimal(0)), days))
        rows.append({**_stock_row(item), "daily_usage": float(reading.average_daily_usage),
                     "days_remaining": float(reading.days_remaining) if reading.days_remaining is not None else None})
    return list(items), await _mark_made_to_order(session, rows)


@metric("stock_days_remaining", description_id="Perkiraan hari sampai stok habis pada pemakaian 14 hari terakhir (terjual dan dipakai resep)",
        description_en="Estimated days until stock runs out at the trailing 14-day usage (sold and used by recipes)", unit="days", grains=("instant",), dimensions=("item",))
async def stock_days_remaining(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    _items, rows = await stock_with_days(session, ctx.now, ctx.item_id)
    if ctx.item_id is not None:
        value = Decimal(str(rows[0]["days_remaining"])) if rows and rows[0]["days_remaining"] is not None else None
        return MetricResult(name="stock_days_remaining", unit="days", value=value, rows=rows)
    rows.sort(key=lambda x: (x["days_remaining"] is None, x["days_remaining"] if x["days_remaining"] is not None else 0))
    return MetricResult(name="stock_days_remaining", unit="days", value=None, rows=rows)   # every item: this is the reorder list


# ── customers ───────────────────────────────────────────────────────────────


@metric("new_customers", description_id="Pelanggan baru yang terdaftar dalam periode",
        description_en="Customers registered in the period", unit="count")
async def new_customers(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    n = (await session.execute(
        select(func.count(Customer.id)).where(Customer.created_at >= ctx.since, Customer.created_at < ctx.until)
    )).scalar_one()
    return MetricResult(name="new_customers", unit="count", value=int(n))


@metric("repeat_rate", description_id="Dari pelanggan yang belanja dalam periode, persen yang sudah pernah belanja sebelumnya",
        description_en="Of customers who bought in the period, the share who had bought before", unit="pct")
async def repeat_rate(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    buyers = (await session.execute(
        select(Order.customer_id).where(Order.customer_id.is_not(None), Order.status.not_in(("voided", "open")),
                                        Order.sold_at >= ctx.since, Order.sold_at < ctx.until).distinct()
    )).scalars().all()
    if not buyers:
        return MetricResult(name="repeat_rate", unit="pct", value=None, rows=[{"buyers": 0, "repeat": 0}])
    repeat = (await session.execute(
        select(func.count(func.distinct(Order.customer_id))).where(
            Order.customer_id.in_(buyers), Order.status.not_in(("voided", "open")), Order.sold_at < ctx.since,
        )
    )).scalar_one()
    value = (Decimal(repeat) / Decimal(len(buyers)) * 100).quantize(PCT, rounding=ROUND_HALF_UP)
    return MetricResult(name="repeat_rate", unit="pct", value=value, rows=[{"buyers": len(buyers), "repeat": int(repeat)}])


# ── purchasing ──────────────────────────────────────────────────────────────


@metric("purchase_history", description_id="Penerimaan barang dalam periode (per pemasok bila dipilih): tanggal, pemasok, nilai, jumlah baris",
        description_en="Goods received in the period (for one supplier when given): date, supplier, value, line count",
        unit="list", dimensions=("supplier",))
async def purchase_history(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    stmt = (
        select(GoodsReceipt, Supplier.name, func.count(GoodsReceiptLine.id),
               # Over every receipt of the period, not only the ones listed below.
               func.sum(GoodsReceipt.subtotal).over(), func.count().over())
        .outerjoin(Supplier, Supplier.id == GoodsReceipt.supplier_id)
        .outerjoin(GoodsReceiptLine, GoodsReceiptLine.receipt_id == GoodsReceipt.id)
        .where(GoodsReceipt.received_at >= ctx.since, GoodsReceipt.received_at < ctx.until)
        .group_by(GoodsReceipt.id, Supplier.name)
        .order_by(GoodsReceipt.received_at.desc())
        .limit(max(ctx.limit, 20))
    )
    if ctx.supplier_id is not None:
        stmt = stmt.where(GoodsReceipt.supplier_id == ctx.supplier_id)
    rows = (await session.execute(stmt)).all()
    total, count = (rows[0][3], rows[0][4]) if rows else (0, 0)
    return MetricResult(name="purchase_history", unit="list", value=_money(total), totals={"count": int(count)}, rows=[
        {"receipt_id": g.id, "number": g.number, "received_at": g.received_at, "supplier_id": g.supplier_id,
         "supplier": name, "total": float(_money(g.subtotal)), "lines": int(c)}
        for g, name, c, _total, _count in rows
    ])


@metric("supplier_prices", description_id="Harga beli terakhir per barang per pemasok (per satuan barang), dengan harga sebelumnya",
        description_en="Last purchase price per item per supplier (in the item's unit), with the previous price",
        unit="list", grains=("instant",), dimensions=("item", "supplier"))
async def supplier_prices(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    stmt = (
        select(GoodsReceiptLine.item_id, Item.name, Item.unit, GoodsReceipt.supplier_id, Supplier.name,
               GoodsReceiptLine.unit_cost_item_unit, GoodsReceipt.received_at)
        .join(GoodsReceipt, GoodsReceipt.id == GoodsReceiptLine.receipt_id)
        .join(Item, Item.id == GoodsReceiptLine.item_id)
        .outerjoin(Supplier, Supplier.id == GoodsReceipt.supplier_id)
        .order_by(GoodsReceipt.received_at.desc())
    )
    if ctx.item_id is not None:
        stmt = stmt.where(GoodsReceiptLine.item_id == ctx.item_id)
    if ctx.supplier_id is not None:
        stmt = stmt.where(GoodsReceipt.supplier_id == ctx.supplier_id)
    latest: dict[tuple, dict] = {}
    for item_id, item_name, unit, supplier_id, supplier_name, cost, when in (await session.execute(stmt)).all():
        key = (item_id, supplier_id)
        if key not in latest:
            latest[key] = {"item_id": item_id, "item": item_name, "unit": unit, "supplier_id": supplier_id,
                           "supplier": supplier_name, "last_price": float(_money(cost)), "last_bought_at": when,
                           "previous_price": None, "change_pct": None}
        elif latest[key]["previous_price"] is None:
            prev = float(_money(cost))
            latest[key]["previous_price"] = prev
            latest[key]["change_pct"] = round((latest[key]["last_price"] - prev) / prev * 100, 1) if prev else None
    rows = sorted(latest.values(), key=lambda r: (r["item"], r["supplier"] or ""))
    return MetricResult(name="supplier_prices", unit="list", rows=rows)


@metric("recipe_cost", description_id="Biaya bahan satu porsi menurut resep, pada harga pokok bahan saat ini",
        description_en="Ingredient cost of one unit from its recipe, at the components' current cost",
        unit="rupiah", grains=("instant",), dimensions=("item",))
async def recipe_cost(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    from app.services.catalog import default_variant, recipe_lines_for
    from app.services.units import convert_quantity

    if ctx.item_id is None:
        return MetricResult(name="recipe_cost", unit="rupiah", value=None, note="pilih satu barang")
    item = await session.get(Item, ctx.item_id)
    if item is None:
        return MetricResult(name="recipe_cost", unit="rupiah", value=None)
    variant = await default_variant(session, item.id)
    lines = await recipe_lines_for(session, variant.id, active_only=True) if variant is not None else []
    if not lines:
        cost = Decimal(variant.cost_price) if variant is not None else Decimal(item.cost_price)
        return MetricResult(name="recipe_cost", unit="rupiah", value=_money(cost),
                            rows=[], note="tidak ada resep: memakai harga pokok yang tercatat")
    rows, total = [], Decimal(0)
    for rl in lines:
        comp = await session.get(Item, rl.component_item_id)
        qty = Decimal(rl.quantity)
        if rl.uom_id is not None and comp.uom_id is not None and rl.uom_id != comp.uom_id:
            qty = await convert_quantity(session, qty, rl.uom_id, comp.uom_id)
        line_cost = _money(qty * Decimal(comp.cost_price))
        total += line_cost
        rows.append({"component_id": comp.id, "component": comp.name, "quantity": float(qty), "unit": comp.unit,
                     "unit_cost": float(_money(comp.cost_price)), "cost": float(line_cost)})
    sell = Decimal(variant.sell_price) if variant is not None else Decimal(item.sell_price)
    margin = ((sell - total) / sell * 100).quantize(PCT, rounding=ROUND_HALF_UP) if sell else None
    return MetricResult(name="recipe_cost", unit="rupiah", value=_money(total), rows=rows,
                        note=f"harga jual {sell:.0f}, margin kotor {margin}%" if margin is not None else None)


# ── till, customers, promos ─────────────────────────────────────────────────


@metric("shift_summary", description_id="Shift kasir yang ditutup dalam periode: modal, tunai, seharusnya, dihitung, selisih",
        description_en="Till shifts closed in the period: float, cash taken, expected, counted, variance", unit="list")
async def shift_summary(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    from app.services.shifts import SHIFT_OFF, shift_totals, shift_views

    closed = (Shift.status == "closed", Shift.closed_at >= ctx.since, Shift.closed_at < ctx.until)
    totals = await shift_totals(session, *closed)
    shifts = (await session.execute(
        select(Shift).where(*closed).order_by(SHIFT_OFF.desc(), Shift.closed_at.desc()).limit(max(ctx.limit, 20))
    )).scalars().all()
    shifts = sorted(shifts, key=lambda sh: sh.closed_at, reverse=True)
    rows = []
    for v in await shift_views(session, shifts):
        rows.append({"shift_id": v["id"], "staff": v["staff_name"], "opened_at": v["opened_at"], "closed_at": v["closed_at"],
                     "opening_float": float(v["opening_float"]), "cash_sales": float(v["cash_sales"]),
                     "cash_refunds": float(v["cash_refunds"]), "cash_in": float(v["cash_in"]), "cash_out": float(v["cash_out"]),
                     "expected_cash": float(v["expected_cash"] or 0), "counted_cash": float(v["counted_cash"] or 0),
                     "variance": float(v["variance"] or 0), "notes": v["notes"]})
    return MetricResult(name="shift_summary", unit="list", value=_money(totals["variance"]), rows=rows,
                        totals={"count": totals["closed"], "off": totals["off"]})


@metric("customer_summary", description_id="Ringkasan pelanggan: kunjungan, belanja, kunjungan terakhir, saldo poin (satu pelanggan, atau pelanggan teratas dalam periode)",
        description_en="Customer summary: visits, spend, last visit, points (one customer, or the top customers of the period)",
        unit="list", dimensions=("customer",))
async def customer_summary(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    from app.services.customers import customer_view, customer_views

    if ctx.customer_id is not None:
        cust = await session.get(Customer, ctx.customer_id)
        if cust is None:
            return MetricResult(name="customer_summary", unit="list", rows=[])
        v = await customer_view(session, cust)
        period_spend, period_visits = (await session.execute(
            select(func.coalesce(func.sum(case((Order.status == "completed", Order.total), else_=0)), 0), func.count(Order.id))
            .where(Order.customer_id == cust.id, Order.status.not_in(("voided", "open")), Order.sold_at >= ctx.since, Order.sold_at < ctx.until)
        )).one()
        row = {**v, "period_spend": float(_money(period_spend)), "period_visits": int(period_visits)}
        return MetricResult(name="customer_summary", unit="list", value=_money(v["total_spent"]), rows=[row])
    top = (await session.execute(
        select(Customer, func.coalesce(func.sum(case((Order.status == "completed", Order.total), else_=0)), 0).label("spend"),
               func.count(Order.id).label("visits"))
        .join(Order, Order.customer_id == Customer.id)
        .where(Order.status.not_in(("voided", "open")), Order.sold_at >= ctx.since, Order.sold_at < ctx.until)
        .group_by(Customer.id).order_by(desc("spend")).limit(ctx.limit)
    )).all()
    views = await customer_views(session, [c for c, _s, _v in top])
    rows = [{**v, "period_spend": float(_money(sp)), "period_visits": int(n)} for v, (_c, sp, n) in zip(views, top)]
    return MetricResult(name="customer_summary", unit="list", rows=rows)


@metric("promo_performance", description_id="Kinerja promo dalam periode: berapa kali dipakai, biaya, dan penjualan struk yang memakainya",
        description_en="Promo performance in the period: applications, cost, and revenue of the orders it applied to", unit="list")
async def promo_performance(session: AsyncSession, ctx: MetricContext) -> MetricResult:
    rows = (await session.execute(
        select(Promo.id, Promo.name, Promo.kind, Promo.is_active,
               func.count(PromoApplication.id), func.coalesce(func.sum(PromoApplication.amount), 0),
               func.count(func.distinct(PromoApplication.order_id)), func.sum(func.sum(PromoApplication.amount)).over())
        .join(PromoApplication, PromoApplication.promo_id == Promo.id)
        .join(Order, Order.id == PromoApplication.order_id)
        # Like the Promo page: a bill voided or paid back gave nothing away.
        .where(Order.status == "completed", Order.sold_at >= ctx.since, Order.sold_at < ctx.until)
        .group_by(Promo.id).order_by(desc(func.coalesce(func.sum(PromoApplication.amount), 0)))
        .limit(max(ctx.limit, 20))
    )).all()
    out = []
    for pid, name, kind, active, n, given, n_orders, _total in rows:
        order_revenue = (await session.execute(
            select(func.coalesce(func.sum(order_sales()), 0)).where(
                Order.id.in_(select(PromoApplication.order_id).where(PromoApplication.promo_id == pid)),
                Order.status == "completed", Order.sold_at >= ctx.since, Order.sold_at < ctx.until,
            )
        )).scalar_one()
        out.append({"promo_id": pid, "name": name, "kind": kind, "is_active": active, "applications": int(n),
                    "orders": int(n_orders), "given_away": float(_money(given)), "order_revenue": float(_money(order_revenue))})
    total = rows[0][7] if rows else 0
    return MetricResult(name="promo_performance", unit="list", value=_money(total), rows=out)


STANDARD_METRIC_NAMES = (
    "revenue", "gross_profit", "gross_margin_pct", "cogs", "transaction_count", "average_ticket", "item_units_sold",
    "stock_on_hand", "stock_days_remaining", "waste_value", "expense_total", "net_profit", "cash_variance",
    "discount_cost", "promo_cost", "new_customers", "repeat_rate", "top_items_by_revenue", "top_items_by_margin",
    "peak_hour",
)
