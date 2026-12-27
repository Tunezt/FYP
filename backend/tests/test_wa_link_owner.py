"""Who may link the assistant's WhatsApp (siap-wa2, review finding 4). Every cafe shares one
gateway, so only the cafes named in WHATSAPP_LINK_BUSINESS_IDS get a code or may drop the link."""
import logging

import pytest

from app.core.config import get_settings
from app.core.security import create_token
from app.whatsapp import watch
from tests.test_wa_down import cafe, gateway, session_factory, web  # noqa: F401  (fixtures)

CODE = {"state": "needs_link", "pairing_code": "ABCD-1234", "pairing_code_at": "2026-12-27T10:00:00.000Z"}


def _owner(biz):
    return {"Authorization": f"Bearer {create_token(business_id=str(biz.id), scope='owner')}"}


def _name(monkeypatch, value):
    monkeypatch.setattr(get_settings(), "whatsapp_link_business_ids", value)


async def test_the_owner_of_another_cafe_cannot_touch_the_link(web, gateway, cafe, monkeypatch):  # noqa: F811
    _name(monkeypatch, "3f1c7a52-0000-4000-8000-000000000001, 628111000111")
    gateway.state = "needs_link"

    async def with_code():
        return {**watch._NOTHING, **CODE, "since": gateway.since}

    monkeypatch.setattr(watch, "_ask", with_code)
    seen = (await web.get("/api/whatsapp/status", headers=_owner(cafe))).json()
    assert seen["can_link"] is False and seen["link_setting"] is None
    assert seen["state"] == "down" and seen["pairing_code"] is None and seen["pairing_code_at"] is None
    for body in ({}, {"force": True}):
        r = await web.post("/api/whatsapp/pair", headers=_owner(cafe), json=body)
        assert r.status_code == 403 and "ABCD" not in r.text
    assert "POST /pair" not in gateway.asked


@pytest.mark.parametrize("named", ["id", "phone", "local phone"])
async def test_the_named_cafe_gets_the_code(web, gateway, cafe, monkeypatch, named):  # noqa: F811
    _name(monkeypatch, {"id": f" {cafe.id} ,", "phone": f"628111000111,+{cafe.owner_phone}", "local phone": "0" + cafe.owner_phone[2:]}[named])
    gateway.state = "needs_link"
    seen = (await web.get("/api/whatsapp/status", headers=_owner(cafe))).json()
    assert seen["can_link"] is True and seen["state"] == "needs_link" and seen["link_setting"] is None
    r = await web.post("/api/whatsapp/pair", headers=_owner(cafe), json={})
    assert r.status_code == 200 and r.json()["pairing_code"] == "ABCD-1234" and r.json()["can_link"] is True


@pytest.mark.parametrize("empty", ["", " , "])
async def test_without_the_setting_nobody_links_and_it_is_named(web, gateway, cafe, monkeypatch, caplog, empty):  # noqa: F811
    _name(monkeypatch, empty)
    gateway.state = "needs_link"
    seen = (await web.get("/api/whatsapp/status", headers=_owner(cafe))).json()
    assert seen["can_link"] is False and seen["link_setting"] == "WHATSAPP_LINK_BUSINESS_IDS"
    with caplog.at_level(logging.WARNING):
        r = await web.post("/api/whatsapp/pair", headers=_owner(cafe), json={"force": True})
    assert r.status_code == 403 and "WHATSAPP_LINK_BUSINESS_IDS" in r.json()["detail"]
    assert "WHATSAPP_LINK_BUSINESS_IDS" in caplog.text
    assert "POST /pair" not in gateway.asked


async def test_the_server_says_at_the_start_that_the_setting_is_missing(gateway, monkeypatch, caplog):  # noqa: F811
    for value, said in (("", True), ("628111000111", False)):
        _name(monkeypatch, value)
        caplog.clear()
        with caplog.at_level(logging.WARNING):
            task = watch.start()
        task.cancel()
        assert ("WHATSAPP_LINK_BUSINESS_IDS" in caplog.text) is said


async def test_a_working_link_is_never_dropped_by_force(web, gateway, cafe, monkeypatch):  # noqa: F811
    _name(monkeypatch, str(cafe.id))
    gateway.state = "connected"      # a gateway that would obey: the server itself must not ask
    r = await web.post("/api/whatsapp/pair", headers=_owner(cafe), json={"force": True})
    assert r.status_code == 409 and "tersambung" in r.json()["detail"]
    assert "POST /pair" not in gateway.asked
    gateway.dead = True              # unknown is not "broken": nothing is dropped blindly
    r = await web.post("/api/whatsapp/pair", headers=_owner(cafe), json={"force": True})
    assert r.status_code == 503 and "POST /pair" not in gateway.asked
    gateway.dead, gateway.state = False, "reconnecting"
    r = await web.post("/api/whatsapp/pair", headers=_owner(cafe), json={"force": True})
    assert r.status_code == 200 and r.json()["pairing_code"] == "ABCD-1234"
