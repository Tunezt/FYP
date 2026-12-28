"""Phone-width WhatsApp reply formatter package (U5).

Each answer type lives in its own small module and registers itself on import
via `@register(intent)` so individual screens can be evolved or reverted cleanly
with zero conflicts.
"""
from __future__ import annotations

import importlib
import pkgutil

from app.ai.reply_format.core import (
    MONO_MAX,
    MONO_WIDTH,
    LeadContract,
    ReplySpec,
    _cap_first,
    _dec,
    _en_in,
    _kv_line,
    _kv_table,
    _lang_code,
    _mono,
    _norm_num_token,
    _not_found_spec,
    _parse_rp_str,
    _period_label,
    _period_short,
    _rank_closest_names,
    _t,
    _trim,
    build_reply_spec,
    collect_allowed_numbers,
    fmt_date,
    fmt_int,
    fmt_num,
    fmt_pct,
    fmt_qty,
    fmt_rp,
    glue_rp,
    register,
    whole_rp,
)

for _mod in sorted(pkgutil.iter_modules(__path__), key=lambda m: m.name):
    if _mod.name != "core" and not _mod.name.startswith("_"):
        importlib.import_module(f"{__name__}.{_mod.name}")

__all__ = [
    "MONO_MAX",
    "MONO_WIDTH",
    "LeadContract",
    "ReplySpec",
    "build_reply_spec",
    "collect_allowed_numbers",
    "fmt_date",
    "fmt_int",
    "fmt_num",
    "fmt_pct",
    "fmt_qty",
    "fmt_rp",
    "glue_rp",
    "register",
]
