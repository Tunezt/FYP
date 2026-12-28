"""Food that was served and that the books did not hold.

What the kitchen was sent is always paid (services/orders.py): the guest has
eaten it. When the books hold less of an ingredient than that took, they go to
nothing and not below, and the owner reads what was missing: a delivery that was
not entered, a count that was wrong, or stock that went another way.

A warning of its own, not a low stock one: those are about what may run out, and
services/velocity.py closes and replaces them by itself. This one is about a sale
that is over, so it stays until the owner has seen it. It is written with the
payment, in the same transaction, so a payment sent twice says it once.
"""
from __future__ import annotations

from decimal import Decimal

from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Alert, Business, Item, Order
from app.services.service_numbers import service_label

METRIC = "served_short"      # the page and its label go by this; the type is one that every version knows


def _amount(quantity: Decimal, en: bool) -> str:
    text = f"{Decimal(quantity).normalize():f}"
    return text if en else text.replace(".", ",")


async def tell_the_owner(session: AsyncSession, order: Order, missing: list[tuple[Item, Decimal]]) -> Alert:
    """One warning for the whole payment. Red: at nothing left, every dish with it now reads Habis."""
    business = await session.get(Business, order.business_id)
    en = business is not None and business.language_preference == "en"
    missing = sorted(missing, key=lambda m: m[0].name)
    what = ", ".join(f"{item.name} {'short by' if en else 'kurang'} {_amount(n, en)} {item.unit}" for item, n in missing)
    number = service_label(order)
    message = (
        f"Order {number} is paid, but the stock did not cover it: {what}. The stock now says 0. Count it, or enter the delivery that is missing."
        if en else
        f"Pesanan {number} sudah dibayar, tapi stoknya tidak cukup: {what}. Stoknya sekarang 0. Hitung ulang, atau catat barang masuk yang belum dicatat."
    )
    alert = Alert(
        business_id=order.business_id, type="anomaly", metric=METRIC, severity="high", message=message,
        related_item_id=missing[0][0].id if len(missing) == 1 else None,
        # No `rule_key`: the night counts those, and holds its own findings back when there are many.
        details={"order_id": str(order.id), "missing": [{"item_id": str(i.id), "name": i.name, "quantity": str(n), "unit": i.unit} for i, n in missing]},
    )
    session.add(alert)
    await session.flush()
    return alert
