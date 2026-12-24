# Changes since the report

From `0c1ba02` (10 December 2026, the version described in the report) to `2dff85f` (24 December 2026): 187 commits, 241 files, about 32,000 lines added and 7,500 removed. The commit after that only adds this file and changes a sample password in one test. There are no database migrations, and the printer bridge, WhatsApp gateway and scripts are unchanged.

## Screens

- **All screens:** redesigned in one style, with a photo for each dish. Status colours now mean the same thing everywhere: solid red for danger, pale red for medium, teal for safe, grey for information.
- **Guest menu and digital receipt:** new menu, item sheet, cart and order status pages. Guests see the same tax line as on the receipt, takeaway guests see when the order is ready, and paid orders link to the receipt.
- **Till:** rebuilt for a tablet, with the order always in view on wide screens. Totals come only from the server, a second tap cannot pay or send twice, and an unfinished order survives a reload.
- **Kitchen display:** three lanes (new, preparing, ready), larger text, clear cancellation notices, and a header that fits a phone.
- **Owner dashboard:** new layout in light and dark, clearer charts, stock and alert lists, and save buttons that say when saving failed.
- **Sign-in, loading, empty and error pages:** redesigned, with plain messages in Indonesian and English.

## Server

- **Payments:** the till can ask whether a payment arrived after the connection dropped (`GET /pos/orders/by-ref/{client_ref}`).
- **Staff:** a deactivated staff member can be activated again (`POST /staff/{staff_id}/activate`).
- **Guest orders:** responses now include the tax details, the ordering round of each item, the receipt code, and whether a cancelled order had been paid.
- **Item counts:** transaction lists count items sold, not lines.
- **Kitchen:** sales entered later from paper no longer appear on the kitchen display.
- **WhatsApp assistant:** answers on sales, profit, stock, recipes, suppliers, shifts, customers and promos use fixed layouts (`backend/app/ai/reply_format/`), and replies follow the owner's language.
- **Alerts, summaries and sign-in codes:** clearer wording and number formats. English businesses get English sign-in codes.
- **Excel import:** errors report the number of problems and the rows affected.

## Tests

| Check | Code tested | Result |
|---|---|---|
| Frontend unit tests, type check, production build | `2dff85f` | 24 of 24 passed; both checks passed |
| `backend/tests/test_backup.py` | Final commit | 28 of 28 passed, with `PG_BIN_DIR` set to the Postgres 16 tools |
| Full backend suite | `a310ad1` | 1,218 of 1,219 passed |

- The one failure was `test_recipe_cost_shift_customer_and_promo`. Recipe ingredients saved at the same moment can come back in either order. The costs are correct, and the cause was there before these changes.
- The full backend suite was not run again after `a310ad1`. No server code has changed since then.
- Screens were checked in a browser on a laptop, mostly with simulated data and simulated failures.

**Not tested:** the live site, a real tablet, phone or printer, real WhatsApp messages, and the accuracy of the AI answers after these changes.
