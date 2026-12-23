from types import SimpleNamespace

from app.ai.refusal import capability_menu, refusal_reply


def test_cashier_void_requests_point_to_the_requester_without_claiming_a_ranking():
    for lang, question, section, field in [
        ("id", "kasir mana yang paling banyak batal?", "Keuangan › Otorisasi manajer", "diminta"),
        ("en", "which cashier had the most voids?", "Finances > Manager overrides", "requested by"),
    ]:
        biz = SimpleNamespace(language_preference=lang)
        reply = refusal_reply(biz, question)
        assert section in reply and field in reply and capability_menu(lang) in reply
        assert not any(c.isdigit() for c in reply)
        assert section not in refusal_reply(biz, "forecast?")
