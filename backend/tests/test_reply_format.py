"""Unit tests for WhatsApp markup polish, reply_format helpers, and LeadContract safety (U5)."""
from __future__ import annotations

from app.whatsapp.markup import to_whatsapp


def test_markup_fixes_negative_rupiah_nbsp_quote_markers_and_fence_tags():
    assert to_whatsapp("Selisih *Rp -25.000* kemarin") == "Selisih *-Rp 25.000* kemarin"
    assert to_whatsapp("Naik (+Rp\u00a0863.000)") == "Naik (+Rp\u00a0863.000)"
    assert to_whatsapp("Naik (+Rp\u00a0863.000)", lang="en") == "Naik (+Rp\u00a0863,000)"
    assert to_whatsapp("Selisih *Rp\u00a0-25.000*") == "Selisih *-Rp\u00a025.000*"
    assert to_whatsapp("```text\nOmzet   Rp 100\n```") == "```Omzet   Rp 100```"
    assert to_whatsapp("```markdown\nA\nB\n```") == "```A\nB```"
    out = to_whatsapp("Intro 🧾\n\n> ⚠️ Peringatan penting")
    assert "⚠️" in out and "🧾" in out
