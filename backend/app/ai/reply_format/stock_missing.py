"""Formatter for `get_stock` when item is not found (stock-missing)."""
from __future__ import annotations

from app.ai.reply_format.core import ReplySpec, _not_found_spec, register


@register("get_stock")
def format_stock_missing(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if facts.get("found") is not False:
        return None
    return _not_found_spec(str(facts.get("query") or ""), list(facts.get("known_items") or []), "item", lang)
