"""What "penjualan" (sales) means, written once for every metric that reads it.

  * Sales are the goods after EVERY reduction: the discount on an item, the
    discount on the bill, promos, a voucher, and what was paid with points
    (points bring in no money). Tax, service charge, delivery fee and rounding
    are not sales. For one bill:

        money the guest paid = sales + tax + service + delivery fee + rounding

  * A sale counts on the day it was sold.
  * A void (batal) means it never happened: it counts nowhere, not as a sale
    and not as money, on the day it was sold.
  * A refund counts on the day the money went back, like the drawer and the
    journal: a day the owner has already closed does not change afterwards.
    When the goods did not come back their cost stays a cost.
"""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import and_, case, exists, func, literal, not_, select, union_all

from app.models import Approval, Item, JournalEntry, JournalLine, Order, OrderLine, Payment, PromoApplication


def _entry_line(event_type: str, component: str, what):
    """`what` over one component of an order's own journal entry."""
    return (
        select(what)
        .select_from(JournalEntry)
        .join(JournalLine, JournalLine.entry_id == JournalEntry.id)
        .where(JournalEntry.source_type == "order", JournalEntry.source_id == Order.id,
               JournalEntry.event_type == event_type, JournalLine.memo == component)
        .correlate(Order)
    )


def order_sales():
    """One bill's sales, from its own columns. Never re-derived from today's
    tax or service settings, so changing a rate does not change old days."""
    # With prices that already contain tax, a taxed service charge carries its
    # own tax, which also sits in `tax_total`. Only then is the part without tax
    # needed, and the sale's own journal entry holds it.
    goods = Order.subtotal - Order.discount_total - Order.promo_total - Order.voucher_total
    tax_inside = Order.total == goods + Order.service_charge + Order.delivery_fee + Order.rounding
    service = case(
        (and_(Order.service_charge > 0, Order.tax_total > 0, tax_inside),
         func.coalesce(_entry_line("OrderCompleted", "service_charge", func.sum(JournalLine.debit)).scalar_subquery(),
                       Order.service_charge)),
        else_=Order.service_charge,
    )
    # Points can only be spent by a known customer, so other bills skip the lookup.
    points = case(
        (Order.customer_id.is_not(None), func.coalesce(
            select(func.sum(Payment.amount))
            .where(Payment.order_id == Order.id, Payment.method == "points", Payment.amount > 0)
            .correlate(Order).scalar_subquery(), 0)),
        else_=0,
    )
    return Order.total - Order.tax_total - service - Order.delivery_fee - Order.rounding - points


_VOIDED = Order.status == "voided"


def _sold(*columns, since: datetime, until: datetime):
    return select(*columns).where(Order.status != "open", Order.sold_at >= since, Order.sold_at < until)


def _refunded(*columns, since: datetime, until: datetime):
    return select(*columns).select_from(Approval).join(Order, Order.id == Approval.order_id).where(
        Approval.action == "refund", Order.status == "refunded", Approval.created_at >= since, Approval.created_at < until)


def sales_events(since: datetime, until: datetime):
    """What moved sales inside [since, until), as (at, amount): one row per bill
    sold (0 once voided) and one, below zero, per bill refunded."""
    amount = order_sales()
    return union_all(
        _sold(Order.sold_at.label("at"), case((_VOIDED, 0), else_=amount).label("amount"), since=since, until=until),
        _refunded(Approval.created_at, -amount, since=since, until=until),
    ).subquery("sales_events")


def refunds(since: datetime, until: datetime):
    """(refunded_at, sold_at, amount) of every bill whose money went back."""
    return _refunded(Approval.created_at, Order.sold_at, order_sales(), since=since, until=until)


def sales_lines(since: datetime, until: datetime):
    """The same events per item line. A reduction on one item stays on that
    item; one on the whole bill is spread over its items by their price, so the
    items always add up to the sales."""
    promo = case(
        (Order.promo_total > 0, func.coalesce(
            select(func.sum(PromoApplication.amount))
            .where(PromoApplication.order_id == Order.id, PromoApplication.order_line_id == OrderLine.id)
            .correlate(Order, OrderLine).scalar_subquery(), 0)),
        else_=0,
    )
    # The refund's own entry says whether the goods came back. Demo refunds
    # written without books always put them back.
    kept = and_(
        exists().where(JournalEntry.source_type == "order", JournalEntry.source_id == Order.id,
                       JournalEntry.event_type == "OrderRefunded").correlate(Order),
        not_(_entry_line("OrderRefunded", "cogs_reversal", literal(1)).exists()),
    )
    amount = order_sales()

    def per_line(at, sign, goods):
        return (
            at.label("at"), sign.label("sign"), goods.label("goods"), amount.label("bill"),
            (OrderLine.line_total - promo).label("price"),
            OrderLine.id.label("line_id"), OrderLine.order_id, OrderLine.item_id, OrderLine.quantity,
            OrderLine.unit_cost_at_sale.label("unit_cost"),
        )

    of_bill = and_(OrderLine.order_id == Order.id, OrderLine.quantity > 0)
    once = case((_VOIDED, 0), else_=1)
    rows = union_all(
        _sold(*per_line(Order.sold_at, once, once), since=since, until=until).join(OrderLine, of_bill),
        _refunded(*per_line(Approval.created_at, literal(-1), case((kept, 0), else_=-1)), since=since, until=until)
        .join(OrderLine, of_bill),
    ).subquery("bill_lines").c
    whole = func.sum(rows.price).over(partition_by=(rows.order_id, rows.sign))
    return (
        select(
            rows.line_id, rows.item_id, rows.at, (rows.quantity * rows.sign).label("quantity"),
            case((whole == 0, 0), else_=rows.sign * rows.bill * rows.price / func.nullif(whole, 0)).label("amount"),
            (rows.quantity * rows.goods * func.coalesce(rows.unit_cost, Item.cost_price)).label("cost"),
            and_(rows.unit_cost.is_(None), rows.sign == 1).label("cost_guessed"),
        )
        .join(Item, Item.id == rows.item_id)
        .subquery("sales_lines")
    )
