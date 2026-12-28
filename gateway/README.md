# Poernama WhatsApp gateway

Links the bot's WhatsApp number as a *linked device* (WhatsApp Web, through the open-source
[Baileys](https://github.com/WhiskeySockets/Baileys) library) and bridges it to the backend, while
Meta's Cloud API is blocked on business verification. **Unofficial: WhatsApp can ban a number that
uses it.** The backend only uses it with `WHATSAPP_PROVIDER=gateway`; Meta stays the default.

```
phone -> WhatsApp -> gateway --POST /webhooks/gateway (X-Gateway-Token)--> backend
backend --POST <gateway>/send {to, text} (Bearer token)--> gateway -> WhatsApp -> phone
```

Photos and Excel files travel inside the webhook (base64, up to 15 MB). Templates do not exist
here, so the nightly alert and login codes arrive as plain text.

## Railway service

| Setting | Value |
|---|---|
| Root Directory | `/gateway` |
| Watch Paths | `/gateway/**` (backend pushes then don't restart the WhatsApp link) |
| Volume | mounted at `/data` (the linked session lives in `/data/auth`) |
| Public domain | port `8080` |

Variables:

| Gateway | Backend |
|---|---|
| `PORT=8080` | `WHATSAPP_PROVIDER=gateway` |
| `WA_NUMBER=6281234567890` | `WHATSAPP_GATEWAY_URL=https://<gateway domain>` |
| `BACKEND_WEBHOOK_URL=https://<backend>/webhooks/gateway` | `WHATSAPP_GATEWAY_TOKEN=<same token>` |
| `GATEWAY_TOKEN=<64 random characters>` | `WHATSAPP_LINK_BUSINESS_IDS=<owner phone or business id>`: who may link the number again from the dashboard. Empty = nobody |

## Linking the number

1. Deploy. The log prints `PAIRING CODE for 62…: ABCD-EFGH`.
2. On the bot's phone: WhatsApp > Linked devices > Link a device > *Link with phone number
   instead* > type the code. It expires quickly; ask for a new one in the dashboard
   (Pengaturan > WhatsApp asisten), or restart the deployment.
3. The log prints `WhatsApp connected as …`. The link survives restarts and updates (volume).

## When the link breaks

| `state` | What happened | What the gateway does | Who acts |
|---|---|---|---|
| `reconnecting` | network, WhatsApp restarting, refused (also HTTP), retired version, dead line | tries for ever, 3 s to 60 s apart, reading the current version each time | nobody |
| `replaced` | another program uses the same session (e.g. a second copy of this service) | tries again after 30 s, doubling to 10 minutes | stop the other copy |
| `blocked` | WhatsApp blocks the number | tries again after 5 minutes, doubling to an hour | open WhatsApp on the bot's phone and read what it says |
| `needs_link` | logged out: unlinked on the phone, or the phone was not opened for over 14 days | asks three times, then keeps the old session in `/data/auth.old` (`.old-2`, … when there is one already) and waits. Let in and logged out at once, again and again: slower each time, eight times in about half an hour, then the same | link the number again |
| `needs_link` | the saved session cannot be read and there is no good copy | keeps the whole folder in `/data/auth.old`, says so in the log, asks for a code | link the number again |

The process never ends itself: Railway stops restarting a service after 10 crashes. The session
file is written in one step, with a copy of the last one that worked (`creds.good.json`).
Messages sent while the gateway was away (up to a day) are still read; while the backend is away
they wait up to 10 minutes.

## Checks

`npm test` (about a minute): message handling, every way the link can break, and the whole program
against a fake WhatsApp server on this computer (`fake/`).

- `GET /health` (public): `{"ok":true,"connected":true|false,"state":"…"}`
- `GET /status` (token): since when, last close code, the pairing code if one is waiting
- `POST /pair {force?}` (token): a new pairing code. Refused while connected, and while a saved
  session may still work unless `force` is true.

## Back to Meta

Set `WHATSAPP_PROVIDER=cloud` on the backend (the gateway route then answers 404) and remove
this service.
