"""Who may link the assistant's WhatsApp (siap-wa2, review finding 4). Every cafe shares one
gateway, so only the cafes named in WHATSAPP_LINK_BUSINESS_IDS get a code or may drop the link."""
import logging
import uuid

import pytest

from app.core.config import get_settings
from app.core.security import create_token
from app.models import Business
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


@pytest.mark.parametrize("written", ["{ID}", "{bare}", "'{id}'", '"{id}"', "628111000111; {id}", "628111000111 {id}", "628111000111\n+{phone}", "+62 {spaced}", "{local};628111000111", "628111000111 {phone}", '"{phone}"'])
async def test_the_setting_may_be_written_in_many_ways(web, gateway, cafe, monkeypatch, written):  # noqa: F811
    phone = cafe.owner_phone
    _name(monkeypatch, written.format(
        ID=str(cafe.id).upper(), bare=cafe.id.hex, id=cafe.id, phone=phone, spaced=f"{phone[2:5]}-{phone[5:9]}-{phone[9:]}", local=f"0{phone[2:5]} {phone[5:9]} {phone[9:]}"))
    seen = (await web.get("/api/whatsapp/status", headers=_owner(cafe))).json()
    assert seen["can_link"] is True and seen["link_setting_wrong"] is None


@pytest.mark.parametrize("value", ["628111000111", "3f1c7a52-0000-4000-8000-000000000001", "Kopi Poernama", "# e.g. 6281234567890"])
async def test_a_setting_that_fits_no_cafe_is_named(web, gateway, cafe, monkeypatch, caplog, value):  # noqa: F811
    _name(monkeypatch, value)
    seen = (await web.get("/api/whatsapp/status", headers=_owner(cafe))).json()
    assert seen["can_link"] is False and seen["link_setting_wrong"] == "WHATSAPP_LINK_BUSINESS_IDS"
    r = await web.post("/api/whatsapp/pair", headers=_owner(cafe), json={})
    assert r.status_code == 403 and "WHATSAPP_LINK_BUSINESS_IDS" in r.json()["detail"]
    with caplog.at_level(logging.WARNING):
        await watch.check_setting()
    assert "WHATSAPP_LINK_BUSINESS_IDS" in caplog.text and "6281110001" not in caplog.text       # a phone number stays out of the log


async def test_one_wrong_entry_beside_a_right_one_is_only_logged(web, gateway, cafe, monkeypatch, caplog):  # noqa: F811
    _name(monkeypatch, f"{cafe.id}, 628111000111")
    assert (await web.get("/api/whatsapp/status", headers=_owner(cafe))).json()["link_setting_wrong"] is None
    with caplog.at_level(logging.WARNING):
        await watch.check_setting()
    assert "0111" in caplog.text


async def test_a_wrong_entry_beside_another_cafe_is_told_to_who_cannot_link(web, gateway, cafe, session_factory, monkeypatch):  # noqa: F811
    async with session_factory() as s:
        other = Business(name="Kafe Lain", owner_phone=f"62895{uuid.uuid4().int % 10**8:08d}")
        s.add(other)
        await s.commit()
    _name(monkeypatch, f"{other.id}, 628111000111")
    seen = (await web.get("/api/whatsapp/status", headers=_owner(cafe))).json()
    assert seen["can_link"] is False and seen["link_setting_wrong"] == "WHATSAPP_LINK_BUSINESS_IDS"
    r = await web.post("/api/whatsapp/pair", headers=_owner(cafe), json={})
    assert r.status_code == 403 and "WHATSAPP_LINK_BUSINESS_IDS" in r.json()["detail"] and "0111" not in r.text
    assert (await web.get("/api/whatsapp/status", headers=_owner(other))).json()["link_setting_wrong"] is None
    async with session_factory() as s:
        await s.delete(await s.get(Business, other.id))
        await s.commit()


async def test_no_start_fails_because_of_it(gateway, monkeypatch, caplog):  # noqa: F811
    async def gone():
        raise ConnectionError("no database yet")

    _name(monkeypatch, "628111000111")
    monkeypatch.setattr(watch, "_cafes", gone)
    with caplog.at_level(logging.WARNING):
        await watch.check_setting()
    task = watch.start()
    task.cancel()


def test_the_example_env_has_no_remark_where_a_value_belongs():
    from pathlib import Path

    from dotenv import dotenv_values

    values = dotenv_values(Path(__file__).resolve().parent.parent / ".env.example")
    assert not [k for k, v in values.items() if v and "#" in v]
