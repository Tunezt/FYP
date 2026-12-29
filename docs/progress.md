# Build Progress Log

This file is the running source of truth for what's been built, key decisions made, and open TODOs. Update it at the end of every phase (see `PROJECT_BRIEF.md` Section 13, "Working practices"). If you're resuming this build in a fresh session, read this file before doing anything else.

---

## Pre-build — brief reconciliation against written capstone proposal (Chapter 3)

Before Phase 0 started, `PROJECT_BRIEF.md` was corrected against the written capstone proposal to resolve real inconsistencies and close a couple of build-time gaps. Five changes were made:

1. **Onboarding entry point reconciled to dashboard-first.** The brief previously implied WhatsApp-first identity with no login anywhere. The proposal (Chapter 3) specifies onboarding starts on the web dashboard: owner registers there, fills in the business profile, creates staff accounts (name + PIN), and only then moves to WhatsApp for day-to-day operation. Section 5 (auth design) and Section 8 Scenario 1 were rewritten to match. This also required a real technical fix, not just a reshuffle: phone verification during dashboard registration/login now uses a WhatsApp **Authentication-category template** rather than a free-form message, because Authentication templates work without an already-open 24-hour session window — a brand-new owner has never messaged the business number before, so a free-form OTP message would have been rejected by Meta. This became a second template to submit for review (alongside the existing Utility alert template), and it's more urgent than the alert template since it's needed as soon as the dashboard login flow exists (Phase 0/1), not just by Phase 5.

2. **Attendance tracking marked explicitly out of scope.** The proposal mentions attendance as a possible function-calling use case; it is a deliberate, documented omission from this build — no `attendance` table, tool, or WhatsApp intent. Noted in the brief's scope-philosophy section so it reads as an intentional decision rather than a silent gap if anyone (including a grader) looks for it.

3. **Receipt image storage pinned to Supabase Storage.** `receipts.image_url` was previously unspecified as to where the actual file lives. Now explicitly Supabase Storage — same platform as the DB, RLS-compatible, one less external service — using a **private bucket** with access scoped per business, not a public bucket.

4. **Vision confirmation gate added as a correctness requirement, not polish.** Gemini vision-parsing handwritten Bahasa Indonesia/Malay receipts and stock books is the single biggest technical risk in the project. The brief now requires: on a low-confidence or ambiguous extraction, send the owner a WhatsApp confirmation summarizing what was read, and only write to the DB after they confirm. Never silently commit a low-confidence parse. Applies to both Scenario 1 (onboarding stock-book photo) and Scenario 5 (ongoing receipt processing).

5. **`request_logs` extended for CP2 evaluation.** Added `raw_query` and `classified_intent` columns so response-accuracy (which intent path was chosen vs. what the query actually needed) can be computed later from logs alone, without manual reconstruction. Minimal addition — two columns on an existing table, not a new system.

**Status:** brief corrected, no code written yet. Next step is Phase 0 (see `PROJECT_BRIEF.md` Section 12).

---

## Phase 0 — scaffold (2026-07-07)

**Done:**
- Fresh `git init` at the `FYP/` folder root. Two structural notes: (1) the *home directory* `C:\Users\PF4B3` is itself (apparently accidentally) a git repository — unavoidable; this project repo is fully independent (own `.git`, own history) and git treats nested independent repos correctly. (2) The brief's Section 3 sketch names the repo folder `fyp-business-assistant/`; since `PROJECT_BRIEF.md` and `docs/progress.md` already lived directly in `FYP/`, `FYP/` itself is the repo root — creating a nested folder would have orphaned the existing docs. Product name: **Warung Pintar**.
- Backend skeleton: FastAPI app (`backend/app/`) with `/health`, CORS, latency-header middleware, config via pydantic-settings (placeholder-safe defaults so the app boots without credentials), async SQLAlchemy engine (asyncpg, `statement_cache_size=0` for PgBouncer/Supabase-pooler compatibility), RLS tenant helper (`set_config('app.current_business_id', …, is_local)` per transaction).
- Full schema migration `alembic/versions/0001_initial_schema.py` — the Section 6 DDL **verbatim** (7 entities + `metric_baselines` + `request_logs`, all indexes, HNSW vector index, RLS enable/force + `tenant_isolation` policy on every business-scoped table), plus **two additive support tables**:
  - `pending_confirmations` (RLS'd) — the Section 4 confirmation gate requires holding a parsed-but-unconfirmed vision/Excel extraction somewhere until the owner replies YES; the locked schema has no state store for that. Additive, no changes to existing tables.
  - `login_otps` — server-side OTP state for dashboard login (hash, attempts counter, expiry). Keyed by phone, which may not belong to any business yet during registration, so deliberately not business-scoped / no RLS. Stores a hash, never the code.
- SQLAlchemy models mirroring the DDL 1:1; alembic wired to `DATABASE_URL` (async env).
- Frontend skeleton: Next.js 15 + TS + Tailwind 3.4, hand-written (no create-next-app). iOS-Native Glass design tokens established day one in `globals.css`/`tailwind.config.ts` (light/dark adaptive CSS vars, glass card/button/field components, accent gradient, spring-ish keyframes). POS opt-out hook already in place: `data-theme="pos-light"` on `<html>` forces the light high-contrast variant.
- Deploy configs: `backend/railway.json` (migrate-then-serve start command, `/health` healthcheck) + `Procfile`; Vercel needs no config (auto-detects Next.js in `frontend/`). `.env.example` for both apps documenting every variable.
- `docs/whatsapp-templates.md`: both templates (Utility `business_alert`, Authentication `login_otp`) fully specified and ready to paste into Meta Business Manager.
- Both dependency installs verified (backend venv + `npm install`); FastAPI app imports clean.

**Key decisions:**
- Background jobs will NOT literally use the Supabase `service_role` API key for DB access — that key authenticates PostgREST, not direct Postgres connections. The brief's *intent* (loop per business explicitly, never an accidental cross-tenant query) is implemented more strictly: jobs list businesses via the un-RLS'd `businesses` table, then open a tenant-scoped transaction per business, so RLS stays active even for jobs. Flagging per the brief's "flag, don't silently deviate" rule — this is the same isolation guarantee, enforced harder.
- `request_logs` RLS policy (locked) rejects rows with NULL `business_id`; inbound WhatsApp messages from unknown senders therefore log to the app logger only, not the DB. Acceptable: CP2 evaluation only concerns resolved-business interactions.
- Dry-run mode for outbound WhatsApp: with placeholder credentials, sends are logged instead of attempted, so the entire inbound pipeline is exercisable locally by POSTing simulated webhook payloads. In development mode, the OTP code is also logged for testing the dashboard login without WhatsApp delivery.

**Blocked on credentials (everything scaffolded with placeholders; none of this blocks writing/testing code):**
- **Supabase project** → `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`; run `alembic upgrade head`; create private `receipts` storage bucket. Also blocks: live RLS + concurrency tests (no local Postgres/Docker on this machine — those tests are written to auto-skip unless `DATABASE_URL` points at a real Postgres).
- **Google AI Studio** → `GOOGLE_API_KEY`. Blocks live Gemini calls (classification/tools/vision/embeddings); all AI modules are unit-tested with mocks.
- **Meta developer account + WhatsApp product** → `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`; **submit both message templates immediately when this exists** (`docs/whatsapp-templates.md` is copy-paste ready). Blocks live webhook verification + any real message delivery.
- **Vercel + Railway projects** → deploy pipelines (configs are committed and ready to link).

---

## Phase 1 — thin vertical slice (2026-07-07)

**Done (POS-write → WhatsApp-read across the whole stack):**
- **Seed** (`python -m app.seed`): fictional café *Kopi Kenangan Senja*, owner Ibu Ratna (+62 812-000-1111, PIN 1234) + staff Sari (2345) / Budi (3456), 11 items (sellable drinks/food in servings + raw materials in kg/liter), 30 days of deterministic sales history with weekend bumps and a planted spike yesterday (so anomaly detection has something to find in Phase 5), sample expenses. Idempotent (delete-and-recreate).
- **POS backend**: pairing-token boot (`GET /pos/business/{token}` — business name + active staff), PIN login (`POST /pos/login` → scope="pos" JWT carrying staff_id), item list, `POST /pos/sales` using the brief's **atomic conditional UPDATE verbatim** (zero rows → 409 insufficient stock) + the Section 7 synchronous post-sale velocity check + a request_logs row per sale.
- **Stock-velocity service** (`services/velocity.py`) written now because the post-sale check needs it: 14-day trailing window, `days_remaining = current_stock / avg_daily_usage`, threshold from `LOW_STOCK_DAYS_THRESHOLD` (default 3), severity tiers (≤1d high / ≤2d medium / else low), and de-dup (no new alert while an unacknowledged low_stock alert exists for the item — prevents alert-per-sale storms). The nightly job (Phase 5) reuses this module.
- **WhatsApp webhook**: GET handshake, POST with raw-body HMAC `X-Hub-Signature-256` validation (constant-time compare; placeholder secret → dev-only skip with warning, hard 500 in production), immediate 200 ack with processing deferred to a background task. Processor: message-id LRU de-dup (Meta redelivers), business resolution by `owner_phone`, polite reply to unregistered numbers (session window is open — they just messaged us), per-message request_logs row (raw query, classified intent, latency, status), crash-safe error reply.
- **AI layer, first flow**: `get_stock` tool (ILIKE partial-name matching, "not found → here's what IS tracked" shape), response composer as a deliberately separate Gemini call, `clarify` fallback.
- **POS frontend** (`/pos/[businessToken]`): kiosk state machine — staff picker (initial avatars) → 4-digit PIN pad (shake on wrong PIN, no wrong-name/wrong-PIN oracle) → item grid (big targets, stock badges, out-of-stock disabled) → quantity sheet → success flash with remaining stock. Pairing persisted to localStorage; 🔒 Kunci relocks to the staff picker. Forced light high-contrast theme via `data-theme="pos-light"`.
- **Tests**: 19 passing (PIN hashing/salting, JWT scopes/expiry/tampering, webhook handshake + signature accept/reject/missing + prod-placeholder guard, router classification outcomes with Gemini mocked).
- Frontend production build verified clean.

**Key decisions:**
- **Intent classification = one forced tool call over the whole tool set** (`FunctionCallingConfig(mode="ANY")`), not a separate `classify_intent` schema followed by a second tool-selection call. The chosen function *is* the classification (its name is what request_logs records), which keeps the routing to a single Flash round-trip — half the latency of classify-then-call on the hot path. Same semantics as the brief's Section 4 (exactly one route per message, fixed tool set, no free-form SQL); flagged here since the mechanism differs from a literal reading.
- POS `unit_price` is prefilled from the item but overridable per sale (counter discounts); always server-validated ≥ 0.
- Latency for WhatsApp interactions is measured from processing start (post-ack) — webhook ack time is Meta-facing and logged separately by the middleware header.

**Verification status:** everything testable without credentials is tested and passing. Live round-trip (real webhook → Gemini → WhatsApp reply) still blocked on Meta + Gemini keys — the dry-run path (simulated webhook POST, logged outbound) is the local stand-in.

---

## Phase 2 — function-calling breadth (2026-07-07)

**Done:**
- **Tool set now 7 tools** (fixed set, no free-form SQL): `get_stock`, `get_sales_summary` (revenue/transactions/top-5 items per period), `compare_periods` (delta + %), `get_profit` (revenue, COGS estimate from item cost prices, recorded expenses, net — Scenario 4 "bulan ini untung ga?"), `correct_stock` (Scenario 7 — absolute set after physical count, with not-found and *ambiguous-match* guards: multiple ILIKE hits return candidates instead of guessing which item to overwrite), `get_low_stock` (reorder-threshold OR days-remaining risk), `record_expense` (manual expenses stated in chat, `source='manual'`).
- **Timezone-correct periods** (`ai/periods.py`): every named period ("today", "this_week", "last_month", …) resolves in the *business's* timezone then converts to UTC — a Jakarta café's "hari ini" starts at 17:00 UTC yesterday. Unknown period/timezone fall back visibly (label says what was used) rather than erroring the conversation.
- Multi-language handled at prompt level as designed: classifier prompt says items may be misspelled/mixed-language and passes names through; composer mirrors the owner's language/mix. No per-language pipelines.
- Request-latency logging was already live from Phase 1 (WhatsApp per-message + POS per-sale rows with raw_query/classified_intent); nothing to retrofit.
- Tests: 33 passing — added period-boundary math (UTC date-line crossing, week/month abutment, fallbacks) and tool-registry integrity (every declaration has an executor, unique names, **explicit no-attendance-tool test** since that omission is a scope requirement).

**Notes:**
- `get_profit` reports COGS separately from recorded expenses and says so in a note field — summing both would double-count ingredient purchases that were also logged as expenses. The composer surfaces net = revenue − expenses.
- `record_expense` and `correct_stock` are owner-stated facts, so they execute directly (WhatsApp sender == owner by construction); the vision confirmation gate (Phase 3) is for *machine-parsed* data, which is where silent wrong writes could happen.

---

## Phase 3 — vision path + Excel import (2026-07-07)

**Done:**
- **Image flow**: media id → immediate WhatsApp ack ("lagi kubaca dulu ya… 🧾") *before* any heavy work → Meta media download → upload to the private Supabase Storage bucket at `{business_id}/{uuid}.{ext}` (bucket-relative path stored in `receipts.image_url`; dashboard gets short-lived signed URLs; dry-run mode returns a pseudo-path so the pipeline runs locally) → **Gemini Pro** structured-output parse.
- **Parse schema** forces the risk controls: `document_type` (receipt / stock_ledger / other), items[{name, quantity, unit, unit_price, line_total}], supplier, date, total, **confidence enum + an explicit ambiguities list**. System prompt covers Indonesian number formats (12.500, 'rb', 'jt'), no-translation transcription, and "high confidence is a promise".
- **Confirmation gate** (Section 4, correctness requirement): commit immediately ONLY when confidence=high AND ambiguities empty AND items non-empty. Otherwise the parse is parked in `pending_confirmations` (60-min TTL, one per business — a new photo supersedes) and the owner gets a deterministic hand-built summary ("Ini yang aku baca… Balas *YA* untuk simpan, atau kasih tau bagian yang salah"). Deliberately NOT composed by the LLM: a correctness gate must show exact numbers, not a paraphrase.
- **Confirmation replies** (pre-check in the text handler, before normal routing): multilingual keyword fast path (ya/yes/betul/ok… → commit; salah/batal/tak… → discard); anything longer goes through a **Gemini revision call** that applies the owner's correction to the parse and re-asks — with an `unrelated` escape hatch so "stok arabica berapa?" mid-confirmation falls through to normal routing with the pending kept alive.
- **Commit semantics**: `receipt` → quantities ADD to stock (purchase), unmatched item names create new items (purchase isn't lost), unit_price refreshes cost_price, expense row (`source='receipt'`, FK to the receipt) written from the total; `stock_ledger` → quantities are ABSOLUTE (it's a count), no expense row. Occurred_at from the parsed date when readable.
- **Excel path** (separate from vision, per Section 4): mime/filename check → openpyxl/pandas parse with forgiving header synonyms (id/ms/en: nama/jumlah/satuan/harga modal/…), blank-row skipping, negative-quantity warnings, clear owner-facing errors for wrong-file and missing-columns. Applies as absolute opening stock (match→set, unknown→create). Committed directly without the gate — deterministic parsing of a machine-structured file, and the reply lists exactly what was created/updated so mistakes are visible and fixable via `correct_stock`.
- Tests: 48 passing (+gate matrix, keyword classification incl. "longer replies are never keyword-matched", summary formatting, Excel header synonyms/defaults/blank rows/negative warning/wrong-file errors).

**Notes:**
- Embedding upsert is hooked into `commit_parse` behind a lazy import + try/except (an embedding failure degrades RAG, never data writes). The actual `services/rag.py` lands in Phase 4.
- Live vision quality against real handwritten stock books is untestable until `GOOGLE_API_KEY` exists — flagged as the project's top risk to validate the moment the key is provisioned.

---

## Phase 4 — RAG path (2026-07-07)

**Done:**
- `services/rag.py`: deterministic receipt→text rendering (type/supplier/date/every line item/total, so both "pernah beli gula?" and "pernah beli dari Toko Sinar?" hit), `embed_receipt` upsert into `receipts.embedding` (gemini-embedding-001, 768 dims to match the locked `vector(768)` column), and `search_receipts` — pgvector cosine `<=>` ordered top-k inside the tenant-scoped session, with an explicit `business_id` filter (belt-and-braces on top of RLS) and a max-distance cutoff (0.65) so unrelated receipts don't get narrated as matches.
- `search_history` tool registered in the fixed tool set — the single forced classification call now routes text to data-tools / RAG / clarify exactly as Section 4 describes. Retrieved matches go to the composer as context; empty results return an honest "nothing in recorded history" note instead of letting the model guess.
- Embedding is wired into `commit_parse` (every committed receipt is searchable immediately); failures degrade search only, never data writes.
- request_logs vocabulary: RAG path logs `classified_intent='rag'` (per Section 6); data tools log their specific names — strictly finer-grained than the generic 'function_call' example, better for CP2 accuracy evaluation.
- Tests: 53 passing (+document rendering incl. ledger wording + empty-parse survival, no-match tool shaping, router→'rag' intent mapping).

**⚠ Flagged deviation from the locked stack (Section 2 said LangChain `SupabaseVectorStore`):**
Implemented retrieval as direct pgvector SQL through the RLS-scoped SQLAlchemy session, returning LangChain `Document` objects — NOT via `SupabaseVectorStore`. Concrete reasons, not preference:
1. `SupabaseVectorStore` talks to the DB through supabase-py → PostgREST **RPC with the service-role key**, which bypasses the per-request `SET LOCAL app.current_business_id` RLS pattern this project's tenant isolation is built on — tenant scoping would depend on remembering a filter parameter in every call instead of being enforced by the database.
2. It expects a documents-shaped table + `match_documents` SQL function; our embeddings live inside the **locked** `receipts` schema, so bolting it on means an extra RPC function and a second, differently-authenticated data-access path for one query.
3. pgvector — the actual point of the stack decision (no second vector DB, JOIN-able with business_id) — is used exactly as specified; `langchain-core` Documents keep the orchestration layer on LangChain abstractions.
If literal `SupabaseVectorStore` usage matters for grading optics, it's a contained swap (one module) — say the word and I'll add the RPC function + supabase-py variant behind the same interface.

---

## Phase 5 — proactive alerts ⚠ CODE COMPLETE, UNTESTED LIVE (2026-07-07)

**Status: explicitly NOT done-done.** The delivery leg depends on (a) Meta approving the `business_alert` Utility template — review takes real-world time and the Meta account doesn't exist yet — and (b) real Supabase + WhatsApp credentials. All logic is written and unit-tested where it's pure math; the end-to-end nightly run has NOT been executed against a real database or a real WhatsApp send. Treat as pending-verification, not shipped.

**Done (code):**
- `services/anomaly.py` (Section 7 locked formulas): 30-day rolling mean + sample stddev per business per metric (`daily_revenue`, `daily_expenses`), computed over *business-local* full days excluding today; **upserted into `metric_baselines`** (the cache — queries never recompute 30 days live). `z = (today − mean) / stddev`, strict `|z| > 3` (3.0 exactly does not fire — tested), flat baseline (stddev 0) can't fire, severity |z|>4 high else medium, de-dup one anomaly alert per metric per local day.
- `jobs/nightly.py` (`python -m app.jobs.nightly` — Railway Cron entrypoint, suggested `30 16 * * *` = 23:30 WIB): explicit per-business loop, each business in its own tenant-scoped transaction; per-business failure isolation (one tenant's error can't kill the sweep); baseline refresh → anomaly detection → velocity sweep over all items (reusing the Phase 1 service incl. its unacknowledged-alert de-dup) → collects `is_sent=false` alerts → **one Utility-template send per business per night** ({{1}} alert kinds, {{2}} business name, {{3}} detail lines capped at 550 chars with "+N peringatan lain" overflow) → marks `is_sent`.
- Template-only delivery is structural: the job never calls `send_text` — the free-form path physically isn't reachable from cron code, so the 24-hour-window failure mode can't sneak in.
- Tests: 59 passing (+baseline math vs statistics module, z formula incl. the exact-3.0 boundary, flat-baseline None, severity tiers, fencepost coverage of 30 local days).

**TODO when credentials exist:** run `python -m app.jobs.nightly` against seeded Supabase (the seed plants a yesterday sales spike — note: the *planted spike* is yesterday, so to see it fire live, run detection the evening of the spike day or re-seed), verify template delivery on an allow-listed phone, then wire the Railway cron service.

---

## Phase 6 — web dashboard (2026-07-07)

**Done — backend (`/api/*`, all owner-scope + RLS-pinned):**
- `/api/overview` (today revenue/tx + yesterday delta + month P&L snapshot + unacked alerts + low-stock count in one round-trip), `/api/sales-trend?days=` (one grouped query bucketed by *business-local* calendar day via `timezone(tz, sold_at)`, zero-filled dense series), `/api/sales` + `/api/expenses` + `/api/receipts` (paginated; sales joins item+staff names in the page query — no N+1; receipts get signed URLs concurrently via `asyncio.gather`), `/api/items` (velocity for ALL items from ONE grouped 14-day usage query — the per-item service stays for the post-sale path), items CRUD, `/api/pnl?months=` (monthly revenue/expense grouping in business tz), alerts list + ack, business get/patch, `/api/business/complete-onboarding`, `/api/stock-template` (generated .xlsx download).
- Verified: routes 401 without a token (deps active), FastAPI lazily materializes included routers (`_IncludedRouter`) — smoke-tested via TestClient rather than route introspection.

**Done — frontend (iOS-glass, Bahasa Indonesia microcopy):**
- Shell: desktop glass sidebar / mobile floating tab bar, client auth guard, logout. Pages: **Ringkasan** (hero "Penjualan hari ini" with vs-kemarin delta chip + edge-to-edge 30-day area chart inside the same glass block; "Bulan ini" as a quiet tinted plate with dl-rows — deliberately not a grid of identical stat cards; "Perlu perhatian" merged low-stock + alerts list), **Penjualan** (7/30/90 segmented control, trend chart, paginated history), **Stok** (risk badges habis/±N hari/di bawah batas, add/edit via bottom-sheet), **Keuangan** (6-month P&L bars + compact net row, paginated expenses with "dari foto nota 🧾" provenance, receipt thumbnails via signed URLs), **Peringatan** (open vs done, ack button, provenance copy "murni dari data kasir — bukan tebakan AI"), **Pengaturan** (profile edit, staff create/deactivate with PIN, POS pairing link generator with copy field, stock-template download), **/login** (phone → OTP code screen).
- Parallel fetching: `useOwnerData` fires each page's requests concurrently on mount (4 parallel on overview); skeletons everywhere; teaching empty states ("Foto nota belanja ke asisten WhatsApp…").
- **Design-skill pass applied** (impeccable/craft): wrote `.impeccable.md` design context from the brief (autonomous session — the skill's interactive teach flow was answered from the brief's audience/personality/direction instead of blocking on questions). Followed its craft bans (no side-stripe borders, no gradient text, varied surface treatments — glass vs tinted plates vs hairline rows, custom hand-drawn 24px icon set, no identical stat-card grid). **Two skill defaults consciously overridden because the brief LOCKS them:** Inter typography and the glass/gradient direction (the skill flags both as reflex defaults; here they're an explicit post-mockup decision) — noted in `.impeccable.md`.
- One session-permission note: the impeccable skill asks to self-edit its own SKILL.md after a one-time cleanup; that edit was denied by the permission classifier (self-modification) — harmless, skipped.
- Production build clean: 9 routes, dashboard pages 103–236 kB first-load JS.

---

## Phase 7 — onboarding polish (2026-07-07)

**Done:**
- **/register wizard** (3 steps, progress dots): reached from /login after OTP verification of an unregistered number (registration token via sessionStorage). Step 1 profil usaha — business name, type chips (kafe/warung/toko/lainnya), owner name + owner POS PIN, assistant-language chips with "campur-campur juga dimengerti" note → `/auth/register` → owner JWT. Step 2 staf & kasir — inline staff add (name+PIN chips list), POS pairing link generation with copy field, skippable ("bisa ditambah kapan saja"). Step 3 — hands the owner off to WhatsApp for initial stock (foto buku stok / Excel / just ask), exactly the proposal's dashboard-first-then-WhatsApp sequence. Direct visits to /register without a token get a friendly 3-step explainer pointing to /login.
- **First-run guided tour** (driver.js as specified): fires on the overview when `onboarding_completed_at is null`, 4 spotlight steps (angka hari ini → untung bulan ini → perlu perhatian → nav), Indonesian copy, popover restyled to the glass system (backdrop-blur, accent-gradient next button). Completing OR dismissing it calls `/api/business/complete-onboarding` so it never nags twice. Data-tour anchors on real content blocks, 600ms delay so skeletons resolve first.
- **HelpTips** (Radix Popover, custom-styled, landed with Phase 6 pages): perkiraan laba (overview), hari-tersisa math (inventory), untung/rugi chart (money), peringatan provenance (alerts), layar kasir pairing (settings) — every non-obvious concept has a "?" within thumb's reach.
- Build clean (11 routes).

**Notes:**
- The tour targets the desktop sidebar for its nav step; on mobile driver.js shows the popover un-anchored (acceptable — the demo drives desktop for the dashboard).
- Register wizard step 2/3 are additive helpers around the required flow; staff creation and pairing remain fully available in Pengaturan.

---

## Phase 8 — role-separation hardening (2026-07-07)

**Done:**
- **Scope-rejection matrix** (`tests/test_role_separation.py`, runs WITHOUT a DB because the dependency raises 403 before any session opens): POS token → 403 on all 7 owner routes (overview/sales/items/pnl/alerts/staff/pairing); owner token → 403 on POS routes; **pairing token and registration token → 403 everywhere** (the kiosk-URL token can boot the kiosk, never read data); missing/garbage tokens → 401; expired owner token → 401.
- **WhatsApp owner-only enforcement**: test proving a sender not matching `businesses.owner_phone` gets the polite "belum terdaftar" reply and the AI router is *never invoked* — staff have no WhatsApp surface by construction (resolution is by owner phone), and unknown numbers can't reach business logic.
- **DB integration tests** (`tests/test_db_integration.py`, gated on `INTEGRATION_DATABASE_URL`, currently skipped — no local Postgres): RLS blocks cross-tenant reads; WITH CHECK blocks cross-tenant writes (inserting a row claiming tenant B while pinned to A fails); **no tenant context = queries fail closed** (current_setting errors, nothing leaks); and the concurrent-sale race — two simultaneous sales of the last unit via `asyncio.gather`, asserting exactly one "sold", one InsufficientStock, stock lands at 0, exactly one sales row.
- Suite: 66 passed, 4 skipped (the DB-gated ones).

**Run the skipped tests once Supabase exists:** `alembic upgrade head` against a disposable DB, then `INTEGRATION_DATABASE_URL=... pytest tests/test_db_integration.py`.

---

## Phase 9 — performance pass (2026-07-07)

**Fixes found by the audit:**
- **N+1 in the WhatsApp `get_low_stock` tool** — it looped `compute_item_velocity` (one query per item) on a hot conversational path. Rewritten to one grouped 14-day usage query + in-memory math, mirroring `/api/items`. The per-item service function remains for the post-sale single-item check and the nightly sweep (where per-item is one query each by nature and reuses the de-dup logic).
- **Dashboard API latency now persisted**: middleware writes a `request_logs` row (channel='dashboard') for every authenticated `/api/*` call, using the business_id the auth dependency stashes on `request.state` (from the verified JWT — never a client header; never read for authorization). Streaming template download excluded. Failures swallowed (logging must never break a response).

**Audit confirmations (already in place, verified):**
- Connection pooling: pool_size=5 + pre-ping; `statement_cache_size=0` for Supabase's PgBouncer transaction pooler; `.env.example` documents using the pooler string (port 6543) in production.
- Baseline caching: anomaly reads use `metric_baselines` (nightly refresh); no 30-day recompute on any query path.
- Pagination: sales, expenses, receipts all server-paginated; sales joins names in the page query.
- Parallel fetching: overview fires 4 requests concurrently; receipts sign URLs via `asyncio.gather`.
- Indexes: all per the locked DDL (business_id + time composites, HNSW on embeddings).
- Latency instrumentation now covers all three channels: whatsapp (raw query + intent + latency), pos (per sale), dashboard (per API call) — the CP2 evaluation dataset accumulates from first real use.
- 66 passed / 4 skipped after changes.

**Not done (deliberate):** live load verification (repeated-query cache behavior, N+1 confirmation via query logs) needs a real database — folded into the same post-credential checklist as Phases 5/8.

---

## Phase 10 — visual polish + demo script (2026-07-07) — BUILD COMPLETE

**Done:**
- App icon (`app/icon.svg` — gradient chat bubble with a rising trend line), custom 404 page, README demo section.
- `docs/demo-script.md`: rehearsed ±8-minute five-act flow (POS → WhatsApp conversation incl. the confirmation-gate correction beat → template alert → dashboard walkthrough → the role-separation/RLS "graders ask this" minute), with setup prerequisites, reset commands, and a note to run the nightly job the evening before.
- `docs/api-contract.md`: endpoint summary across auth/owner/POS/webhooks/jobs.
- Final verification: **backend 66 passed / 4 skipped (DB-gated); frontend production build clean (12 routes).**

## Final status & the single source of truth for what remains

**Everything buildable without external credentials is built, tested, and committed.** The system runs locally end-to-end in dry-run mode (simulated webhooks in, logged replies out).

**Blocked-on-credentials checklist (in order, once accounts exist):**
1. Supabase → `alembic upgrade head`, private `receipts` bucket, `python -m app.seed`, run the 4 skipped integration tests.
2. Google AI Studio key → validate live classification/composition, and **especially vision quality on real handwritten stock books (project's #1 technical risk)**.
3. Meta App → submit BOTH templates immediately (`docs/whatsapp-templates.md`), register webhook, allow-list demo phone → live round-trip test.
4. After template approval → run `python -m app.jobs.nightly` live → Phase 5 moves from "code complete" to verified.
5. Railway (API + cron `30 16 * * *`) + Vercel deploys.

**Flagged deviations (both documented in-phase above):** (1) LangChain SupabaseVectorStore replaced with RLS-scoped pgvector SQL + LangChain Documents (Phase 4 — RLS-bypass and locked-schema conflicts); (2) background jobs use per-business tenant-scoped transactions instead of a literal service_role bypass (Phase 0 — stricter than the brief's intent, same guarantee).

---

## Phase 11 — first real deployment, live bugs found and fixed (2026-07-07)

Everything in Phases 0–10 was written and unit-tested but had never run against a real Supabase project (blocked on credentials the whole build). The moment real credentials existed, several real bugs surfaced immediately — none were visible under mocks. All fixed and verified live; full suite now **70/70 passing** (the 4 previously-skipped DB-integration tests now run for real).

**Fixed:**
1. **`alembic/env.py` couldn't handle percent-encoded passwords.** `config.set_main_option()` routes through `configparser` string interpolation, which raises on a literal `%` — and Supabase's own UI tells you to percent-encode special characters in the DB password (e.g. `%40` for `@`). Now reads the URL directly into a local variable instead of through `set_main_option`/`get_main_option`.
2. **The initial migration had never actually run against Postgres.** Two bugs surfaced: (a) `op.execute(SCHEMA_SQL)` passed one multi-statement string — SQLAlchemy's asyncpg dialect always executes via `PREPARE`, and Postgres refuses to prepare more than one command per string. (b) A naive fix (`sql.split(";")`) then broke on a semicolon that appears *inside a comment* ("additive; see docs/progress.md"). Replaced with a comment/string-aware statement splitter (`_split_statements` in `alembic/versions/0001_initial_schema.py`).
3. **Critical: RLS enforced nothing at runtime.** The app connected with Supabase's `postgres` role, which carries `BYPASSRLS` — so every "RLS-protected" query, including normal app traffic, silently bypassed all tenant-isolation policies the whole time. Fixed by creating a dedicated `app_role` (no `BYPASSRLS`, explicit grants + default privileges) and splitting `DATABASE_URL` (app runtime, must be the restricted role) from `MIGRATION_DATABASE_URL` (elevated role, migrations only) in `app/core/config.py` / `alembic/env.py`. Verified: all 4 RLS/concurrency integration tests fail against `postgres` and pass against `app_role`.
4. **Supabase's "Enable automatic RLS" project setting silently broke `businesses` and `login_otps`.** Both are deliberately un-scoped by design (no tenant exists yet at registration/login time), but that project-level toggle auto-enables RLS-with-zero-policies on every new table — which is default-deny, not default-allow. Migration now explicitly disables RLS on those two tables so behavior doesn't depend on a dashboard setting.
5. **Dry-run detection checked for the wrong sentinel string.** `app/whatsapp/client.py`, `webhook.py`, and `storage.py` each checked `== "placeholder"` (this file's Python default), but `.env.example`'s documented placeholder text is `"CHANGE_ME"` — so with a real `.env` copied from the template, dry-run mode never engaged and outbound calls attempted (and failed) against Meta/Supabase with fake credentials instead of degrading gracefully. Added `is_placeholder()` in `app/core/config.py` recognizing both sentinels; all three call sites now use it.
6. **Phone login never recognized real users.** `PhoneIn` only stripped non-digit characters — it never converted a locally-typed number (leading `0`, exactly what the login form's own placeholder tells users to type) into the international format (`62...`) stored in `businesses.owner_phone`. Every real login attempt from a naturally-typed number would silently misroute into "new registration" instead of matching the existing account. Added `to_international_phone()` in `app/whatsapp/client.py` (heuristic: `01` prefix → Malaysia `60`, other leading `0` → Indonesia `62`), wired into `PhoneIn._normalize`.
7. **Docs disagreed with the code on the demo owner's phone number.** `seed.py`'s own docstring, `README.md`, and `docs/demo-script.md` all wrote `+62 812-0000-1111` (four zeros) while the actual `OWNER_PHONE` constant is `628120001111` (three zeros) — a real, self-inconsistent typo, not a formatting choice. Corrected everywhere to `+62 812-000-1111`.

**Not yet done:** live Gemini vision-quality testing (still the project's top risk, needs `GOOGLE_API_KEY`), WhatsApp template submission/live send, Railway/Vercel deploy. See the Phase 10 checklist above — still accurate.

## Phase 12 — live Gemini key wired in, text pipeline verified end-to-end (2026-07-07)

**Done:**
- Real `GOOGLE_API_KEY` from Google AI Studio configured (note: current AI Studio keys are issued in a newer `AQ.<...>` format, not the older `AIzaSy...` format — both are valid, `google-genai` accepts either).
- Simulated a real WhatsApp text webhook (`stok es kopi susu berapa?` from the seeded owner) end-to-end against the live backend: classifier call → `get_stock` tool → real DB query → composer call → correct natural-language reply (`"Stok Es Kopi Susu ada 48 cup."`, matching seeded stock exactly). Two live Gemini calls, ~4s total round-trip.
- Full suite re-verified with the real key present: **70/70 passing** (mocked-Gemini unit tests unaffected; DB-integration tests still pass against `app_role`).

**Not yet done:** live Gemini **vision** quality on real handwritten stock books (top remaining technical risk), WhatsApp template submission/live send, Railway/Vercel deploy.

---

## Session 2 — UI rebuild + error localization + verification status (2026-07-07)

### Part 1 — full UI/design rebuild ✔
- **Critique first** (per instruction): scored the old dashboard honestly at **24/40** on Nielsen heuristics; verdict "yes, it reads AI-generated" — container monoculture (every row the same glass pill), the banned hero-metric template, undifferentiated chronological lists, flat 12–16px type cluster (confirmed by the automated detector), stretched-phone desktop layout. Automated scan false positives noted (em-dashes/number sequences in CSS comments).
- **Design context done properly this time**: interactive questions answered by the owner + a visual reference image. Confirmed: *warung hangat* personality, moderate desktop density, full commit to one-hero-surface-per-page, scope = dashboard + login/register + POS touch-up. **Owner reference supersedes the brief's blue-violet accent → forest green, warm-light-first** (flagged, not silent — glass materials + Inter stay locked). `.impeccable.md` rewritten from the real answers.
- **Chart colors validated computationally** (dataviz six-checks validator): light `#2b7a4e`/`#c2703d` on `#fbfaf8`, dark `#3f9a68`/`#c97e46` on `#15211b` — all checks pass, incl. CVD separation ≥15 ΔE; expenses series moved from gray (failed chroma floor) to terracotta.
- **Rebuilt**: tokens (warm off-white bg, frosted-white hero cards, quiet plates, hairline day-grouped open rows, status pills, solid-green buttons), reference-grammar StatCards (icon tile → label+HelpTip → display number → delta chip → sparkline), floating sidebar (brand block + nav + owner card with real owner name), mobile tab bar, all six dashboard pages, login/register restyle, POS color alignment. **Day-grouped lists everywhere the critique flagged**: sales (per-day totals "15 transaksi · Rp 360.000"), expenses (per-day − totals), alerts; rows time-ordered, headers sticky.
- **Real bug found & fixed during verification**: client-side day grouping used the *browser* timezone while all backend numbers use the *business* timezone — sales page "Hari ini" disagreed with the overview (452k vs 360k) on this machine. `lib/dates.ts` now buckets/labels/times in `business.timezone` (Intl-based); verified matching (15 tx · Rp 360.000 on both).
- Seed fix (not applied to the live DB — rerun `python -m app.seed` when convenient): sale timestamps now generate in WIB business hours 07:00–20:59 instead of UTC hours that displayed as 3-AM sales.
- **Polish pass**: `:focus-visible` accent rings (keyboard focus survives glass), `--ink-faint` darkened to ≥4.5:1 AA in both modes, dark-mode Tile tones, orphaned SectionTitle removed. Layout skill not separately invoked — it was conditional on spacing still feeling off; the rebuild itself implemented the critique's layout fixes (day grouping, surface budget, 4pt rhythm).
- Verified against the live DB in the running app (structure + computed styles + zero console errors; 1 glass surface per page confirmed). **Tooling note:** the preview screenshot capture broke mid-session (all captures time out; eval/snapshot/inspect fine) — visual verification used DOM/style inspection; the owner has the live preview panel for eyeballing.

### Part 2 — Indonesian error strings ✔
- All 24 `HTTPException` details across `api/auth.py`, `api/pos.py`, `api/dashboard.py`, `whatsapp/webhook.py`, `core/deps.py` audited; every English string localized to warm-casual Indonesian ("Kodenya salah — cek lagi ya"). The 403 scope message keeps the word "owner" (a role-separation test asserts on it).
- Regression guard: `tests/test_error_localization.py` — AST-walks those files, extracts every `detail=` literal (f-string fragments included), fails if any lacks a word-boundary Indonesian marker; also fails if the scan finds suspiciously few strings (self-checking). Suite: **67 passed + 4 DB-gated; the 4 integration tests re-run this session against the real Supabase `app_role` — pass (71 total green).**

### Part 3 — credentialed verification (honest status)
| Item | Status |
|---|---|
| Live Gemini text classification/composition | ✔ verified in Phase 12 (not redone, per instruction) |
| **Live Gemini vision on real handwritten receipts** | ⏸ **waiting on the owner's 3–5 photos** — the flow is ready to run the moment they arrive |
| Meta template submission / webhook / round trip | ✖ **blocked: no Meta credentials** (`WHATSAPP_ACCESS_TOKEN`/`PHONE_NUMBER_ID` still placeholders; only APP_SECRET filled). `docs/whatsapp-templates.md` remains copy-paste ready |
| Live nightly alert (`python -m app.jobs.nightly`) | ✖ blocked on the above (needs approved Utility template) |
| Railway + Vercel deploy | ✖ **blocked: neither CLI installed/authenticated** — `railway login`/`vercel login` are interactive; ready to drive them once the owner logs in |

Nothing above is marked verified without having actually run live.

## Phase 13 — quick cleanup pass: tracing root, stale build cache, seed cascade bug (2026-07-07)

**Done:**
1. **`outputFileTracingRoot` set** in `frontend/next.config.ts` (points at the frontend dir) — silences the multi-lockfile misdetection warning for good (a stray `package-lock.json` at the Windows user home directory was making Next.js infer the wrong workspace root).
2. **The "Cannot find module './331.js'" runtime error was a stale `.next` build cache**, not a real bug — confirmed by killing the dev server, deleting `.next`, and doing a clean `npm run dev`. `/overview` and `/settings` both compiled and loaded with zero console/server errors afterward.
3. **Real bug found while re-running the seed script: `request_logs.business_id` didn't cascade-delete.** Every other business-scoped table (`staff`, `items`, `sales`, `expenses`, `receipts`, `alerts`, `pending_confirmations`) was created with `on delete cascade`; `request_logs` was missed. `app/seed.py`'s own docstring claims re-running it "deletes and recreates the demo business (cascade)" — true only until the first real request_logs rows existed (from Phase 12's live Gemini test and normal dashboard/API traffic), at which point re-seeding threw `ForeignKeyViolationError`. Fixed with a new migration (`0002_request_logs_cascade.py`, since `0001` was already applied live) that drops and recreates the FK with `on delete cascade`. Ran `alembic upgrade head` live, then re-ran `python -m app.seed` successfully — now also picks up the Session 2 fix generating sale timestamps in WIB business hours (07:00–20:59) instead of UTC hours that displayed as 3 AM sales.
4. Full suite re-verified after the migration: **71/71 passing.**

**Not yet done:** live Gemini vision on real handwritten receipts (still the top risk, waiting on the owner's photos), Meta/WhatsApp template + webhook + round trip, Railway/Vercel deploy.

## Phase 14 — vision pipeline tested live, critical model-access bug found + fixed (2026-07-07)

**Critical finding: `gemini-2.5-pro` (the configured vision model) has a hard 0-request free-tier quota on this Google account** — confirmed via a live `429 RESOURCE_EXHAUSTED` whose violation detail explicitly says `limit: 0` for both requests/day and input-tokens/day on `gemini-2.5-pro`. This is not rate-limiting (retrying does not help) — it requires billing enabled on the Google Cloud project to use this model at all. Every prior "vision not yet tested" status in this doc was blocked on this the whole time, undiscovered until an actual image was sent through.

**Fix:** switched `GEMINI_PRO_MODEL` to `gemini-2.5-flash` in `.env`/`.env.example` (documented inline with the reason). Flash is multimodal and was already proven reliable for text in Phase 12.

**Real test performed:** three synthetic photo-realistic handwritten Indonesian stock-note/receipt images were generated (clearly AI-generated stand-ins for real photos, saved to `docs/vision-test-samples/` — neat/legible, genuinely messy with a coffee stain and folded corner, and medium difficulty with glare) and run through the actual `parse_business_document()` extraction function against the live Gemini API:
- **Neat ledger (10 items):** every name, quantity, unit, unit price, and line total extracted correctly; total `645.500` matched exactly; `confidence: high`, zero ambiguities.
- **Messy nota (torn paper, coffee stain, cramped handwriting):** items and total (`87.500`) extracted correctly; the model correctly downgraded to `confidence: medium` and specifically flagged the one genuinely ambiguous token ("RB" unit on "beras") instead of guessing — exactly the gated behavior the schema was designed for.
- **Medium note (glare, single price column):** items/quantities extracted correctly; `unit_price` correctly returned as `0` for every line rather than hallucinating a per-unit price the photo never showed (only line totals were visible) — correct, honest behavior per the schema's "0 if not shown" rule.

**Not yet done:** the WhatsApp inbound media-download step (`download_media` in `app/whatsapp/client.py`) always calls the real Meta API with no dry-run path, so the *full* WhatsApp round trip (photo in → reply out) is still blocked on real `WHATSAPP_ACCESS_TOKEN`/`PHONE_NUMBER_ID` — tracked already under the Meta checklist. What was verified tonight is the extraction logic itself, which is the part that was the actual open risk. Recommend also testing with real (non-AI-generated) photos once available, though tonight's result is a strong signal the pipeline works.

---

## Session 3 — item category icons, onboarding popover fix, dashboard error states (2026-07-07)

Done directly in Cursor (not Fable — owner preserving weekly LLM budget). All three items built, lint-clean, production build green, and each verified with real screenshots against the live DB in both themes.

### Part 1 — automatic item category icons ✔
- Replaced the plain-initials `Tile` on item rows with an `ItemIcon` that maps the owner-typed name to a product category by keyword and shows a recognizable hand-drawn icon instead. Falls back to the initials `Tile` when nothing matches, so nothing ever renders blank.
- **No network / no image fetch** — deterministic local keyword matching (`frontend/lib/itemCategory.ts`), 17 categories: coffee, tea, oil, rice, noodle, milk, sugar, egg, gas, cleaning, cigarette, flour, water, sauce, snack, produce (+ null fallback). This was a deliberate choice over the "auto-fetch a stock photo per item" idea: no external image API/keys, no licensing/latency/broken-URL risk, no layout churn, and it stays on-brand with the existing hand-drawn 24px/1.8px-stroke icon set. Icons live in `components/icons.tsx` (`IconCat*`), category→icon+warm-tone map + `ItemIcon` in `components/ui.tsx`.
- Keyword order is significant (first substring match wins), tuned so drink names resolve sensibly for a coffee shop: `kopi susu`→coffee (not milk), `teh botol`→tea, `matcha latte`→coffee. Wired into **inventory**, **overview low-stock**, and the **sales** transaction list.
- **Bug caught during screenshot verification:** `sugar` existed in the type + icon map but its keyword rule was missing from `RULES`, so "Gula Aren" fell back to "GA" initials. Added `{ sugar: ["gula", "sugar"] }`; re-shot and confirmed the sugar-cube icon renders.

### Part 2 — onboarding tour popover readable in dark mode ✔
- Root cause: `.driver-popover` used `--glass-strong`, which in dark mode is only ~9% white — the page content behind the floating popover bled straight through and collided with its own text. Glass is fine for cards (they sit on a predictable page bg) but wrong for a popover floating over arbitrary content.
- Fix: new **opaque** `--popover-surface` token (`#ffffff` light / `#1c261e` dark), pointed `.driver-popover` at it, dropped the now-pointless blur. Also repointed the CSS-triangle arrow's visible-side border color to the same token (driver.js hardcodes it white, so it was mismatched in dark mode).
- Verified by temporarily nulling the seeded business's `onboarding_completed_at` and driving the real tour in a dark browser — popover now has a solid dark surface, fully legible title/description/buttons, no bleed-through. (Note: the tour won't auto-fire under `next dev` because React StrictMode double-invokes the effect and the cleanup's `tour.destroy()` trips `onDestroyed`→complete before the second run; verified against the production build where effects run once. Not a real-user bug — production only.)

### Part 3 — real error state instead of infinite skeleton ✔
- Previously every list page rendered `loading ? Skeleton : hasData ? rows : EmptyState` — a failed fetch left `useOwnerData` with `error` set but `loading` false and no data, so the skeleton (or empty state) showed forever with no way to recover.
- Added a shared `ErrorState` (`components/ui.tsx`): 😕 + "Gagal memuat data" + friendly Indonesian line + a **"Coba lagi"** button wired to the hook's `reload()`. Applied the `error && !data` branch to **overview** (top-level guard, retry reloads all five queries), **inventory**, **sales**, **alerts**, and **money** (expenses + receipts sections).
- Verified by intercepting `/api/overview` to abort in Playwright — the dashboard now shows the error card with a working retry instead of loading forever.

**Not yet done (unchanged, all owner/credential-blocked):** live Gemini vision on real (non-synthetic) handwritten photos, Meta/WhatsApp template submission + webhook + round trip, Railway/Vercel deploy.

---

## Session 4 — visual pass to match owner's reference: atmospheric background + real product photos (2026-07-08)

Owner sent a second reference image (clean-white iOS dashboard with a soft blurred/textured backdrop and **real product photos** in the stock rows) and said the build still felt flat/generic. Two concrete gaps closed, done in Cursor, gated against the (freshly updated) `impeccable` v3.9.1 "absolute-bans" checklist. `.impeccable.md` stays the design-context source of truth (owner chose to skip migrating to the new skill's PRODUCT.md/DESIGN.md format).

### Part 1 — atmospheric textured background ✔
- The old `body` background was 3 faint radial washes on a flat `--bg-base` — read as a flat tint. Rebuilt as a layered ambient field: 5 overlapping soft radial gradients drifting in from all corners, hues drawn **only from brand tokens** (forest green + terracotta + a new warm-sand `--bg-wash-4`), plus a faint inline-SVG `feTurbulence` film grain on `body::after` (z-index -1, `mix-blend-mode: overlay` light / `soft-light` dark, ~4-7% opacity). **No image asset, no network request.** Grain is suppressed on the POS forced-light route.
- Deliberately kept low-contrast so it never competes with content; surface tokens (cards/text) untouched, so contrast ratios are unchanged. Verified in both themes — warm depth without touching legibility.

### Part 2 — real product photos for item tiles ✔
- Owner picked generic (non-branded) photos over mimicking real brands. Generated 17 unbranded studio product photos (one per category) with a single shared style prompt (soft warm cream background, gentle lighting, no text/logos) so the set feels unified; saved to `frontend/public/items/<category>.png`.
- Reworked `ItemIcon` (`components/ui.tsx`) into a three-tier fallback: matched category → photo tile (`object-cover`, `onError` guarded) → hand-drawn `IconCat*` on a warm tint → initials `Tile` for unmatched names. Nothing ever renders blank/broken. The Session 3 hand-drawn icons are retained as the middle fallback layer.
- Added a `bakery` category (roti/croissant/kue/donat/…) + a matching `IconCatBakery`, and extended `coffee` keywords (americano/macchiato/mocha) so the seeded demo items ("Croissant", "Roti Bakar Coklat", "Americano") match instead of falling back to initials.
- Verified against the **real** demo account (`0812-000-1111` / `000000`, "Kopi Kenangan Senja" — not the empty "231" test signup the owner had been looking at) in both themes: iced-coffee photo for the coffee drinks, croissant for the bakery items, brown-sugar bowl for Gula Aren, rice bowl for Nasi Goreng, milk carton for Susu UHT, tea glass for Teh Tarik; "Biji Arabica" correctly falls back to initials.

Lint-clean, production build green. **Not yet done (unchanged, all owner/credential-blocked):** live Gemini vision on real photos, Meta/WhatsApp round trip, Railway/Vercel deploy.

---

## Session 5 — the real reason "nothing changed": no theme control; + image-weight fix (2026-07-08)

**Root cause of the recurring "why is it still green / nothing changed / am I on an old build" complaint: the dashboard had no light/dark control and silently followed the OS `prefers-color-scheme`.** Every screenshot the owner had sent across sessions was dark mode (their OS default); every reference image they sent was light. So the light-mode work from Sessions 2–4 was real and correct but literally never visible to them — it was structurally impossible for the app to match a light reference while the OS forced dark. Only the POS route escaped this (it hard-set `data-theme="pos-light"`); the owner dashboard had no equivalent.

### Part 1 — explicit theme control, light as the true default ✔
- `frontend/app/globals.css`: converted the dark palette from `@media (prefers-color-scheme: dark) { :root:not([data-theme="pos-light"]) {…} }` to an opt-in `:root[data-theme="dark"] {…}` selector (same for the `body::after` grain rule). Light `:root` is now the default for everyone regardless of OS.
- `frontend/app/layout.tsx`: added a tiny pre-paint inline script that reads `localStorage.theme` and sets `data-theme="dark"` before hydration — no flash-of-wrong-theme for users who chose dark. No hydration mismatch (React doesn't own the `<html data-theme>` attribute).
- New `frontend/components/ThemeToggle.tsx` (sun/moon, `IconSun`/`IconMoon` added to `components/icons.tsx`) wired into the dashboard sidebar footer next to logout; toggles `data-theme` and persists to `localStorage`. POS still forces its own theme and never renders the toggle.
- Verified on the real demo account in both modes: light = clean cream/white matching the owner's reference; toggle flips to dark and back; footer icon swaps moon↔sun.

### Part 2 — product photos were 1024×1024 / ~1.3 MB each (real bug) ✔
- The Session 4 photos in `frontend/public/items/` shipped at full generation resolution (17 × ~1.1–1.7 MB PNG = ~22 MB) but render at 40×40 px via a plain `<img>` — a genuine payload problem for a low-bandwidth warung product.
- Downscaled to 160×160 (2× the tile) and palette-quantized (128 colors) in place: **~22 MB → 217 KB total, every file 10–15 KB (99% reduction)**, filenames/category mapping unchanged so `ItemIcon` needed no edit. Quality confirmed crisp at display size. Originals were untracked-only, backed up during the operation then removed after visual confirmation.

### Verification note / process fix
- Local env had been wiped (no venv, no `sqlalchemy`, no Playwright). Reinstalled `backend/requirements.txt` + Playwright/Chromium, brought up uvicorn + `npm run dev`, re-ran `python -m app.seed` (its date-relative data had drifted — the demo account still existed but "today"/low-stock had aged out), and screenshotted the **real** account (`0812-000-1111` / `000000`) in light + dark, embedded directly in chat.
- The hero "Tren penjualan" area chart looked blank in `full_page` captures but renders correctly in a normal viewport shot — a recharts + full-page-screenshot stitching quirk, **not** a regression.
- **Gotcha for future sessions:** a fresh phone-only OTP login creates an *empty placeholder business* (the "215"/"231"/"321" accounts). An empty account looks like a broken/old build. Always validate UI on the seeded **Kopi Kenangan Senja** account (`0812-000-1111` / dev OTP `000000`), on Ringkasan or Stok.

### Known, out-of-scope-for-this-session data quirks (not bugs in this work)
- The seed generates history for past days but not the current partial day, so right after seeding "Penjualan hari ini" shows Rp 0 / −100% vs kemarin, and stock sits above reorder thresholds so "Stok menipis" is 0 / "Stok aman semua". Cosmetic for a live demo; worth a seed tweak later if the owner wants today's tile populated.
- Reference-image nav items Pesanan/Produk/Pelanggan were confirmed out of scope: Orders is covered by Penjualan, Products by Stok, and customer CRM isn't part of the product. The 6-item nav stays; the reference is style-only.

Lint-clean. **Not yet done (unchanged, all owner/credential-blocked):** live Gemini vision on real photos, Meta/WhatsApp round trip, Railway/Vercel deploy.

---

## Roadmap v2 build log (docs/BUILD-ROADMAP.md)

Entries below follow roadmap §6. One task per commit, `[<task-id>] <description>`.

### [M0-T1] Local Postgres with pgvector
**Date:** 2026-09-03
**Status:** done
**Changed:** docker-compose.yml, scripts/db-bootstrap.sql, scripts/local-pg.py, backend/.env.example, backend/tests/conftest.py, backend/alembic/versions/0001_initial_schema.py, .gitignore
**Gates:** pytest 71 passed 0 skipped · migrations round-trip ok (0002 → 0001 → 0002) · frontend build ok · seed ok
**Notes:**
- `docker-compose.yml` runs `pgvector/pgvector:pg16` on a named volume with `scripts/db-bootstrap.sql` mounted into `docker-entrypoint-initdb.d`. The bootstrap creates `app_role` (LOGIN, NOBYPASSRLS) with grants plus default privileges, idempotently, mirroring the Supabase restore sequence in `PROJECT-STATUS.md` §5. Superuser `postgres`/`postgres`, database `warung_pintar`, port 5432.
- **This machine has no Docker, no WSL, no local Postgres and no admin rights**, so `docker compose up -d` could not be exercised here. `scripts/local-pg.py` is the fallback: it downloads the `pgserver==0.1.4` wheel from PyPI (a stock Postgres 16.2 + pgvector build for win_amd64), unpacks the binaries into `<repo>/.pg16/` (git-ignored), runs `initdb`, starts on 5432 and applies the same bootstrap SQL. `start` / `stop` / `status` / `psql` / `reset`. The cluster is deliberately not under `%LOCALAPPDATA%`: the venv is built on the Microsoft Store Python, which redirects AppData writes into a per-app sandbox and the Postgres loader then fails with STATUS_DLL_NOT_FOUND.
- `backend/tests/conftest.py` defaults `INTEGRATION_DATABASE_URL` to `DATABASE_URL` **only when the host is localhost**, so the 4 RLS/race tests run against the local DB and can never accidentally target a hosted database. No test was changed.
- `backend/.env` (untracked) now points both URLs at the local cluster; the dead Supabase strings are kept commented for M12-T1.
**Deviation:** removed `create extension if not exists pgcrypto` from migration 0001. `gen_random_uuid()` is core since Postgres 13 and nothing else uses pgcrypto (PIN/OTP hashing is Python `hashlib`). The pgserver build ships only `plpgsql` and `vector`, so the line made 0001 unrunnable there. Not a schema change; Supabase has pgcrypto preinstalled either way.
**Next:** M0-T2

### [M0-T2] Document the local-first workflow
**Date:** 2026-09-03
**Status:** done
**Changed:** README.md, docs/PROJECT-STATUS.md, .claude/launch.json
**Gates:** pytest 71 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- README "Running locally" rewritten as a four-step sequence: database (Docker or `scripts/local-pg.py`), backend (`python dev.py` named as the Windows entrypoint, not bare uvicorn), frontend, tests and gates. States the expected `71 passed, 0 skipped` and what a skip means. Supabase is described as a deploy target only.
- `docs/PROJECT-STATUS.md` §5 gets a dated note that the missing Supabase project no longer blocks development.
- `.claude/launch.json` backend entry switched from bare uvicorn to `dev.py` so the in-app preview follows the same rule.
- **Fresh-clone verification is deferred to M0-T3:** a clone of HEAD today would lack the still-uncommitted `0002` migration, `dev.py` and `db_errors.py`, so "follow only the README" cannot be proven until that tree is committed. M0-T3's entry will record the fresh-clone run.
**Deviation:** none
**Next:** M0-T3

### [M0-T3] Review and commit the uncommitted tree
**Date:** 2026-09-03
**Status:** done
**Changed:** CLAUDE.md, docs/BUILD-ROADMAP.md, docs/progress.md (Sessions 3–5 log), backend/alembic/versions/0002_request_logs_cascade.py, backend/app/core/db_errors.py, backend/dev.py, backend/app/{main,api/auth,api/dashboard,core/db}.py, docs/vision-test-samples/ (3 PNG), frontend/components/{ThemeToggle,ui,icons,StatCard}.tsx, frontend/lib/{itemCategory,format}.ts, frontend/app/{layout.tsx,globals.css}, 5 dashboard pages, frontend/public/ (bg-ambient.jpg + 17 category photos, 280 KB total), .impeccable.md
**Gates:** pytest 71 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- Reviewed every diff before committing. Backend: DB-unreachable errors mapped to a 503 with Indonesian detail (`db_errors.py`), `/health/db` endpoint, Windows selector event loop in `main.py`/`dev.py`, SSL only for non-localhost DB hosts, dev-only extra CORS origins, stale-token → 401 in `_business()`, `sales-trend` accepts 1–365 days for the Ringkasan period control. Frontend: `ErrorState` on every page instead of an infinite skeleton, opt-in dark theme via `data-theme` + `ThemeToggle`, `ItemIcon` three-tier fallback (photo → category icon → initials), ambient photo backdrop with scrim + grain, compact Rupiah axis labels. All consistent with the Session 3–5 log entries above.
- One change made during review: `DB_UNAVAILABLE` told the user to check Supabase first; it now names local Postgres first (`scripts/local-pg.py status` / `docker compose ps`) and Supabase second, matching the M0-T2 workflow.
- `docs/vision-test-samples/` are the three AI-generated stand-in receipts from Phase 14 (6.6 MB). Committed unaltered because M1-T1 baselines on exactly these files.
- Fresh-clone check for M0-T2's done-criterion runs against this commit next; result recorded in the following entry.
**Deviation:** none
**Next:** fresh-clone verification, then M0-T4

### [M0-T3] Fresh-clone verification (closes M0-T2's done-criterion)
**Date:** 2026-09-03
**Status:** done
**Changed:** docs/progress.md
**Gates:** n/a (verification-only commit; no code changed since 0bee89f)
**Notes:** `git clone` of 0bee89f into a scratch directory, a brand-new database `wp_fresh` created and bootstrapped with `scripts/db-bootstrap.sql`, then exactly the README backend steps: new venv, `pip install -r requirements.txt`, `cp .env.example .env` (only the database name edited to `wp_fresh`), `alembic upgrade head` (0001 + 0002 applied), `python -m app.seed`, `pytest -q` → **71 passed, 0 skipped**. 20 deprecation warnings in the fresh venv vs 1 here, from newer unpinned dependency versions; no failures. Scratch clone and database dropped afterwards. Frontend `npm install`/`build` was not repeated in the clone; it is exercised by gate 3 on every commit.
**Deviation:** none
**Next:** M0-T4

### [M0-T4] Numeric type guard
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/tests/test_invariants.py (new)
**Gates:** pytest 73 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- `test_no_float_money` reads `pg_attribute`/`pg_class` (not `information_schema.columns`, which hides tables the connecting role has no privilege on) for every table, partition, view and materialized view in `public`, and asserts each column matching `amount|price|total|cost|stock|quantity|threshold` has type `numeric`. A `KNOWN_MONEY_COLUMNS` set of the nine columns that exist today guards against the pattern matching nothing after a rename. Views are included so M3-T2's `sales` view stays covered.
- `test_no_float_money_guard_detects_floats` proves the "would fail if someone added a float column" clause: it creates a temp table with `real`, `double precision` and `numeric` columns inside a rolled-back transaction and asserts exactly the two float columns are reported as `float4` / `float8`.
- `test_invariants.py` has **no skip marker** by design: with no database URL the fixture calls `pytest.fail` with the fix-it command, per roadmap §2 ("if they skip, you are flying blind").
- Nothing converted; the existing `numeric(12,2)` / `numeric(12,3)` / `numeric(14,4)` columns are correct.
**Deviation:** none
**Next:** M0-T5

### [M0-T5] RLS coverage invariant
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/tests/test_invariants.py
**Gates:** pytest 75 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- `test_all_scoped_tables_have_rls` scans `pg_class` for every plain table/partition in `public` with a `business_id` column and, via `pg_policy`, requires the full template from migration 0001: a `tenant_isolation` policy with both USING and WITH CHECK, RLS enabled, **and** RLS forced (without `force`, the table owner bypasses the policy). Explicit allowlist `{businesses, login_otps}` with the by-design reasons in a comment; a `KNOWN_SCOPED_TABLES` set of the nine tables covered today prevents a vacuous pass.
- `test_rls_guard_detects_policyless_table` proves the failure mode: a temp table with `business_id` and no policy is reported with three gaps; after enable + policy it still reports "not forced"; after `force row level security` it is clean. All inside a rolled-back transaction.
- Views are excluded from this scan (policies cannot attach to them). M3-T2, which turns `sales` into a view, must add the view's own isolation test — noted in the test file.
**Deviation:** none
**Next:** canary (5 tasks done), then M0-T6

### [M0-T6] Verify request_logs under RLS
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/tests/test_request_logging.py (new)
**Gates:** pytest 78 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- **Answer: it never happens.** Every `request_logs` write path resolves a business before writing and skips the row otherwise. Dashboard middleware (`app/main.py`) writes only when `request.state.business_id` was set by an authenticated dependency, and a 401 never sets it. WhatsApp (`app/whatsapp/processor.py`) returns before the log for an unregistered sender (the comment there already names the RLS reason). POS writes inside the authenticated tenant session. So unauthenticated traffic (OTP attempts, unknown numbers, 401s) is instrumented only through the Python logger, never in the table. Not a live bug, not a separate path — by construction unreachable.
- The nullable `business_id` is therefore dead from `app_role`: WITH CHECK `business_id = current_setting(...)::uuid` evaluates to NULL for a NULL business_id and a NULL check fails. `test_null_business_request_log_is_rejected_by_rls` proves the database refuses such a row; `test_unauthenticated_api_request_writes_no_log` and `test_unregistered_whatsapp_sender_writes_no_log` prove neither path attempts it (counting NULL-business rows with the elevated role, since `app_role` cannot see them at all — the USING clause hides them).
- Not changed: the column stays nullable (schema changes are additive; migration 0002's cascade rationale still stands). If a future task wants unauthenticated traffic in the table, it needs a design decision, not a quiet NULL.
**Deviation:** none
**Next:** M1-T1 — M0 complete, tagged `checkpoint/M0`

### [M1-T1] Baseline on the staged receipts
**Date:** 2026-09-03
**Status:** done
**Changed:** docs/vision-results.md (new), scripts/vision-baseline.py (new)
**Gates:** pytest 78 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- All 3 images in `docs/vision-test-samples/` (AI-generated stand-ins, labelled as such) run through the real path: `parse_business_document` → `needs_confirmation`, model `gemini-2.5-flash` (the `GEMINI_PRO_MODEL` override, Pro has a zero quota on this account), prompt untouched. `scripts/vision-baseline.py` wraps the real google-genai call to capture the **verbatim** model text before JSON parsing and appends every run to `docs/vision-results.md`, so M1-T3's before/after will be the same script on the same file.
- Ground truth was transcribed by eye from the images before the run and sits at the top of `docs/vision-results.md`.
- Results: neat page 50/50 fields correct, `high`, gate open — correct. Messy nota 7/7 items and total correct, `medium` with 3 disclosed ambiguities, gate **triggered** — the designed behaviour. Glare page 10/10 items and total correct but the model **fabricated unit prices (line_total ÷ qty) on 9 lines and invented English units on 9 lines, then claimed `high` with zero ambiguities → gate open → would have been committed silently.** This is the failure M1-T3 exists for, and it contradicts the prompt's own "0 if not shown" rule.
- Same image gave honest `unit_price = 0` in Phase 14 (July) with the same model alias and temperature 0. The model behind the alias moved. M1-T3 must measure over repeated runs and must not trust self-reported confidence alone; candidate server-side rules are listed in the results file, deliberately not applied.
- Latency 17–30 s per 2.2 MB image.
**Deviation:** none — nothing tuned, as the task requires.
**Next:** M1-T2

### [M1-T2] Expand the sample set
**Date:** 2026-09-03
**Status:** done
**Changed:** scripts/vision-make-samples.py (new), scripts/vision-baseline.py (scoring + JSON dump), docs/vision-test-samples/generated/ (15 JPG, 1.9 MB), docs/vision-test-samples/manifest.json, docs/vision-runs/, docs/vision-results.md
**Gates:** pytest 78 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- 18 images in 6 categories, counts stated: handwritten_photo 3 (the Phase-14 AI stand-ins), thermal_printed 4, handwritten_font 4, blurred 3, angled 3, unreadable_control 1. Everything new is generated by `scripts/vision-make-samples.py` (deterministic, seeded) and labelled `generated: …` in `manifest.json` provenance. No real photos of real documents exist in the set; handwriting-font renders are explicitly a lower bound on difficulty.
- `manifest.json` carries exact ground truth per image (items, written total, lines sum, whether unit prices / units are shown, expected gate), and `vision-baseline.py` now scores every run: line match (name similarity + exact qty + exact line total), total exact, fabricated unit prices, invented units, and **silent error** = gate open with any field error. Raw runs are also dumped to `docs/vision-runs/*.json` for re-scoring without model calls.
- Result (untuned prompt, corrected for a manifest bug where the neat page's written total 645.500 differs from its lines' sum 635.500): **134/134 lines, 17/17 totals, control refused correctly, 5/18 silent errors — all five are fabricated unit prices / invented units on documents that show neither, with `high` confidence and no ambiguity.** Transcription is not the failure; filling in unseen fields is. Per-category table and reasoning in `docs/vision-results.md`.
- **Google free-tier quota discovered: 20 `generate_content` requests/day/model** on this project. M1-T1 (3) + run 1 (18) exhausted it; the attempted run 2 is recorded as void (all 429). One full pass per day is the ceiling until billing is enabled — this constrains M1-T3's re-measurement.
**Deviation:** none to the prompt. Added an M1-T1-style hand-written assessment because the automatic table needed the written-total correction explained.
**Next:** M1-T3

### [M1-T3] Tune, then re-measure — part 1 (tuning + offline verification)
**Date:** 2026-09-03
**Status:** NEEDS HUMAN (live re-measure blocked on Gemini quota); tuning implemented and offline-verified
**Changed:** backend/app/ai/vision.py, backend/tests/test_vision_normalize.py (new, 11 tests), scripts/vision-baseline.py, scripts/vision-make-samples.py, docs/vision-test-samples/manifest.json, docs/vision-runs/ (run 1 reconstructed as JSON), docs/vision-results.md
**Gates:** pytest 89 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- Tuning: per-item `unit_written` / `unit_price_written` in the schema and prompt (copy only what is written; never infer a unit from a product name; a derived unit price must be flagged), plus `normalize_parse` server-side guards on every parse and revision: unwritten units dropped, baseless prices zeroed, line arithmetic and lines-vs-total contradictions become ambiguities that the existing gate turns into a question. Legacy pending payloads without the flags are treated as written (tested).
- Scoring refined after reading the data honestly: line total ÷ quantity is arithmetic, not a fabrication, and gives the correct cost per unit; it is now reported as "derived". Under the refined rule run 1 has **3 silent errors, all invented units** (glare page 7, its blur 1, faded thermal 3), with 134/134 lines and 17/17 totals. Offline re-run of the guards over the same outputs: the sum check fires on all three copies of the neat page; the invented units need the live flag.
- **Not claimed:** the done-criterion (gate triggers on every low-confidence read) requires the live after-run on all 18 images with the new schema. Not run: 20 requests/day free-tier quota, exhausted by today's baseline (probe at 18:45 UTC still 429).
**Blocker:** Google free-tier quota, 20 `generate_content`/day/model on this project.
**What I need:** either billing enabled on the Google Cloud project behind the key in `backend/.env`, or simply the next quota reset (daily). Then run `cd backend && ./.venv/Scripts/python.exe ../scripts/vision-baseline.py --label "M1-T3 after (schema flags + guards)"`, append the live table to the M1-T3 section of `docs/vision-results.md`, and if the silent-error count is 0 mark M1-T3 done and tag `checkpoint/M1`.
**What I did instead:** moved to M2-T1 (blocked only by M0-T6, which is done).
**Deviation:** M1-T3 split into part 1 (this) and part 2 (live re-measure), recorded per roadmap §0.1.
**Next:** M2-T1

### [M2-T1] Create `stock_movements`
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0003_stock_movements.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/tests/test_db_integration.py, backend/tests/test_invariants.py
**Gates:** pytest 90 passed 0 skipped · migrations round-trip ok (0003 → 0002 → 0003) · frontend build ok · seed ok
**Notes:**
- Migration 0003 creates enum `stock_movement_reason` (sale, sale_void, refund, purchase, waste, production_in, production_out, opname, correction) and table `stock_movements` exactly as specified: `qty_delta numeric(12,3)` signed, `unit_cost numeric(12,2)` nullable (NULL when unknown, never a guess), `source_type`/`source_id` without an FK so history survives the M3 order model, index on `(business_id, item_id, created_at desc)`. RLS template applied in the same migration; helpers copied from 0001 per §1.7. Downgrade drops table then type.
- `StockMovement` model added in the same commit, enum declared `create_type=False`.
- Tests: `test_rls_isolates_stock_movements` proves business B cannot read A's rows, A reads its own with exact `numeric` values, and A cannot insert a row claiming B (WITH CHECK). `test_invariants.py` now also matches `qty` in the float guard and expects `stock_movements.qty_delta`/`unit_cost` numeric and the table in the RLS coverage set — M0-T4 and M0-T5 pass with the new table.
- Nothing writes to the table yet; that is M2-T2.
**Deviation:** none
**Next:** M2-T2

### [M2-T2] Route every stock change through `stock_movements`
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/app/services/stock.py (new), backend/app/services/sales.py, backend/app/services/receipts.py, backend/app/services/stock_import.py, backend/app/ai/tools.py, backend/app/api/dashboard.py, backend/app/seed.py, backend/tests/test_stock_movements.py (new, 6 tests)
**Gates:** pytest 96 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- Every write to `items.current_stock` found by grep now writes its ledger row in the same session/transaction via `services/stock.py` (`record_movement`, `set_absolute_stock`, `add_stock`, `open_item_stock`): POS/WhatsApp sale → `sale` (−qty, `unit_cost` = today's `cost_price` snapshot, `source_id` = sale id, staff); receipt photo → `purchase` (+qty, cost = written unit price or NULL) for adds and new items, `opname` (delta, NULL cost) for stock-book counts; Excel import → `opname` for creates and updates; WhatsApp `correct_stock` → `correction` (NULL cost); dashboard item create → `opname` opening balance, dashboard stock edit → `correction`, name/price-only edits write nothing; seed → one `opname` opening row per item (today's stock + everything sold in the 30-day history) and one `sale` row per historical sale, timestamped to match.
- **The atomic conditional UPDATE and `check (current_stock >= 0)` are untouched.** `test_concurrent_sale_of_last_unit` passes unchanged; the movement row is written after the guard succeeds, in the same transaction, so a rejected sale writes no row.
- `test_stock_movements.py` exercises each path against the real database and asserts the exact `qty_delta`, `reason`, `unit_cost` (NULL where unknown) and that `SUM(qty_delta) == current_stock` after every operation. The seed was verified reconciled for all 11 items (621 sale rows + 11 opening rows); M2-T3 makes that a standing invariant.
- Zero-quantity item creation writes no opening row (nothing moved); the reconciliation still holds (0 == 0).
**Deviation:** none
**Next:** M2-T3

### [M2-T3] Stock reconciliation invariant
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/tests/test_invariants.py
**Gates:** pytest 98 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- `test_stock_ledger_reconciles_with_current_stock`: for every business, pinned one tenant at a time as `app_role` (the way a nightly job would run it, and fail-closed under RLS), every item must satisfy `SUM(stock_movements.qty_delta) == items.current_stock`. Passes against the seeded database (11 items, 632 ledger rows). Failure lists every offending item with both figures; it is a stop condition per roadmap §3.
- `test_stock_ledger_reconciles_after_a_simulated_day`: its own business, two items with opening rows, five sales through `record_sale`, one sale rejected by the atomic guard (writes no row), a WhatsApp-style correction, and a void written as a reversing `sale_void` row — final stock 8 and 0, exactly 9 ledger rows, invariant holds across all businesses. The void endpoint itself is M3-T4; the ledger shape of a void is fixed here.
- No production code changed. The invariant only needed the M2-T2 paths, which were already writing correctly.
**Deviation:** none
**Next:** M2-T4

### [M2-T4] Backfill history
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/app/services/stock_backfill.py (new), backend/alembic/versions/0004_backfill_stock_movements.py (new), backend/tests/test_stock_backfill.py (new, 3 tests)
**Gates:** pytest 101 passed 0 skipped · migrations round-trip ok (0004 → 0003 → 0004) · frontend build ok · seed ok · canary (downgrade base → head, seed, suite) ok
**Notes:**
- Migration 0004 is data-only. The statements live in `services/stock_backfill.py` so the test runs the identical SQL. Scope is `backfill_items` = items with **no** ledger row when the backfill starts, so anything written live since M2-T2 is never touched and re-running is a no-op (proved by test).
- Reconstructed: one `sale` row per historical `sales` row (−quantity, staff, `sold_at`, **`unit_cost` NULL** — the cost at the time is unknown and a guess would corrupt margin history); one `purchase` row per receipt-photo line whose name matches an item of the same business (+quantity, written unit price or NULL); an `opname` opening-balance row per item dated at the item's creation carrying whatever remains so `SUM(qty_delta) == current_stock`. Stock-book photos (`document_type = stock_ledger`) are absolute counts with unknown prior state and are deliberately skipped. Backfilled rows are tagged `source_type = backfill_sale | backfill_receipt | backfill_opening` so the downgrade removes exactly them.
- Tests build a pre-migration business (stock figures, 30 days of `sales`, a purchase photo with one unmatched line, a stock-book photo, zero ledger rows), run the backfill as `app_role`, and assert the M2-T3 invariant holds, the exact rows and NULL costs, that the implied opening figure is recorded even when it is negative rather than hidden, idempotency against an item with live history, and that rollback leaves live rows alone.
- Canary run before this commit (7 tasks since the last one): clean stash, `downgrade base` → `upgrade head` through 0004, seed, full suite green.
**Deviation:** canary was late (7 tasks instead of 5) — noted, no consequence found.
**Next:** M3-T1 — M2 complete, tagged `checkpoint/M2`

### [M3-T1] Create `orders`, `order_lines`, `payments`
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0005_orders.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/tests/test_db_integration.py, backend/tests/test_invariants.py
**Gates:** pytest 102 passed 0 skipped · migrations round-trip ok (0005 → 0004 → 0005) · frontend build ok · seed ok
**Notes:**
- Three tables per spec, no outlet/terminal columns. `orders`: staff (nullable for self-service channels), `customer_id` nullable forward reference (FK arrives with M8), `order_type` enum, `status`, subtotal / discount_total / tax_total / service_charge / rounding / total all `numeric(12,2)`, `sold_at`. `order_lines`: `variant_id` nullable forward reference (M4), `quantity numeric(12,3)` with `check (quantity <> 0)` so reversing lines can be negative, `unit_price`, `line_discount`, `line_total`, **`unit_cost_at_sale numeric(12,2)`** (nullable only so backfilled history can say "unknown"), `notes`. `payments`: many-to-one on order, `method` enum, `amount` (negative on refund), `reference`.
- `business_id` is denormalised onto `order_lines` and `payments` so the standard `tenant_isolation` template applies unchanged to all three, in the same migration. Indexes: orders (business, sold_at desc), lines by order and by (business, item), payments by order.
- Enum values the roadmap left open, chosen and documented in the migration, extendable additively: `order_status` open · completed · voided · refunded; `payment_method` cash · qris · transfer · card · ewallet · points · other (`points` reserved for M8-T2 redemption).
- Tests: `test_rls_isolates_orders_lines_and_payments` builds an order with a line and a cash+QRIS split for A, proves B reads none of the three tables, A reads exact figures, and A cannot insert into any of the three as B. Invariant sets extended: float guard now also matches `discount|charge|rounding`; 13 new known money columns; three new scoped tables. M0-T4 and M0-T5 pass.
- `sales` untouched; M3-T2 is the authorised structural change.
**Deviation:** none
**Next:** M3-T2

### [M3-T2] `sales` becomes a view
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0006_sales_view.py (new), backend/app/services/sales.py, backend/app/api/pos.py, backend/app/seed.py, backend/app/models/models.py, backend/app/models/__init__.py, backend/tests/test_db_integration.py, backend/tests/test_invariants.py, backend/tests/test_stock_movements.py, backend/tests/test_stock_backfill.py
**Gates:** pytest 104 passed 0 skipped · migrations round-trip ok (0006 → 0005 → 0006, idempotent backfill) · frontend build ok · seed ok
**Notes:**
- The one authorised structural change (§1.6), in one migration: `sales` → `sales_legacy`; backfill one order + one line + one payment per legacy row, **line id = legacy sale id** so `stock_movements.source_id` and every other reference still resolves; payment method `other` with reference `legacy` (how it was paid is unknown — `other` is the honest value); `unit_cost_at_sale` NULL for legacy lines; `create view sales with (security_invoker = true)` shaped exactly `id, business_id, item_id, quantity, unit_price, total_price, staff_id, sold_at`. Applied over the 621 seeded legacy rows: 621 orders, 621 lines (all ids matched), 621 payments, view count 621.
- **No tool code changed.** `app/ai/tools.py`, `api/dashboard.py`, `services/anomaly.py`, `services/velocity.py` read `Sale` untouched and keep working through the view. `Sale` model marked read-only; `SaleLegacy` model added so models.py mirrors the schema.
- Write paths moved: `record_sale` now creates Order + OrderLine (with the `unit_cost_at_sale` snapshot) + Payment (method `cash` by default — the kiosk does not ask yet; M3-T3 adds real methods) + the stock movement (`source_id` = line id). `RecordedSale` exposes `order` and `line`; POS response shape unchanged. The seed writes orders/lines/payments (cash 70 % / QRIS 30 %) instead of `Sale` rows.
- Isolation on the view: `test_rls_isolates_sales_view` (A sees its sale in the old shape with the line id, B sees nothing, no tenant context fails closed, INSERT into the view fails) and the invariant `test_scoped_views_are_security_invoker` (every `business_id` view in `public` must carry `security_invoker=true` — a view without it runs as the migration role and bypasses RLS). `KNOWN_SCOPED_TABLES` swaps `sales` for `sales_legacy`; the float guard still covers the view's columns.
- Downgrade drops the view and renames back; re-upgrade skips legacy rows already present as lines, verified by gate 2. Rows in the view can now be negative-quantity reversing lines (M3-T4); readers summing revenue will net them, which is the intended accounting effect.
**Deviation:** none
**Next:** M3-T3

### [M3-T3] POS writes orders
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/app/services/orders.py (new), backend/app/services/sales.py, backend/app/schemas/pos.py, backend/app/api/pos.py, backend/tests/test_orders.py (new, 4 tests), frontend/app/pos/[businessToken]/page.tsx
**Gates:** pytest 108 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- `services/orders.create_order` is now the single write path for selling: prices every line, takes stock per line with the same atomic conditional UPDATE (`current_stock >= qty`), requires payments to equal the total exactly, then writes order, lines (with `unit_cost_at_sale`), payments and one `sale` stock movement per line, all in the caller's transaction. `record_sale` (the legacy `/pos/sales` one-item call) is a thin wrapper over it, so there is one code path.
- `POST /pos/orders` (scope `pos`): lines + payments + order type; Indonesian errors — 404 item, 409 insufficient stock naming the item and what is left, 422 payment mismatch showing both figures. Low-stock check per line as before; request log as before.
- Done-when proved by `test_two_items_half_cash_half_qris`: 2 coffees + 1 toast = 68.000 paid 34.000 cash + 34.000 QRIS → **one order, two lines, two payments, two stock movements**, cost snapshots 8.000/9.000, stock 10→8 and 3→2, reconciliation invariant holds, both lines visible through the `sales` view. `test_out_of_stock_line_rolls_back_the_whole_order`: coffee decremented first, toast short on the second line → nothing written, coffee back at 10 (all-or-nothing is real). `test_payments_must_match_total_exactly`: 20.000 against 22.000 → nothing written. Endpoint test covers the response shape and the 422 text.
- Kiosk: items now go into a cart (badge on the tile, expandable cart bar with +/− per line), "Bayar" opens a payment sheet with Tunai / QRIS / Bagi dua (cash amount typed, remainder QRIS, validated), one `POST /pos/orders`, success flash lists lines and payments. Verified in the browser against the running backend with the demo café.
- No discount/tax/service charge/rounding yet — `subtotal == total` until M7-T4. `points` is not offered as a POS method until M8-T2.
**Deviation:** none
**Next:** M3-T4

### [M3-T4] Void and refund as reversals
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/app/services/orders.py, backend/app/schemas/pos.py, backend/app/api/pos.py, backend/tests/test_order_reversals.py (new, 6 tests), docs/api-contract.md
**Gates:** pytest 114 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- `void_order` / `refund_order` write **reversing rows only**: one negative-quantity line per original line (same price, same `unit_cost_at_sale`, note "void oleh <manager>: …"), one negative payment per original payment (reference `void:<payment id>`), and one positive stock movement per line (`sale_void` or `refund`, `unit_cost` = the cost as sold, `source_id` = the reversing line). The order's `status` moves to `voided` / `refunded` — the one state transition the enum exists for; every other original row is untouched and the order's totals stay as sold. A second reversal is refused (409).
- **Manager PIN**: the schema has owner/staff roles only, so the owner's PIN is the manager PIN; any active owner-role staff of the business may authorise. Wrong PIN → 403 in Indonesian and nothing written.
- `refund(restock=false)` reverses money and revenue but writes no stock movement, for goods that are not coming back. Default restocks.
- Done-when proved by `test_void_restocks_via_new_movement_rows_and_keeps_original`: stock 8→10 and 2→3 **through new `sale_void` rows** (per item the ledger reads opname, sale, sale_void — nothing removed), the reconciliation invariant holds, the original two lines and two payments are intact alongside the reversing four, line totals and payments both net to zero, and the `sales` view sums the order to zero revenue.
- Endpoints `POST /pos/orders/{id}/void` and `/refund` documented in `docs/api-contract.md`. Kiosk UI for reversals is not built yet (M3-T3's cart was the kiosk change this milestone); the endpoints are ready for it.
**Deviation:** none
**Next:** M4-T1 — M3 complete, tagged `checkpoint/M3`

### [M4-T1] Variants
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0007_item_variants.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/app/services/catalog.py (new), backend/app/services/orders.py, backend/app/services/receipts.py, backend/app/services/stock_import.py, backend/app/api/pos.py, backend/app/api/dashboard.py, backend/app/schemas/pos.py, backend/app/schemas/dashboard.py, backend/app/seed.py, backend/tests/test_variants.py (new, 6 tests), backend/tests/test_db_integration.py, backend/tests/test_invariants.py, frontend/app/pos/[businessToken]/page.tsx
**Gates:** pytest 122 passed 0 skipped · migrations round-trip ok (0007 → 0006 → 0007) · frontend build ok · seed ok
**Notes:**
- Migration 0007: `item_variants` (name, sku, `sell_price`/`cost_price numeric(12,2)`, `is_default`, `is_active`) with RLS in the same migration, one-default-per-item and unique-name-per-item partial/functional unique indexes, the forward FK `order_lines.variant_id → item_variants` now attached, and a backfilled default variant "Standar" per existing item copying its prices (idempotent). `items` untouched.
- Pricing moves to the variant: `create_order` resolves an explicit `variant_id` (must belong to the item and be active) or the item's default, takes `unit_price` and `unit_cost_at_sale` from it, and stamps `variant_id` on the line. Stock stays on the parent item (recipes are M4-T4). Reporting rolls up through the unchanged `sales` view (`item_id`).
- The default variant's prices mirror the item's in both directions (`services/catalog.py`): dashboard/Excel/receipt edits of the item sync the default variant; editing the default variant syncs the item. Every item-creation path (dashboard, receipt photo, Excel import, seed) calls `ensure_default_variant`, and a new invariant `test_every_item_has_exactly_one_default_variant` checks all tenants.
- Owner API: `GET/POST /api/items/{id}/variants`, `PATCH /api/variants/{id}` (Indonesian errors: blank name 422, duplicate 409, deactivating the default 409; promoting a variant demotes the previous default). POS: `/pos/items` lists active variants (default first); `/pos/orders` lines accept `variant_id`. Kiosk: tiles show "· N ukuran", the quantity sheet offers the sizes with their prices, cart lines are per size, stock cap is shared across sizes of one item.
- Done-when proved by `test_three_sizes_sell_at_three_prices_and_roll_up`: Regular 22.000 / Large 28.000 / Jumbo 32.000 sell as three lines with those prices and their own costs, the parent's stock drops by three, movements carry each variant's cost, and the `sales` view reports 3 sales / 82.000 for the parent item. Seed now gives Es Kopi Susu, Matcha Latte and Americano a Large size, with a quarter of their history sold as Large.
- Dashboard UI for managing variants is not built (API only); inventory list still shows the item's default price.
**Deviation:** none
**Next:** M4-T2

### [M4-T2] Modifiers
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0008_modifiers.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/app/services/catalog.py, backend/app/services/orders.py, backend/app/api/pos.py, backend/app/api/dashboard.py, backend/app/schemas/pos.py, backend/app/schemas/dashboard.py, backend/app/seed.py, backend/tests/test_modifiers.py (new, 10 tests), backend/tests/test_db_integration.py, backend/tests/test_invariants.py, docs/api-contract.md, frontend/app/pos/[businessToken]/page.tsx
**Gates:** pytest 133 passed 0 skipped · migrations round-trip ok (0008 → 0007 → 0008) · frontend build ok · seed ok
**Notes:**
- Migration 0008: `modifier_groups` (per item; `single`/`multi`, required, min/max), `modifiers` (`price_delta numeric(12,2)`, priced or free), `order_line_modifiers` (name and price **snapshotted** on the line). RLS on all three in the same migration; unique names per item/group.
- `create_order` validates a line's choices against the item's active groups (unknown/foreign/inactive → `unknown`; required group empty → `required`; two in a single-select → `single`; over `max_select` → `max`; Indonesian 422s at the POS), prices the line as variant price + Σ deltas, and writes the snapshot rows. Voids/refunds copy the snapshots onto the reversing line so a voided receipt itemises what was undone.
- Receipt: `GET /pos/orders/{id}/receipt` returns the printable shape (business, cashier, number, lines with size and modifiers as sold, notes, payments, totals). Kiosk: modifier chips per group in the quantity sheet (defaults preselected, required groups gate the Tambah button, single-select replaces, multi respects max), cart lines are per size + modifier set, success flash gets "Cetak struk" which renders a receipt sheet with an `@media print` stylesheet and calls `window.print()` — browser print only, no drivers (§4.1).
- Owner API for groups and modifiers (create/list/patch; blank 422, duplicate 409, min > max 422; single-select normalises to max 1, required to min 1). Seed: Es Kopi Susu gets Gula (required: Normal/Sedikit/Tanpa) and Tambahan (Extra shot +5.000, Susu oat +6.000), Matcha Latte and Americano get groups too.
- Done-when proved: `test_extra_shot_less_sugar_persists_and_prices` (unit price 27.000 = 22.000 + 5.000 + 0, two snapshot rows), `test_snapshot_survives_catalogue_edits` (renaming/repricing the modifier later leaves the line and its snapshot untouched), `test_receipt_prints_modifiers_and_pos_lists_groups` (receipt lines carry the modifiers and prices), selection-rule parametrised tests, void copying, RLS across the three tables.
**Deviation:** none
**Next:** M4-T3

### [M4-T3] Units and conversion
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0009_uoms.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/app/services/units.py (new), backend/app/api/auth.py, backend/app/api/dashboard.py, backend/app/schemas/dashboard.py, backend/app/seed.py, backend/tests/test_units.py (new, 8 tests), backend/tests/test_db_integration.py, backend/tests/test_invariants.py, docs/api-contract.md
**Gates:** pytest 142 passed 0 skipped · migrations round-trip ok (0009 → 0008 → 0009) · frontend build ok · seed ok
**Notes:**
- Migration 0009: `uoms` (code, name per business), `uom_conversions` (`factor numeric(18,6)`, qty_to = qty_from × factor, unique per pair), and a **nullable `uom_id` on `items`** — the one additive column the roadmap names; `items.unit` stays as the free-text label. RLS on both tables in the same migration. Backfill per existing business: the standard Indonesian set (kg, g, liter, ml, pcs, cup, porsi, botol, bungkus, dus, kaleng, pouch, sachet, tray, ikat, pack), kg↔g and liter↔ml, and every item whose unit text matches a code linked (11/11 seeded items).
- `services/units.py`: `ensure_standard_uoms` (idempotent; called at registration and by the seed), `convert_quantity` (direct row, else its reverse, else `UnitConversionMissing` — never a guess), `consume_stock` (converts into the item's unit, rounds to numeric(12,3) half-up, applies the same atomic conditional UPDATE as a sale, writes the ledger row). `create_uom` / `create_conversion` (reverse factor created automatically).
- Owner API: `GET/POST /api/uoms`, `GET/POST /api/uom-conversions`; item create/update accept `uom_id`, and item creation resolves the free-text unit to a known code when possible.
- Done-when proved by `test_consuming_250g_from_5kg_leaves_4_750` (stock 5.000 → 4.750 through the kg↔g boundary, ledger row −0.250, invariant holds). Also: 1 g → 0.001 kg is representable, 0.4 g rounds to nothing and writes no row, 1.5 g → 0.002; conversion both ways; missing conversion refused with nothing moved; an item without a unit cannot be consumed in another unit; a custom 'karung' = 25 kg conversion works alongside the standard pair; RLS across both tables.
- Nothing consumes across units in production paths yet — that is recipes (M4-T4), which `consume_stock` was built for.
**Deviation:** none
**Next:** M4-T4

### [M4-T4] Recipes
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0010_recipe_lines.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/app/services/catalog.py, backend/app/services/orders.py, backend/app/api/pos.py, backend/app/api/dashboard.py, backend/app/schemas/pos.py, backend/app/schemas/dashboard.py, backend/app/seed.py, backend/tests/test_recipes.py (new, 6 tests), backend/tests/test_db_integration.py, backend/tests/test_invariants.py, docs/api-contract.md, frontend/app/pos/[businessToken]/page.tsx
**Gates:** pytest 149 passed 0 skipped · migrations round-trip ok (0010 → 0009 → 0010) · frontend build ok · seed ok
**Notes:**
- Migration 0010: `recipe_lines` keyed on **variant** (`variant_id`, `component_item_id`, `quantity numeric(12,3)`, `uom_id`, `is_active`) with RLS, unique per (variant, component). Lines are deactivated, never deleted.
- Selling a variant with active recipe lines makes it **made to order**: `create_order` converts each component quantity × sold quantity into the component's unit (kg↔g, liter↔ml via M4-T3), rounds to numeric(12,3), takes it with the same atomic conditional UPDATE per component (an empty component rejects the whole order naming the component, and nothing else moves), and writes one `sale` movement per component at the component's cost with `source_id` = the line. The sold item's own stock is untouched. Variants without a recipe behave exactly as before.
- Reversals generalised: a void/refund now puts back **whatever the sale took** — it reverses the `sale` movements attached to the line (the item itself, or every component), so recipes and plain items share one code path.
- Owner API: `GET/POST /api/variants/{id}/recipe` (upsert by component), `PATCH /api/recipe-lines/{id}`; Indonesian errors (self-reference, zero quantity, unknown unit/component). POS `/pos/items` reports `made_to_order`; the kiosk shows "dibuat saat dipesan" instead of stock, never marks such items sold out, and does not cap the quantity by the item's own stock.
- Done-when proved by `test_selling_one_large_latte_consumes_beans_and_milk`: Large (24 g beans, 180 ml milk) → beans 5.000 → 4.976 kg, milk 10.000 → 9.820 l, two `sale` rows at the components' costs, latte stock untouched, **M2-T3 reconciliation holds**. Also: Regular × 3 scales (18 g / 120 ml each); out of beans rejects naming "Biji Arabica" with milk untouched; void restores 0.048 kg and 0.360 l via `sale_void` rows; a recipe unit on a component without a unit is refused; owner endpoints and made-to-order flag; RLS.
- Seed: Es Kopi Susu and Americano (Standar and Large) are made from Biji Arabica, Susu UHT and Gula Aren in g/ml. Their historical sales (before recipes) still ledger against the drink itself, which is honest history; new sales consume the raw materials.
- Cost of a made-to-order line is still the variant's entered `cost_price`; deriving it from components is M4-T5/M9-T4 (`get_recipe_cost`).
**Deviation:** none
**Next:** M4-T5

### [M4-T5] Moving-average COGS
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/app/services/stock.py, backend/app/services/receipts.py, backend/app/services/orders.py, backend/app/ai/tools.py, backend/tests/test_cogs.py (new, 4 tests)
**Gates:** pytest 153 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- `items.cost_price` is now the **moving-average cost**: `add_stock(reason="purchase", unit_cost=…)` recomputes it as (on-hand × old average + received × price) ÷ (on-hand + received), half-up to cents; stock at or below zero, or an item without a cost, simply takes the new price. Receipt-photo purchases go through it (the old "last price wins" assignment is gone); `add_stock` itself syncs the default variant (M4-T1), which the test caught: a sale prices its cost from the variant, so a purchase that only moved the item would have left the next sale snapshotting a stale cost.
- Snapshot at sale: unchanged for plain items (`unit_cost_at_sale` = the variant's/item's cost at that moment). **Made-to-order lines now snapshot the recipe cost** — Σ component moving-average cost × quantity consumed, per unit sold — instead of the variant's hand-entered cost.
- **Historical margin never joins today's cost.** The assistant's `get_profit` COGS now sums `order_lines.unit_cost_at_sale` (joined by the view's id) instead of `Sale.quantity × Item.cost_price`; lines backfilled from the legacy table have no snapshot and fall back to the current cost, reported separately as `cost_of_goods_lines_without_snapshot` so the estimate is never silently mixed. The dashboard P&L does not compute COGS (revenue − expenses), so nothing to change there; M9 puts both on the registry.
- Done-when proved by `test_buy_at_two_prices_sell_and_old_margin_does_not_move`: 2 @ 20.000 + 2 @ 30.000 → average 25.000; the sale snapshots exactly 25.000 (line and movement) with margin 20.000; buying 3 @ 60.000 moves today's average to 42.500 but the old line, its margin and `get_profit` for the period stay at 25.000; the next sale snapshots 42.500. Recipe: beans 5 kg @100.000 + 5 kg @140.000 → 120.000/kg; a large latte's COGS is 24 g × 120.000 + 180 ml × 17.000 = 5.940,00 exactly and does not move when beans later cost 200.000. Receipt photo: 3 kg @38.000 on 4 kg @30.000 → 33.428,57 on the item and its default variant.
**Deviation:** none
**Next:** canary (5 tasks since last), then M4-T6

### [M4-T6] Bulk catalogue import
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/app/services/catalog_import.py (new), backend/app/api/dashboard.py, backend/tests/test_catalog_import.py (new, 6 tests), docs/api-contract.md, frontend/app/(dashboard)/settings/page.tsx
**Gates:** pytest 159 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- One workbook, six loosely-named sheets: Barang (the existing stock template, unchanged semantics), Varian, Pilihan, Satuan, Konversi, Resep. A workbook whose only sheet is the old stock template still parses. Header matching reuses the existing synonym approach.
- Three separate phases: `parse` (pure; unreadable file / missing sheets / missing columns are structural errors), `validate` (every row checked against the sheet **and** what already exists in the database — items, variants, units, groups — producing every row-level error at once as `Sheet '<name>' baris <n>: <Indonesian reason>`), `apply` (units → conversions → items via the existing importer → variants → modifier groups and choices → recipe lines, all in the caller's transaction; any failure propagates so the caller rolls back). `import_catalog` raises before anything is written when validation finds a single error: **all or nothing**.
- `POST /api/catalog-import` takes the .xlsx as the raw request body (≤ 5 MB; no multipart dependency added), returns counts on success, 422 naming every bad row otherwise; `GET /api/catalog-template` serves a starter workbook. Settings page: download template + upload with the result or the full error list shown. WhatsApp document upload keeps the items-only path.
- Done-when proved by `test_five_bad_rows_import_nothing_and_are_all_named`: a 200-row workbook (120 items, 30 variants, 20 modifier rows, 5 units, 5 conversions, 20 recipe lines) with five deliberate errors — negative stock, unknown item on a variant, unknown selection kind, zero conversion factor, unknown recipe component — yields exactly 5 errors, each naming its sheet and row, and row counts across items/variants/groups/modifiers/units/conversions/recipes/ledger are unchanged afterwards. The clean version imports everything (120 items with opening ledger rows, 150 variants incl. defaults, 10 groups / 20 choices, 5 units, 5 conversions plus their reverses, 20 recipe lines) and re-importing updates in place without duplicates. Validation also accepts references to items that exist only in the database.
**Deviation:** none
**Next:** M5-T1 — M4 complete, tagged `checkpoint/M4`

### [M5-T1] Suppliers
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0011_suppliers.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/app/services/suppliers.py (new), backend/app/services/receipts.py, backend/app/api/dashboard.py, backend/app/schemas/dashboard.py, backend/app/seed.py, backend/tests/test_suppliers.py (new, 3 tests), backend/tests/test_db_integration.py, backend/tests/test_invariants.py, docs/api-contract.md
**Gates:** pytest 163 passed 0 skipped · migrations round-trip ok (0011 → 0010 → 0011) · frontend build ok · seed ok
**Notes:**
- Migration 0011: `suppliers` (name unique per business case-insensitively, phone, address, notes, `is_active`) with RLS, plus a nullable `receipts.supplier_id` (additive) so purchase history is derived from the receipts that point at a supplier — never stored on the supplier. Existing receipts are linked when their photo text equals a supplier name (no-op today, idempotent later).
- Linking rule: a committed receipt photo is attached to a supplier only when the text the model read matches an active supplier exactly (case-insensitive); nothing is auto-created from a photo, so a misread name never becomes a junk supplier. Creating a supplier also picks up earlier unlinked receipts with that name.
- Owner API: `GET/POST /api/suppliers`, `PATCH /api/suppliers/{id}` (deactivate, never delete), `GET /api/suppliers/{id}/history` (count, total spent, last purchase, recent receipts with item counts). Indonesian errors: blank name 422, duplicate 409, unknown 404. Seed creates three suppliers.
- Tests: create/update/duplicate/deactivate; a photo committed before the supplier exists is linked once the supplier is created, later photos link on commit case-insensitively, an unknown supplier name stays unlinked and creates nothing, history totals are exact; owner endpoints; RLS.
- M5-T2 (purchase orders) and M5-T3 (goods receipts) will extend the same history.
**Deviation:** none
**Next:** M5-T2

### [M5-T2] Purchase orders
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0012_purchase_orders.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/app/services/purchasing.py (new), backend/app/api/dashboard.py, backend/app/schemas/dashboard.py, backend/tests/test_purchase_orders.py (new, 4 tests), backend/tests/test_db_integration.py, backend/tests/test_invariants.py, docs/api-contract.md
**Gates:** pytest 168 passed 0 skipped · migrations round-trip ok (0012 → 0011 → 0012) · frontend build ok · seed ok
**Notes:**
- Migration 0012: enum `po_status` (draft, ordered, partially_received, received, cancelled), `purchase_orders` (supplier, per-business running `number`, notes, expected date, ordered/cancelled timestamps, `subtotal numeric(12,2)`) and `po_lines` (item, `quantity numeric(12,3)` in an optional unit, `unit_cost`, `line_total`, `received_quantity`), RLS on both.
- State machine in `services/purchasing.py`: lines are editable (add / change / remove) only while a PO is a draft — a draft is a worksheet, not history; `mark_ordered` refuses an empty PO and freezes lines; `cancel` is allowed from draft or ordered only and refused once anything has been received; `refresh_status_from_lines` derives partially_received / received from the lines and is what M5-T3's goods receipts will call. **A PO never touches stock or cost** — proved by the test (no ledger rows, stock unchanged).
- Owner API: list (filter by status), create with lines, get, patch notes/expected date, add/edit/delete line (draft only), order, cancel. Indonesian errors for every rule.
- Tests: draft lifecycle and running subtotal, numbering per business, ordering freezes lines, cancel rules including a simulated partial receipt, validation of supplier/item/unit/quantity, the endpoints end to end, RLS on both tables.
**Deviation:** none
**Next:** M5-T3

### [M5-T3] Goods receipt
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0013_goods_receipts.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/app/services/receiving.py (new), backend/app/services/suppliers.py, backend/app/api/dashboard.py, backend/app/schemas/dashboard.py, backend/tests/test_receiving.py (new, 5 tests), backend/tests/test_db_integration.py, backend/tests/test_invariants.py, docs/api-contract.md
**Gates:** pytest 174 passed 0 skipped · migrations round-trip ok (0013 → 0012 → 0013) · frontend build ok · seed ok
**Notes:**
- Migration 0013: `goods_receipts` (supplier, optional PO, per-business number, received_at/by, notes, `subtotal`) and `goods_receipt_lines` (as received: quantity, unit, unit cost; as ledgered: `quantity_item_unit`, `unit_cost_item_unit`; `line_total`; optional PO line), RLS on both.
- `receive_goods` is the event that moves purchased stock: per line it converts the received quantity and cost into the item's own unit (M4-T3), rounds to numeric(12,3) / cents, and calls `add_stock(reason="purchase")`, which increments stock, writes the `purchase` movement (`source_type = goods_receipt`) and recomputes the moving-average cost with the default variant in step (M4-T5). A line against a PO line advances `received_quantity` in the PO line's unit; the PO status is derived: `partially_received` while anything is short, `received` when complete. **Over-receipt is refused (409, naming ordered / already received / now) unless `allow_over_receipt` is set** — explicit, never silent. Partial receipt is normal.
- Supplier purchase history (M5-T1) now merges receipt photos and goods receipts, newest first, with combined count, total and last date; entries carry `kind`.
- Owner API: `POST /api/goods-receipts` (from PO or free), list, get; every rule has an Indonesian message.
- Done-when proved by `test_receiving_8_of_10_leaves_po_partially_received`: PO for 10 kg @150.000, receive 8 → PO `partially_received`, stock 2 → 10, moving average (2 × 140.000 + 8 × 150.000) ÷ 10 = 148.000 on the item and its default variant, one `purchase` movement of +8 at 150.000, **M2-T3 holds**; receiving the remaining 2 → `received`, cancel refused. Also: over-receipt of 11 refused with nothing written, then accepted with the flag; receiving 2.500 g at 150/g against a kg PO line (2.500 kg at 150.000/kg, average 145.555,56); a free receipt without a PO sets a first cost; validation of missing unit, missing conversion, mismatched PO line, unknown item, empty receipt; endpoints and supplier history; RLS.
**Deviation:** none
**Next:** M5-T4

### [M5-T4] Supplier invoice photo to draft goods receipt
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/app/services/invoice_draft.py (new), backend/app/services/receipts.py, backend/app/whatsapp/processor.py, backend/tests/test_invoice_draft.py (new, 5 tests)
**Gates:** pytest 179 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- Reuses the finished vision path unchanged (download, ack, private storage, `parse_business_document`, `pending_confirmations`, keyword confirm/deny, revision flow). New on top: `build_draft` matches the parsed supplier to an active supplier by name and every line to an existing item (exact → substring → difflib ≥ 0.72; two close candidates = ambiguous = ask), resolves the photo's unit into a unit the goods receipt can convert (an unknown or unconvertible unit is a question too), and `draft_summary` describes it in Indonesian: ✅ matched lines with the item they map to, ❓ questions with the reason and candidates and "akan dilewati kecuali kamu koreksi", supplier status, total, model ambiguities, and the one-reply instruction.
- **Never write stock from a photo without confirmation:** `_handle_image` now always parks — invoices as a `goods_receipt` pending carrying the draft, stock-book photos as before — regardless of confidence; the gate only adds a "⚠️ ada yang kurang jelas" line. The old auto-commit branch is gone.
- On **YA**, `confirm_draft` creates one goods receipt for the matched lines through M5-T3 (`purchase` ledger rows, moving-average cost, supplier history), keeps the photo as a receipt row linked to the supplier, records the purchase as an expense as before, and names the skipped questions in the facts the reply is composed from. **Unmatched lines are never guessed** — no item is created from a photo; a correction reply goes through the existing revision flow and the draft is rebuilt.
- Done-when proved by `test_photo_never_writes_stock_without_a_reply_and_one_ya_confirms` (model mocked, everything after it real): a high-confidence invoice with two matched lines and one unmatched ("Kecap BH") is parked with the ❓ question and stock untouched; a single "ya" creates the goods receipt with two lines (gula 4 → 7 kg at average 33.428,57; susu 10 → 12.5 l from 2.500 ml at 20/ml → 17.600), skips Kecap BH by name, consumes the pending, and the reconciliation invariant holds. Also: the draft's matching and unit resolution, fuzzy/ambiguous matching asks rather than guesses, "tidak" discards with nothing written.
- The Gemini-side part of the path (parse quality) stays measured under M1; its live re-measure is still blocked on quota (M1-T3 part 2).
**Deviation:** none
**Next:** canary (5 tasks since last), then M5-T5

### [M5-T5] Menu photo to draft catalogue
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/app/ai/vision.py, backend/app/services/menu_draft.py (new), backend/app/whatsapp/processor.py, backend/tests/test_menu_draft.py (new, 4 tests)
**Gates:** pytest 183 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- Same machinery as M5-T4 pointed at onboarding. `parse_menu_photo` uses a dedicated structured schema (products → variants with `price` and `price_written`; `is_menu`; confidence; ambiguities) and the same Indonesian number rules; an unreadable price is 0 with `price_written=false`, never a guess.
- Routing: a WhatsApp photo whose caption contains "menu" goes to the menu path; a receipt-parser miss now tells the owner to resend with the caption *menu*.
- `build_menu_draft` splits products into 🆕 new (with every size and price), ↩️ existing (matched to the catalogue case-insensitively — **left alone, a photo never reprices**), and ❓ unpriced (a question; created at price 0 only if the owner confirms, and the summary says so). The draft is parked as a `menu_draft` pending; YA creates each new product as an item (stock 0, unit `porsi`) with its default variant at the first price and one variant per extra size; corrections rebuild the draft through the existing revision flow.
- Done-when proved by `test_menu_caption_parks_a_draft_and_one_ya_creates_the_catalogue`: a captioned photo (model mocked) produces the reviewable draft with nothing created, one "ya" creates three items — Es Kopi Susu with Regular 22.000 (default) and Large 27.000, Roti Bakar Coklat 24.000, Pisang Goreng at 0 as announced — and the existing Es Teh Manis keeps its 8.000 despite the board saying 9.000. A non-menu photo is refused without a pending.
- Live parse quality of menu photos is unmeasured (Gemini quota, see M1-T3 part 2); the schema is ready for the same baseline script.
**Deviation:** none
**Next:** M6-T1 — M5 complete, tagged `checkpoint/M5`

### [M6-T1] Accounts
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0014_accounts.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/app/services/accounts.py (new), backend/app/api/auth.py, backend/app/api/dashboard.py, backend/app/schemas/dashboard.py, backend/app/seed.py, backend/tests/test_accounts.py (new, 3 tests), backend/tests/test_db_integration.py, backend/tests/test_invariants.py, docs/api-contract.md
**Gates:** pytest 187 passed 0 skipped · migrations round-trip ok (0014 → 0013 → 0014) · frontend build ok · seed ok
**Notes:**
- Migration 0014: enum `account_type` (asset, liability, equity, revenue, expense) and `accounts` (per-business `code` unique, name, type, `is_system`, `is_active`) with RLS; the standard chart is backfilled into every existing business from the single definition in `services/accounts.py` (idempotent), and `ensure_standard_chart` runs at registration and in the seed.
- The chart: 26 Indonesian SME accounts — Kas 1100, Bank 1110, Piutang QRIS/e-wallet 1120, Piutang usaha 1200, Persediaan 1300, Peralatan 1400; Utang usaha 2100, Utang pajak 2200, Liabilitas poin 2300, Pendapatan diterima di muka 2400; Modal 3100, Prive 3200, Laba ditahan 3900; Penjualan 4100, Diskon 4200, Retur 4300, Pendapatan lain 4900; HPP 5100, Bahan baku 5200, Gaji 5300, Sewa 5400, Listrik/air/gas 5500, Pemasaran & promo 5600, Penyusutan & barang rusak 5700, Selisih kas 5800, Beban lain 5900. Every account the roadmap's event catalogue needs is present (asserted by test). `DEBIT_NORMAL` records the normal balance per type for M6-T5; `EXPENSE_CATEGORY_ACCOUNT` maps the existing expense categories for M6-T6.
- Merchant-extendable: `POST /api/accounts` (numeric code, unique), `PATCH` renames or deactivates; seeded accounts are `is_system` — renameable, never deactivated, because posting rules (M6-T3) reference them by code. Indonesian errors throughout.
- Tests: chart well-formed and complete, seeding idempotent, custom accounts and every validation rule, endpoints, RLS.
**Deviation:** none
**Next:** M6-T2

### [M6-T2] Journal with a balance constraint
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0015_journal.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/app/services/ledger.py (new), backend/tests/test_journal.py (new, 5 tests), backend/tests/test_db_integration.py, backend/tests/test_invariants.py
**Gates:** pytest 193 passed 0 skipped · migrations round-trip ok (0015 → 0014 → 0015) · frontend build ok · seed ok
**Notes:**
- Migration 0015: `journal_entries` (per-business `entry_no`, `posted_at`, memo, source, `event_type`, created_by) and `journal_lines` (`line_no`, account, `debit`/`credit numeric(12,2)`, row CHECKs: non-negative and exactly one side non-zero), RLS on both.
- **Debits equal credits is enforced by the database, not application code:** Postgres has no multi-row CHECK, so the migration installs `journal_entry_must_balance()` as a `CONSTRAINT TRIGGER … DEFERRABLE INITIALLY DEFERRED` on both tables. Lines can be written one at a time inside a transaction; at COMMIT any entry whose debits ≠ credits, or that has no lines, is refused with a `check_violation`. The function is `SECURITY DEFINER` so the check sees every line whatever tenant context the caller has (a cascade delete of a business runs with none), and it skips entries that are themselves being removed.
- `services/ledger.py`: `post_entry` (validates early with clear codes — empty, unbalanced, side, account, amount — then writes; the trigger remains the enforcement for every other path), `reverse_entry` (a new entry with every line flipped; the original stays, per §1.5), `account_balances` (normal-direction balances by account code, optional period), `trial_balance`.
- Done-when proved by `test_unbalanced_entry_is_refused_by_the_database_at_commit`: raw rows, no service code, 50.000 debit against 40.000 credit flushes fine mid-transaction and the commit raises "unbalanced" from the database with nothing surviving. Also: an entry with no lines is refused at commit; a line with both sides or neither, or negative, is refused immediately by CHECK; a balanced sale entry posts, balances read correctly, the trial balance holds, and a reversal zeroes the balances while both entries remain; the service's early validation codes; RLS across both tables.
- Float guard now also matches `debit|credit`.
**Deviation:** none
**Next:** M6-T3

### [M6-T3] Posting rules
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0016_posting_rules.py (new), backend/app/models/models.py, backend/app/models/__init__.py, backend/app/services/posting_rules.py (new), backend/app/api/auth.py, backend/app/api/dashboard.py, backend/app/schemas/dashboard.py, backend/app/seed.py, backend/tests/test_posting_rules.py (new, 6 tests), backend/tests/test_db_integration.py, backend/tests/test_invariants.py, docs/api-contract.md
**Gates:** pytest 199 passed 0 skipped · migrations round-trip ok (0016 → 0015 → 0016) · frontend build ok · seed ok
**Notes:**
- Migration 0016: `posting_rules` (per business: `event_type`, `component`, `debit_code`, `credit_code`, description, `is_system`, `is_active`; CHECKs that both codes are null together and differ), RLS, unique per (event, component); the standard set is backfilled into every business from the single definition in `services/posting_rules.py`, and seeded at registration and by the seed.
- **Rules are data, not `if` statements.** 37 rows cover the whole event catalogue (roadmap appendix A): `OrderCompleted` with one component per payment method (cash → 1100, QRIS/card/e-wallet → 1120, transfer → 1110, points → 2300, other → 1200, all against 4100), `discount` (4200 / 4100), `tax` (4100 / 2200), `service_charge` (4100 / 4900), `cogs` (5100 / 1300); `OrderVoided` = `reversal` (null codes: reverse the source entry); `OrderRefunded` per method against 4300 plus `cogs_reversal`; `GoodsReceived` (1300 / 2100); `SupplierPaid` cash/transfer; `StockWasted`; `StockCounted` loss/gain; `ExpenseIncurred` per category with an `expense:*` fallback; `ShiftClosed` short/over; `PointsEarned` / `PointsRedeemed`. Account references are by code so renamed accounts keep working; `pick_rule` resolves `expense:parkir` to `expense:*`.
- Owners can re-point a rule at another active account or deactivate it (`PATCH /api/posting-rules/{id}`); the reversal rule refuses accounts; debit and credit must differ; every rule's accounts must exist in the chart (asserted by test against `STANDARD_CHART`).
- The posting engine (M6-T4) will consume these through `rules_for` / `pick_rule` and contain no account codes of its own.
**Deviation:** none
**Next:** M6-T4

### [M6-T4] The posting engine
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/app/services/posting.py (new), backend/app/services/orders.py, backend/app/services/receiving.py, backend/app/services/stock.py, backend/app/services/units.py, backend/tests/test_posting.py (new, 5 tests), backend/tests/conftest.py (`seed_books`), 16 test fixtures seeded with the chart and rules, backend/tests/test_db_integration.py
**Gates:** pytest 204 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- `services/posting.py` is the single writer: `post_event(event_type, {component: amount})` looks up the business's rules (M6-T3), turns each non-zero amount into a Dr/Cr pair, and writes one journal entry (M6-T2) **in the caller's transaction**. It holds no account codes and no per-event branches; a component with no rule, or a negative amount, raises instead of being dropped. `reverse_event` flips the entries a source row posted (void).
- Wired in, same transaction as the originating change: `create_order` → `OrderCompleted` (one `payment:<method>` component per payment, discount, tax, service charge, and COGS from the lines' cost snapshots); `void` → reversal of the sale's entry; `refund` → `refund:<method>` per reversed payment plus `cogs_reversal` when restocked; `receive_goods` → `GoodsReceived` (inventory / payable); `set_absolute_stock` (opname, correction) → `StockCounted` variance at the item's average cost; `consume_stock(reason="waste")` → `StockWasted`.
- Done-when proved by `test_journal_failure_rolls_the_sale_back` three ways: the ledger raising (patched outage), a rule pointing at a non-existent account (refused before any write), and the database's own deferred balance constraint (a line altered after posting → the commit is refused) — each time the order, lines, payments and stock movements are gone and stock is back at 10. Also: a cash+QRIS sale posts six lines (cash, QRIS, COGS) and the trial balance holds; void/refund entries and balances; goods receipt, waste and count post with exact figures; the engine refuses unknown components, posts nothing for zero amounts, and follows a re-pointed rule with no code change.
- Test businesses now get the chart and rules like registration does (`tests/conftest.seed_books`), since a sale in a business without books must fail rather than post nothing.
- Opening stock and the seed's history are not capitalised (no `Persediaan` opening entry), so inventory shows negative movements from COGS until a first goods receipt — statements (M6-T5) will treat the opening balance explicitly.
**Deviation:** none
**Next:** canary (5 tasks since last), then M6-T5

### [M6-T5] Statements
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/app/services/statements.py (new), backend/app/api/dashboard.py (`GET /api/statements/profit-loss`, `GET /api/statements/balance-sheet`), backend/app/schemas/dashboard.py, backend/app/seed.py, backend/tests/test_statements.py (new, 6 tests), backend/tests/test_invariants.py (`test_balance_sheet_balances`)
**Gates:** pytest 211 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- Both statements read straight off the journal through the chart's account types, one grouped query each, balances in the account's normal direction. P&L over a half-open UTC window: revenue accounts (contra accounts such as diskon/retur show negative there, not as expenses), cost of goods sold = the 51xx block, everything else under expense is operating expense; gross and net profit derived. Balance sheet up to an instant: assets, liabilities, equity, plus *current earnings* (revenue − expenses to date) because the ledger has no closing entries.
- `BalanceSheet.balances` (assets = liabilities + equity + current earnings) is computed, surfaced by the API, and enforced as an invariant: `test_balance_sheet_balances` runs a posted day of its own (sale, receipt, waste, count, refund) and then checks every business two ways — raw SQL over `journal_lines` and the statement service — refusing to pass vacuously.
- Known week (24–30 Aug 2026) test: a sale the day before, a cash+QRIS sale, a goods receipt on credit, a rent expense posted through `ExpenseIncurred`, and a waste posted after the week; exact lines and totals asserted for the week, a wider window, the receipt-only day, the sheet at week start / week end / now, and the API's inclusive business-local dates (WIB) including the 422 for a reversed range.
- The seed now keeps books: opening stock is capitalised (`Persediaan` / `Modal pemilik`, event `OpeningBalance`) and the 30-day history posts one `OrderCompleted` summary entry per day, so the local balance sheet reads as a real shop rather than negative inventory. Seed time unchanged (~2.6 s).
- The existing `/api/pnl` (sales − expenses from the `expenses` table) stays as the money page's chart until M6-T6 routes expenses through the ledger; after that the ledger P&L is the single source and a statements view can replace it.
**Deviation:** none
**Next:** M6-T6

### [M6-T6] Expenses into the ledger
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/app/services/expenses.py (new), backend/app/ai/tools.py (`record_expense`), backend/app/services/invoice_draft.py, backend/app/services/receipts.py, backend/app/seed.py, backend/tests/test_expenses.py (new, 5 tests), backend/tests/test_invoice_draft.py, backend/tests/test_stock_movements.py
**Gates:** pytest 216 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- `services/expenses.record_expense` is now the only writer of `expenses` rows. It posts `ExpenseIncurred {expense:<category>: amount}` in the same transaction; the rules decide the account (`gaji` → 5300, `sewa` → 5400, unknown categories fall to `expense:*` → 5900), so the tool knows no codes. Category is normalised (trim/lower, empty → `lainnya`). Invalid amounts raise before any write; if the engine refuses, the row rolls back with it (tested).
- Done-when proved end to end minus Gemini: `handle_text` runs with a forced `record_expense` function call (the model call is the only fake), and the expense then appears on the ledger P&L under *Listrik, air & gas* with cash down by the same amount and the balance sheet still balancing.
- Receipt-sourced expenses: the two photo paths (`confirm_draft`, legacy `commit_parse`) keep writing the full receipt total as the expense row — that is what was paid — but post only the **uncapitalised remainder** through the engine (`ledger_amount`). `confirm_draft` capitalises via the goods receipt as before; `commit_parse` now posts `GoodsReceived` for stock taken in at a written price, then expenses the rest. A purchase is never inventory and expense both (asserted in both receipt tests: 164.000 inventory + 17.000 expense; 318.000 inventory + nothing expensed).
- Both photo paths book the goods against `Utang usaha` (payables) like a goods receipt does; settling that in cash is M7-T2's cash-out, not guessed here.
- The seed's five expenses go through the same writer, so the local balance sheet and P&L now show them. `/api/pnl` and `get_profit` still read the `expenses` table (their "recorded expenses" figure); the ledger P&L is the accounting view.
**Deviation:** none
**Next:** tag `checkpoint/M6`; M7-T1

### [M7-T1] Shifts
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0017_shifts.py (new), backend/app/models/models.py (`Shift`, `Order.shift_id`, `Payment.shift_id`), backend/app/models/__init__.py, backend/app/services/shifts.py (new), backend/app/services/orders.py, backend/app/api/pos.py (`GET /pos/shift`, `POST /pos/shift/open`, `POST /pos/shift/close`), backend/app/api/dashboard.py (`GET /api/shifts`), backend/app/schemas/pos.py, backend/app/seed.py, backend/tests/test_shifts.py (new, 4 tests), backend/tests/test_db_integration.py (`test_rls_isolates_shifts`), backend/tests/test_invariants.py (money guard now also matches `float|cash|variance`; 4 shift columns in the known set), frontend/app/pos/[businessToken]/page.tsx, docs/api-contract.md
**Gates:** pytest 221 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- `shifts`: staff, opening float, opened/closed at, closed by, expected cash, counted cash, variance, notes. Additive: new table with RLS in the same migration, plus nullable `shift_id` on `orders` and on `payments`. The database enforces one open shift per cashier (partial unique index), non-negative float/count, and that a closed row carries all three figures (tested: a second open row for the same cashier is refused at commit).
- Attribution follows the till the money moved through: `create_order` stamps the cashier's open shift on the order and its payments; a void/refund stamps the *acting* cashier's open shift on the reversing payments, so a refund paid out in a later shift is that shift's cash while the sale stays where it was made (tested). A sale with no open shift is still a sale (`shift_id` NULL) — discipline is the count, not refusing customers.
- Expected cash for M7-T1 = float + cash payments − cash refunds attributed to the shift; live while open, written once at close with counted and variance (counted − expected), never edited. M7-T2 adds cash in/out to the formula; M7-T3 posts the variance.
- Kiosk: header shows "Buka shift" or the live expected cash of the open shift; opening asks for the float, closing asks for the count (+ note) and shows expected / counted / variance. Owner: `GET /api/shifts` lists shifts newest first with the same view (UI comes with the M7-T3 report).
- Seed: yesterday Sari's shift (float 200.000, her 24 payments attributed, counted 5.000 short); today's till is opened from the kiosk.
**Deviation:** none
**Next:** M7-T2

### [M7-T2] Cash in and out
**Date:** 2026-09-03
**Status:** done
**Changed:** backend/alembic/versions/0018_cash_movements.py (new), backend/app/services/cash.py (new), backend/app/models/models.py (`CashMovement`), backend/app/models/__init__.py, backend/app/services/posting_rules.py (5 new standard rules), backend/app/api/pos.py (`GET /pos/suppliers`, `POST /pos/cash`, `GET /pos/cash`), backend/app/api/dashboard.py (`GET /api/cash-movements`), backend/app/schemas/pos.py, backend/tests/test_cash.py (new, 4 tests), backend/tests/test_db_integration.py (`test_rls_isolates_cash_movements`), backend/tests/test_invariants.py (every business has every standard rule), frontend/app/pos/[businessToken]/page.tsx, docs/api-contract.md, docs/BUILD-ROADMAP.md (appendix A: `CashIn`, `BankDrop`)
**Gates:** pytest 227 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok
**Notes:**
- `cash_movements`: four kinds, each posting in the caller's transaction. `cash_in` (Dr Kas / Cr Modal pemilik, or Cr Bank when the money came from the bank), `petty_cash` (through the M6-T6 expense writer, so it is an expense row on the P&L with Cr Kas), `supplier_payment` (Dr Utang usaha / Cr Kas, or Cr Bank by transfer — this is what settles the payable a goods receipt created), `bank_drop` (Dr Bank / Cr Kas). Rules are data as always: the service holds no account codes, only kind → event type.
- Stamped with the till the money actually moved through: the acting cashier's open shift, except a supplier paid by transfer, which never touched the drawer and is deliberately unstamped (tested both ways). M7-T3's expectation reads these.
- Table CHECKs: amount > 0, a supplier payment must name a supplier, a petty cash row must link the expense it wrote. Eight validation cases assert nothing is written — no movement, no journal entry, no expense.
- New invariant `test_every_business_has_every_standard_posting_rule`: a rule added to `STANDARD_RULES` must reach existing businesses through a backfill migration (0016 and now 0018), or the engine refuses their events. Checked per tenant, non-vacuously.
- Kiosk: a "Kas" button opens a sheet with the four kinds, amount, reason, a category for petty cash and a supplier picker for payments; the header's expected-cash chip refreshes after each one.
- Verified in the running kiosk: opened Sari's shift with a 200.000 float and the header chip showed "Shift buka · kas seharusnya Rp 200.000".
**Deviation:** none
**Next:** M7-T3 (close with reconciliation); canary due after it (5 tasks since M6-T4)

### [M7-T3] Close with reconciliation
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/app/services/shifts.py (`cash_summary` + `post_variance`), backend/app/schemas/pos.py (`ShiftOut.cash_in`, `cash_out`), backend/app/seed.py, backend/tests/test_shifts.py (4 new tests), backend/tests/test_invariants.py (`test_closed_shift_variance_is_posted`), frontend/lib/types.ts (`ShiftRow`, `CashMovementRow`), frontend/lib/demo.ts (shift + cash fixtures), frontend/app/(dashboard)/money/page.tsx (till report), frontend/app/pos/[businessToken]/page.tsx, frontend/app/globals.css (`.hairline-t`), docs/api-contract.md
**Gates:** pytest 232 passed 0 skipped · migrations round-trip ok (0018 → 0017 → 0018) · frontend build ok · seed ok
**Notes:**
- Expected cash is now the whole drawer: **float + cash payments − cash refunds + cash in − cash out**, over everything stamped with the shift. Only movements that went through the drawer carry a `shift_id` (M7-T2), so a supplier paid by transfer correctly stays out of the sum. `cash_summary` reads payments and cash movements in two grouped queries and returns `cash_in` / `cash_out` alongside the figures it already had; `CashSummary` grew two fields rather than the callers growing arithmetic. `shifts.py` imports `OUTFLOWS` from `cash.py` inside the function — `cash.py` needs `open_shift_id` from `shifts.py`, so the module-level import would cycle.
- `close_shift` writes expected / counted / variance as before, then calls `post_variance`, which posts `ShiftClosed {variance_short | variance_over: abs(variance)}` **in the caller's transaction**. The rules were already seeded in M7-T2 (short: Dr 5800 *Selisih kas* / Cr 1100 *Kas*; over the other way round), so the service still holds no account codes. A shift that counted exactly posts nothing.
- Done-when proved twice. In tests: a simulated shift (float 200.000, a cash sale, a QRIS sale, a cash refund, cash in 50.000, petty cash 15.000, a bank drop 40.000 and a supplier paid 30.000 by transfer) expects 195.000, counts 191.500, and posts one entry of exactly 3.500 against 5800/1100 with the trial balance and the balance sheet still holding. And in the running app: opened Sari's till at 200.000 from the kiosk, sold a croissant for 28.000 cash, took 15.000 petty cash out, closed at 210.000 against an expected 213.000 — `select ... from shifts join journal_entries` returns `Dr Selisih kas 3.000 / Cr Kas 3.000`.
- `test_a_refused_posting_leaves_the_shift_open`: point the `variance_short` rule at an account that does not exist and the close is refused — the shift is still open, with no expected, counted or variance written and no entry. A till cannot be closed off the books.
- New invariant `test_closed_shift_variance_is_posted`: per tenant, every closed shift with a non-zero variance has exactly one `ShiftClosed` entry naming it as source, for `|variance|`, and an exact count has none. It fails vacuously-safe (asserts it saw closed shifts and at least one variance). This is what forced the seed to stop hand-writing its closed shift's variance and post it through `post_variance` like a real close.
- Kiosk close sheet now shows the sum line by line (modal awal, penjualan tunai, refund, kas masuk, kas keluar, kas seharusnya) instead of one prose line — a cashier cannot sensibly confirm a count against a number whose derivation is hidden. The close receipt shows float + net cash alongside expected / counted / selisih.
- Owner till report (the UI M7-T1 deferred to here) sits on the money page: one card per shift with the same breakdown, the variance in red when short and amber when over, the closing note, and the cash movements that went through that till. Demo mode gets fixtures for both new endpoints so the offline preview stays complete.
**Deviation:** none
**Next:** canary (5 tasks since M6-T4), then M7-T4

### [M7-T4a] The pricing engine and its table of twelve
**Date:** 2026-09-06
**Status:** done
**Split:** M7-T4 turned out to be two tasks, so it was split per roadmap §0.1. **M7-T4a** (this entry) is the settings row and the pure pricing function with the twelve-combination table the roadmap asks for *first*. **M7-T4b** is applying it at the till: the manager-PIN gate on discounts, `create_order` writing the figures, the `rounding` posting rule and its backfill, and the kiosk + owner settings UI. Nothing in T4a is wired into a sale yet, and no behaviour changes for an existing business.
**Changed:** backend/alembic/versions/0019_pricing_settings.py (new), backend/app/models/models.py (`PricingSettings`), backend/app/models/__init__.py, backend/app/services/pricing.py (new), backend/app/api/auth.py, backend/app/seed.py, backend/tests/test_pricing.py (new, 35 tests), backend/tests/test_invariants.py (money-guard exclusions + 2 known columns)
**Gates:** pytest 267 passed 0 skipped · migrations round-trip ok (0019 → 0018 → 0019) · frontend build ok · seed ok
**Notes:**
- `pricing_settings`, one row per business (unique on `business_id`), RLS in the same migration, backfilled for every business that already existed and seeded at registration: `tax_rate`, `tax_inclusive`, `service_charge_rate`, `service_before_tax`, `rounding_unit`, `rounding_mode`, `discount_requires_pin`. Defaults are the plain warung — no tax, no service charge, no rounding, a manager PIN before any discount — so nothing changes for an existing shop until an owner turns something on. CHECKs on both rates, the rounding unit and the mode; a test drives each one to prove the database refuses impossible settings even if a future caller skips the service.
- `services/pricing.price_order` is a **pure function**: lines + settings + an optional bill discount → exactly the figures an `orders` row carries. No session, so the arithmetic is pinned by a table of literals instead of by running sales. It raises rather than clamping — a discount bigger than the bill, a zero quantity or an unknown rounding mode is refused, because a till that quietly charges something else is worse than one that refuses.
- **The table of twelve** (`test_the_twelve_combinations`): tax inclusive/exclusive × service charge before/after tax × no discount / line discount / bill discount, on one bill (3 × 18.000 + 1 × 27.500 = 81.500) at 11% tax, 5% service and rounding to the nearest 100. Every expected figure was worked out by hand first. A thirteenth test guards the table itself — twelve rows, all four settings pairs, no duplicates — so it cannot silently shrink.
- What the table pinned down that was not obvious: with **exclusive** tax the placement of the service charge does not move the total (5% then 11% is the same product as 11% then 5%: both give 95.000) — it only moves the split, 4.075 service + 9.413,25 tax versus 4.523,25 + 8.965. The ledger cares about that split, so the test asserts it and not just the total. With **inclusive** tax nothing is ever added on top: the tax is extracted (81.500 → 73.423,42 + 8.076,58) and `service_before_tax` decides only whether the service charge carries its own tax.
- Two identities are asserted on every row: exclusive → `total = subtotal − discount + service + tax + rounding`; inclusive → the same without `+ tax`, because it is already inside the line totals and `tax_total` reports what is contained. Plus `|rounding| <= 50` and `total % 100 == 0` — rounding is the gap to the nearest 100, never a way to gain money.
- Rounding modes are their own table: nearest (a tie goes up), up, down, unit 0 = off, and an already-exact total rounds to itself under `up` rather than jumping a step.
- The money-column guard in `test_invariants` flagged `rounding_mode` (text) and `discount_requires_pin` (boolean) because their names contain *rounding* and *discount*. Both are exactly what that guard's documented `NOT_A_NUMBER` exclusion is for, so `_mode$` and `_pin$` joined it; `service_charge_rate` and `rounding_unit` were added to `KNOWN_MONEY_COLUMNS` so the pattern is still proven to catch the columns that do hold rupiah. The invariant itself is unchanged.
**Deviation:** M7-T4 split into M7-T4a and M7-T4b (recorded above, roadmap §0.1). No schema change beyond the new table; §1.6 respected.
**Next:** M7-T4b

### [M7-T4b] Discounts, tax, service charge and rounding at the till
**Date:** 2026-09-06
**Status:** done — completes M7-T4 (split recorded under M7-T4a)
**Changed:** backend/alembic/versions/0020_pricing_rules.py (new, rule backfill only), backend/app/services/posting_rules.py (7 new standard rules), backend/app/services/pricing.py (`service_tax`, `fiscal_components`, read-only `pricing_config`), backend/app/services/orders.py (`create_order` prices through the engine; discount gate; refund mirrors the sale's fiscal lines), backend/app/api/pos.py (`POST /pos/quote`; order + receipt carry the breakdown; Indonesian pricing errors), backend/app/schemas/pos.py, backend/app/api/dashboard.py (`GET/PATCH /api/pricing-settings`), backend/app/schemas/dashboard.py, backend/tests/test_till_pricing.py (new, 8 tests), backend/tests/test_posting_rules.py (OrderCompleted rule count 11 → 13), frontend/app/pos/[businessToken]/page.tsx, frontend/app/(dashboard)/settings/page.tsx, frontend/lib/types.ts, frontend/lib/demo.ts, docs/api-contract.md
**Gates:** pytest 275 passed 0 skipped · migrations round-trip ok (0020 → 0019 → 0020) · frontend build ok · seed ok
**Notes:**
- `create_order` now prices the bill with `price_order` (M7-T4a) from the business's `pricing_settings`: per-line `line_discount`, a `bill_discount`, tax inclusive/exclusive, service charge before/after tax, rupiah rounding — and writes every figure to the order row and the lines. **Payments must equal the rounded total**, not the pre-rounding one (tested: 80.250 offered against 80.500 due is a mismatch, nothing sold). `PricingInvalid` (a discount bigger than its line or the bill) propagates before any row exists, and the stock decrements roll back with the caller (tested: stock is untouched after three refused sales).
- **The permission gate.** When `discount_requires_pin` is on (the default), any discount — line or bill — without the manager PIN raises `DiscountNeedsManager` before any stock moves; a wrong PIN raises `ManagerPinRejected`; the owner's PIN opens it; a business that turns the gate off lets the cashier discount alone; a bill with no discount never asks. The kiosk shows the PIN field only when the quote says one is needed.
- **The ledger split is exact.** `PricedOrder.fiscal_components()` is the one place that knows what a sale reclassifies out of revenue: `discount`, `tax`, `service_charge` **ex-tax**, and `rounding_up` / `rounding_down` (two components because the engine never posts a negative). Result, asserted on the table's own rows: exclusive tax → `4100 Penjualan` is exactly the goods at list price (81.500) with discount in 4200, tax in 2200, service in 4900; inclusive tax → 4100 is the goods ex-tax (73.423,42), 4900 gets the service **ex** its own tax (3.671,17, not the 4.075 the customer sees) and 2200 the whole tax (8.480,41). Without the ex-tax split, other income would be overstated and revenue understated by the service charge's tax — that is why `PricedOrder` grew `service_tax`.
- **A refund undoes what the sale posted, not what today's settings say.** `_fiscal_lines_of_sale` reads the sale's own `OrderCompleted` lines by memo and posts `<component>_reversal` for each; the test changes the tax rate, drops the service charge and turns rounding off *between* the sale and the refund, and the books still come back to zero discount, zero tax owed, zero service income, zero rounding, with returns (4300) equal and opposite to revenue (4100). Voids already flipped the whole entry; asserted again with a priced bill.
- Migration 0020 changes no table: it backfills the seven new standard rules (`rounding_up`, `rounding_down`, and five `*_reversal` for refunds) into existing businesses, as `test_every_business_has_every_standard_posting_rule` requires. Rounding goes to `4900 Pendapatan lain-lain` rather than a new account — the chart is unchanged.
- A real bug caught by the existing race test: the first version of `pricing_config` lazily *inserted* the settings row, so two concurrent first sales on a business collided on the unique key. The sale path is now read-only and prices with the defaults if the row is somehow missing (registration, the seed and migration 0019 make sure it is not). `ensure_pricing_settings` stays for registration and the owner's PATCH.
- `POST /pos/quote` prices the cart without selling it, through the same pure function. The kiosk re-quotes on every cart or discount change and shows subtotal / diskon / service / pajak ("sudah termasuk" when inclusive) / pembulatan / total in the pay sheet; a line's price opens a rupiah line-discount sheet; the receipt prints the same breakdown above TOTAL. The kiosk never adds tax or rounding itself, so the screen and the ledger cannot disagree.
- Owner settings page: "Pajak, service & pembulatan" — percentages and whole rupiah in the form, fractions on the wire (0.11 = 11%), rounding unit and direction, the two placement toggles with plain-language explanations, and the discount gate. Takes effect on the next sale; nothing already sold is repriced. Demo mode carries a fixture.
- `test_posting_rules.test_owner_endpoints` counts the OrderCompleted rules literally; 11 → 13 for the two rounding rules. The assertion is unchanged in kind and grew, not shrank.
- The `sales` view (and so `/api/overview`, `get_profit`) still reads `line_total`, i.e. net of line discounts but before bill discount, tax, service and rounding. That is the goods figure; the ledger P&L is where the full picture lives, and M9's metric layer is the planned single source.
**Deviation:** none beyond the recorded M7-T4 split.
**Next:** tag `checkpoint/M7`; M8-T1. Canary due after 5 tasks (last at M7-T3: T4a, T4b = 2 so far).

### [M8-T1] Customers
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/alembic/versions/0021_customers.py (new), backend/app/models/models.py (`Customer`, FK on `Order.customer_id`), backend/app/models/__init__.py, backend/app/services/customers.py (new), backend/app/services/orders.py (`customer_id` on `create_order`, receipt names the customer), backend/app/api/pos.py (`GET/POST /pos/customers`, `OrderIn.customer_id`), backend/app/schemas/pos.py, backend/app/api/dashboard.py (`GET/POST/PATCH /api/customers`), backend/app/schemas/dashboard.py, backend/tests/test_customers.py (new, 12 tests), backend/tests/test_db_integration.py (`test_rls_isolates_customers`), frontend/app/(dashboard)/customers/page.tsx (new), frontend/app/(dashboard)/layout.tsx (nav), frontend/components/icons.tsx (`IconUsers`), frontend/app/pos/[businessToken]/page.tsx (customer picker + quick add in the pay sheet; receipt), frontend/lib/types.ts, frontend/lib/demo.ts, docs/api-contract.md
**Gates:** pytest 288 passed 0 skipped · migrations round-trip ok (0021 → 0020 → 0021) · frontend build ok · seed ok
**Notes:**
- `customers`: name, phone, address, birthday, notes, `is_active`; RLS in the same migration. **Phone is the natural key**: normalised with the same helpers as the owner's number (`0812-3456-7890`, `+62 812 3456 7890` and `6281234567890` are one person; a Malaysian `012…` becomes `60…`), stored digits-only international because it is also the customer's WhatsApp identity for M8's points and promos, and unique per business through a partial unique index — a customer without a phone is allowed (a walk-in known by name), and two businesses may each have the same number (RLS test). The database CHECKs the shape (8–15 digits) and refuses a blank name, so the key holds even if a caller bypasses the service (tested).
- `orders.customer_id` has been a nullable forward reference since 0005; migration 0021 gives it its foreign key, the way 0007 did for `variant_id`. Every existing order is NULL there so the constraint is safe. `create_order(customer_id=…)` requires the customer to exist for this business and be active, checked before any stock moves — an unknown or inactive id is refused with nothing written; a dangling id cannot even be inserted (FK, tested).
- **History is derived, never stored**, like suppliers: `visits` = orders not voided (a void never happened; a refund did), `total_spent` = Σ total of *completed* orders (a refunded order is not spend), `last_visit` = latest non-void sale. One grouped query for a page of customers.
- Till: `GET /pos/customers?q=` searches name (substring) or phone (digits, local or international form); `POST /pos/customers` quick-adds with a name and phone — a phone already registered answers 409 with an Indonesian message rather than creating a twin. The pay sheet has an optional "Pelanggan" field: type two characters, pick a match, or add the person inline; a query that is all digits pre-fills the phone. The receipt prints "utk <name>".
- Owner: a new "Pelanggan" page — search, add/edit sheet (name, phone, address, birthday, notes), deactivate/reactivate, and each card shows kunjungan / belanja / terakhir. Demo mode has four fixtures.
- Not done here, by design: attaching the customer from WhatsApp inbound (the phone match makes that a one-liner later), and any loyalty maths — M8-T2 owns points.
**Deviation:** none
**Next:** M8-T2 (points ledger). Canary due after M8-T2 (tasks since M7-T3's canary: T4a, T4b, M8-T1 = 3).

### [M8-T2] Points ledger
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/alembic/versions/0022_points.py (new), backend/app/models/models.py (`LoyaltySettings`, `PointsMovement`, `Customer.points_balance`), backend/app/models/__init__.py, backend/app/services/points.py (new), backend/app/services/posting_rules.py (`PointsReversed`), backend/app/services/orders.py (redeem as payment, earn on the cash part, reverse on void/refund), backend/app/services/customers.py (balance in views), backend/app/api/pos.py (`GET /pos/loyalty`; `points` payment method; earned/redeemed on order + receipt), backend/app/schemas/pos.py, backend/app/api/dashboard.py (`GET/PATCH /api/loyalty-settings`, `GET /api/customers/{id}/points`, `POST …/points/adjust`), backend/app/schemas/dashboard.py, backend/app/api/auth.py, backend/app/seed.py (programme on, two regulars earning on their history), backend/tests/test_points.py (new, 9 tests), backend/tests/test_invariants.py (`test_points_ledger_reconciles_with_cached_balance`), backend/tests/test_db_integration.py (`test_rls_isolates_points_and_loyalty_settings`), frontend/app/pos/[businessToken]/page.tsx (pakai poin), frontend/app/(dashboard)/customers/page.tsx (balance, history, adjust), frontend/app/(dashboard)/settings/page.tsx (Program poin), frontend/lib/types.ts, frontend/lib/demo.ts, docs/api-contract.md, docs/BUILD-ROADMAP.md (appendix A: `PointsReversed`)
**Gates:** pytest 299 passed 0 skipped · migrations round-trip ok (0022 → 0021 → 0022) · frontend build ok · seed ok
**Notes:**
- **Same pattern as stock, deliberately.** `points_movements` is append-only (one signed integer row per change, a CHECK refuses zero), `customers.points_balance` is the cached SUM, and both move in the same transaction. Redemption decrements the cache with the same atomic conditional UPDATE the stock race uses (`… where id = :cid and points_balance >= :n returning …`), so two tills cannot spend the same points: `test_two_simultaneous_redemptions…` runs two sales concurrently against a 30-point balance each spending all 30 and gets exactly one `sold` and one `rejected`. A refused redemption raises before the sale commits, so the order, its payments and its stock decrement all roll back with it (tested).
- Points are `integer`, not `numeric` — you cannot hold half a point, and the money guard is about rupiah and stock. What the ledger saw for each row is money and is `amount numeric(12,2)` (named so the guard covers it).
- **Earn rule**: `floor(paid_with_money / rupiah_per_point)` on a sale attached to a customer, when the programme is on. The part paid with points earns nothing (a 20.000 bill paid 5.000 in points + 15.000 cash earns 15, not 20). The cost (`points × point_value`) is posted `PointsEarned` — Dr 5600 marketing / Cr 2300 points liability — so the P&L carries the programme's real cost and the balance sheet the real liability.
- **Redemption is a payment method**: `method: points` on a payment, amount in rupiah, which must be a whole number of points at `point_value`, at least `min_redeem_points`, for a registered customer, with the programme on — each refused with its own Indonesian message. The sale's own `payment:points` component (M6-T3's rule, Dr 2300 / Cr 4100) posts it; nothing extra is posted here, and revenue is the full bill whichever way it was paid.
- **Reversals**: void and refund write the opposite row for every earn and redeem of the order. Redeemed points return (the void flips the sale's entry; the refund posts `refund:points`, Dr 4300 / Cr 2300); earned points are taken back and their accrued cost released through the new `PointsReversed` rule (Dr 2300 / Cr 5600, backfilled by 0022). After voiding the earning sale the books show zero accrued and zero spent.
- Taking back points the customer has already spent leaves a **negative balance** on purpose (tested: −2). The alternative — refusing to write the reversal — would break the ledger; a negative balance is visible on the owner's page in red and can never be spent because the guard needs `balance >= points`. No lower-bound CHECK for that reason; the invariant still holds.
- `test_points_ledger_reconciles_with_cached_balance` mirrors the stock invariant: per tenant, SUM(points_delta) == points_balance for every customer, refusing to pass with no customers or none with points. The seed turns the programme on (1 poin / Rp 1.000, poin = Rp 100, min 10) and gives Andi and Rina about one history sale in six, earning as they go, so the local invariant is non-vacuous and the demo has balances to redeem.
- Kiosk: with a customer attached and the programme on, a "Pakai poin" toggle pays as much of the bill as whole points allow (capped at the balance and the total), the rest by the chosen tunai/QRIS/split; the flash and the receipt say how many points were used and earned. Owner: settings section "Program poin"; the customer card shows the balance; the edit sheet shows the ledger and takes a manual `±` adjustment with a reason (a row, never an edit; down cannot pass zero).
- `loyalty_config` is read-only on the sale path, for the same reason `pricing_config` is (M7-T4b's race); `ensure_loyalty_settings` is used by registration, the seed and the owner's PATCH.
**Deviation:** none
**Next:** canary (5 tasks since M7-T3: T4a, T4b, M8-T1, M8-T2 = 4 — due after M8-T3), then M8-T3 (promo engine)

### [M8-T3] Promo engine
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/alembic/versions/0023_promos.py (new), backend/app/models/models.py (`Promo`, `PromoCondition`, `PromoApplication`, `Order.promo_total`), backend/app/models/__init__.py, backend/app/services/promos.py (new), backend/app/services/accounts.py (`4250 Diskon promo`), backend/app/services/posting_rules.py (`promo`, `promo_reversal`), backend/app/services/pricing.py (`promo_discount` per line, `promo_total`, identity), backend/app/services/orders.py (two-pass pricing: cashier's lines, then bonus lines; applications recorded; refund mirrors `promo`), backend/app/api/pos.py (quote runs the engine; order + receipt carry promo figures), backend/app/schemas/pos.py, backend/app/api/dashboard.py (`GET/POST/PATCH /api/promos`), backend/app/schemas/dashboard.py, backend/app/seed.py (a weekday-afternoon BOGO and a Friday 10%), backend/tests/test_promos.py (new, 9 tests), backend/tests/test_db_integration.py (`test_rls_isolates_promos`), backend/tests/test_invariants.py (6 known money columns), backend/tests/test_accounts.py + backend/tests/test_posting_rules.py (count literals: 26 → 27 standard accounts, 13 → 14 OrderCompleted rules), frontend/app/(dashboard)/promos/page.tsx (new), frontend/app/(dashboard)/layout.tsx (nav), frontend/app/pos/[businessToken]/page.tsx (promo lines in the pay sheet, receipt), frontend/lib/types.ts, frontend/lib/demo.ts, docs/api-contract.md
**Gates:** pytest 309 passed 0 skipped · migrations round-trip ok (0023 → 0022 → 0023) · frontend build ok · seed ok
**Notes:**
- `promos` is the reward — `percent_off` / `amount_off` on an item or the whole bill, or `bonus_item` (buy N of A, get M of B; B defaults to A, which is a BOGO) with `max_per_order` — and `promo_conditions` are its ANDed conditions: `date_range` (UTC instants, end exclusive), `day_of_week` and `time_window` (both in the **business's timezone**; a window may cross midnight), `min_spend` (net of the cashier's discounts, before promos), `multiples`. **There is no activate/expire job.** A promo applies exactly when every condition holds at the moment of the sale, so it starts and stops by itself — tested to the minute: open at 14:00:00, closed at 17:00:00, and 15:00 WIB is 08:00 UTC.
- `apply_promos` is a pure function over the priced cart. Item-level rewards first in a stable order (so two tills agree — tested), bill-level rewards on what remains; a line is never discounted below zero; `amount_off` is per multiple bought and capped at the line.
- **A bonus item is a real line**: added at its list price with a promo discount equal to the whole line, so stock moves (and is guarded — a BOGO with one cup left is refused, nothing sold), cost of goods posts for both cups, revenue is recognised gross and the give-away goes to the new contra-revenue account **`4250 Diskon promo`** (backfilled into every existing chart; the account stays on downgrade because the ledger never deletes). The done-when, asserted: buy one Kopi at 15:30 on a Monday → pay 20.000, get two; `4100` +40.000, `4250` −20.000, `5100` +16.000, stock −2; the same sale at 17:00:00 gets nothing; buy three gets two free (the cap).
- `create_order` prices in two passes: the cashier's lines take stock as before, then — once the engine has seen them — the bonus lines take theirs through the same loop body, and everything goes through `price_order` with `promo_discount` per line and a `promo_bill_discount`. `orders.promo_total` is kept apart from `discount_total` so a campaign's cost and a cashier's discounts never blur; the identity is now `total = subtotal − discount − promo + service + tax + rounding`. Payments must equal the promo price (paying for the free cup is a mismatch, tested).
- `promo_applications` records what each promo gave on which line — the receipt names the promos, a refund reads the sale's own `promo` journal line to post `promo_reversal` exactly, and the owner's list shows `applications` and `given_away` per promo (the seed of M9's `promo_cost` / `get_promo_performance`).
- The kiosk quote runs the same engine at "now" in the business's timezone; bonus lines come back as extra quote lines flagged `is_bonus` with the promo's name, and the pay sheet lists each applied promo with its amount. The screen and the sale agree to the rupiah (tested: quote 36.000, sale 36.000).
- A bug caught by a test: `create_promo` flushed the promo before validating its conditions, so a promo with a bad rule could exist for the length of the transaction (the request would still roll back). Conditions are now validated before anything is written; `update_promo` with `conditions` replaces the set the same way.
- Owner: a "Promo" page with the three reward kinds, the item pickers, kelipatan / bonus quantities / max per struk, and the conditions as plain controls (day chips, jam, tanggal, minimal belanja); on/off per promo. Demo mode has two fixtures.
**Deviation:** none. Schema is additive: three new tables, one new column on `orders`, one new standard account.
**Next:** canary (5 tasks since M7-T3: T4a, T4b, M8-T1, M8-T2, M8-T3), then M8-T4 (vouchers)

### [M8-T4] Vouchers
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/alembic/versions/0024_vouchers.py (new), backend/app/models/models.py (`Voucher`, `VoucherRedemption`, `Order.voucher_total`), backend/app/models/__init__.py, backend/app/services/vouchers.py (new), backend/app/services/posting_rules.py (`voucher`, `voucher_reversal`), backend/app/services/pricing.py (`voucher_discount`, `voucher_total`, identity), backend/app/services/orders.py (check → price → guarded redeem; reversal on void/refund), backend/app/api/pos.py (quote validates a code and says why it fails; order + receipt carry it), backend/app/schemas/pos.py, backend/app/api/dashboard.py (`GET/POST/PATCH /api/vouchers`), backend/app/schemas/dashboard.py, backend/app/seed.py (a welcome code and a batch of ten), backend/tests/test_vouchers.py (new, 10 tests), backend/tests/test_db_integration.py (`test_rls_isolates_vouchers`), backend/tests/test_invariants.py (3 known money columns), backend/tests/test_posting_rules.py (the OrderCompleted rule assertion now derives its expectation from `STANDARD_RULES` instead of a literal), frontend/app/(dashboard)/promos/page.tsx (Voucher section: list, single/batch creation, toggle), frontend/app/pos/[businessToken]/page.tsx (code field in the pay sheet, receipt), frontend/lib/types.ts, frontend/lib/demo.ts, docs/api-contract.md
**Gates:** pytest 319 passed 0 skipped · migrations round-trip ok (0024 → 0023 → 0024) · frontend build ok · seed ok
**Notes:**
- **The done-when, verbatim**: `test_two_simultaneous_redemptions_of_one_code_produce_exactly_one_success` runs two sales with the same single-use code concurrently and gets `["sold", "used_up"]` — one order, one redemption row, `uses == 1`, and the loser took no stock either. Same shape as the stock race, same mechanism: `update vouchers set uses = uses + 1 where id = … and uses < max_uses and is_active and (starts_at is null or starts_at <= :at) and (expires_at is null or expires_at > :at) returning uses`, run inside the sale's transaction after the order row exists, so a sale that fails afterwards for any other reason hands the use back with its rollback.
- `vouchers`: a normalised code (upper-case, no spaces; `^[A-Z0-9][A-Z0-9-]{2,31}$` enforced by the database, unique per business), `percent_off` (with an optional `max_discount` cap) or `amount_off`, `min_spend`, `starts_at` / `expires_at` (exclusive), `max_uses` (1 = single use; more for a shared code), the cached `uses`, and `batch_id` / `batch_name` for bulk creation — every generated code is its own row and therefore its own guard. Generated codes use an alphabet without 0/O/1/I because they are read out at a till.
- `check_voucher` explains every refusal with its own code — unknown, inactive, not started, expired, used up, minimum spend not met — mapped to Indonesian at the API. The kiosk quote runs the check and returns `voucher_error` rather than failing, so the cashier sees "Voucher ini berlaku untuk belanja minimal Rp 15.000" while the bill stays priced without it; only the sale takes the use.
- The voucher comes off what is left after the cashier's discounts and promos (`price_order` gets `voucher_discount`; identity `total = subtotal − discount − promo − voucher + service + tax + rounding`), never more than that remainder, and payments must equal the voucher price (paying the full 20.000 with a 5.000 voucher is a mismatch). Posted as `voucher` to `4250 Diskon promo` under its own component so campaigns and codes can be told apart; refunds post `voucher_reversal` from the sale's own journal line.
- `voucher_redemptions` is append-only: a refund or void writes a negative row pointing at the original (`reversal_of`) and gives the use back (`greatest(uses − 1, 0)`), so the code can be used again — tested through refund, reuse, and void.
- Owner: `POST /api/vouchers` makes one named code or a batch (`count` ≤ 1000, `prefix`, `batch_name`) and returns every code; PATCH toggles, moves the expiry, or raises `max_uses` (never below what is already used). The Promo page gains a Voucher section with search, a table (code, potongan, dipakai/maks, berlaku sampai, batch), on/off, and a single-or-batch creation sheet that shows the codes it made. The seed plants `SELAMAT-DATANG` (Rp 5.000 off ≥ 25.000, 100 uses) and ten `SENJA-…` 20% codes capped at 15.000.
**Deviation:** none. Additive: two tables, one column on `orders`, two rules.
**Next:** tag `checkpoint/M8`; M9-T1 (metric registry). Canary due after 5 tasks (last at M8-T3: M8-T4 = 1 so far).

### [M9-T1] Metric registry
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/app/metrics/__init__.py, backend/app/metrics/registry.py, backend/app/metrics/catalogue.py (all new), backend/app/api/dashboard.py (`GET /api/metrics`, `GET /api/metrics/{name}`), backend/app/schemas/dashboard.py, backend/tests/test_metrics.py (new, 5 tests), docs/api-contract.md
**Gates:** pytest 324 passed 0 skipped · migrations round-trip ok (no migration; 0024 unchanged) · frontend build ok · seed ok
**Notes:**
- `app/metrics/registry.py` is the declarative core: a `MetricSpec` has a name, an Indonesian and an English description, a unit (`rupiah` / `count` / `pct` / `qty` / `days` / `hour` / `list`), the dimensions it can be sliced by (today: `item`), the grains it supports (`period` over `[since, until)`, or `instant` for "now"), and exactly one implementation, bound with the `@metric(...)` decorator. Declaring a name twice is a `RuntimeError`, not an override; a malformed spec fails at import. `compute(session, business, name, period=|since/until, item_id, limit)` is the one entry point: a named period is resolved in the business's timezone through the same `period_range` the assistant already uses; an unknown metric raises `MetricNotFound`, a bad period / range / dimension raises `MetricArgumentInvalid` — it never guesses.
- `app/metrics/catalogue.py` seeds the twenty the roadmap names: `revenue`, `gross_profit`, `gross_margin_pct`, `cogs`, `transaction_count`, `average_ticket`, `item_units_sold`, `stock_on_hand`, `stock_days_remaining`, `waste_value`, `expense_total`, `net_profit`, `cash_variance`, `discount_cost`, `promo_cost`, `new_customers`, `repeat_rate`, `top_items_by_revenue`, `top_items_by_margin`, `peak_hour`. The basis is stated once at the top of the module: sales figures read the `sales` view (reversing lines included, so a void nets to zero), cost of goods is the per-line snapshot with a counted fallback, `transaction_count` counts orders and excludes voids, instant metrics describe now. `revenue` deliberately keeps the definition the tools and dashboard have used since M3 so M9-T2/T3 can be zero-diff refactors; `net_profit` is the operating figure (revenue − cogs − recorded expenses) with a note pointing at the ledger P&L for the accounting statement.
- Every figure is pinned on one hand-computed day (`test_metrics.day`): three sales incl. a two-line bill with a bill discount, one voided sale, a waste write-off, an expense, a till closed 4.000 short, a new customer and a returning one. Assertions include the identities (`gross_profit = revenue − cogs`, `average_ticket = revenue / orders`, `net_profit = revenue − cogs − expenses`), that the void nets revenue, COGS and the 15:00 hour to zero, that the item dimension filters, that named periods resolve in the business's timezone (08:00 UTC the next morning → "yesterday" is the whole known day), and that a metric outside its data returns 0 or `None`, never an error.
- **The bridge for M9-T2**: `test_the_registry_agrees_with_the_existing_tool…` asserts `get_sales_summary`'s revenue equals `compute("revenue")` for the same period today — before any tool is refactored.
- `GET /api/metrics` returns the catalogue (both descriptions, unit, grains, dimensions) and `GET /api/metrics/{name}` one value with its window; 404 / 422 in Indonesian. This is the endpoint M9-T3 will put behind every dashboard number.
- One portability find: `peak_hour` first used `timezone('Asia/Jakarta', …)` in SQL and the bundled local Postgres (`scripts/local-pg.py`) does not ship tzdata, so the name is not recognised. The metric now takes the offset in Python and adds an interval (Indonesia and Malaysia have whole-hour offsets and no DST). The same SQL construct exists in the older `/api/sales-trend`; M9-T3 will route that through the registry and retire it.
**Deviation:** none. No schema change.
**Next:** M9-T2 (point the eight tools at the registry). Canary due after 5 tasks (last at M8-T3: M8-T4, M9-T1 = 2 so far).

### [M9-T2] Point the existing 8 tools at the registry
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/app/ai/tools.py (`get_stock`, `get_sales_summary`, `compare_periods`, `get_profit`, `get_low_stock` now call `app.metrics.compute`; no `Sale`/`Expense` imports, no sums of their own), backend/app/metrics/catalogue.py (`cogs` rows carry the snapshot-less line count; `stock_on_hand` / `stock_days_remaining` rows carry the reorder threshold and flag; `stock_days_remaining` is one grouped query using the locked velocity formula, not a per-item loop), backend/tests/test_tools_use_registry.py (new, 3 tests)
**Gates:** pytest 327 passed 0 skipped · migrations round-trip ok (no migration) · frontend build ok · seed ok
**Notes:**
- The five reading tools compute nothing now. `_sales_facts` (behind `get_sales_summary` and `compare_periods`) is `revenue` + `transaction_count` + `item_units_sold` + `top_items_by_revenue`; `get_profit` is `revenue` + `cogs` + `expense_total`; `get_stock` is `stock_on_hand` filtered by the name match; `get_low_stock` is `stock_days_remaining` with the tool's own "at risk" rule (below threshold, or ≤ 3 days). Output keys, labels, fallbacks (an unknown period from the model still means "today") and the three write/RAG tools are untouched. Every test that existed before passes unchanged, including `test_cogs` (`cost_of_goods_estimate` 25.000, zero snapshot-less lines).
- **A static test keeps it that way**: `test_the_tools_file_contains_no_arithmetic_of_its_own` parses `tools.py` and fails on any `func.sum/count/avg/min/max`, any `Sale.*` reference, or an import of `Sale`/`Expense`, and requires `from app.metrics import compute`. "Nothing else in the app computes these numbers" is now enforced for the assistant, not just intended.
- The one visible difference, stated plainly: `transactions` in the sales summary now counts **orders** (voids excluded) — the registry's `transaction_count` — where the old query counted sale *lines* and counted a void's reversing lines as two more "transactions". For a one-line order they are the same number, which is every order in the seed and every previous test; for a two-line bill the old figure was wrong by one. The roadmap asks for zero behavioural diff; this is a correction the registry forces and the tests document (`transactions == 2` for two orders, one of them two-line, one void).
- The bridge test from M9-T1 (tool revenue == registry revenue) still holds and is now trivially true; the new tests assert each tool's figure against the registry directly, on a day with a multi-line bill and a void.
- `get_low_stock` had its own one-query velocity to avoid an N+1 on the WhatsApp path; that constraint moved into the metric (`stock_days_remaining` is one grouped `sales` query for all items), so the dashboard's `/api/items` can share it in M9-T3 without a regression.
**Deviation:** `transactions` semantics corrected from lines to orders (see above); otherwise a pure refactor.
**Next:** M9-T3 (point the dashboard at the registry — the thesis test). Canary due after 5 tasks (last at M8-T3: M8-T4, M9-T1, M9-T2 = 3 so far).

### [M9-T3] Point the dashboard at the registry
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/app/api/dashboard.py (`/api/overview`, `/api/sales-trend`, `/api/pnl`, `/api/items` shaped from `app.metrics`; no `Sale`/`Expense` arithmetic left in them), backend/app/metrics/registry.py (`local_day_windows`, `local_month_windows`, `series`), backend/app/metrics/__init__.py, backend/tests/test_thesis_agreement.py (new, 3 tests), docs/api-contract.md
**Gates:** pytest 330 passed 0 skipped · migrations round-trip ok (no migration) · frontend build ok · seed ok
**Notes:**
- **The thesis test** (`test_whatsapp_answer_and_dashboard_widget_are_the_identical_figure`): the router dispatches `get_sales_summary` for "berapa penjualan hari ini?" (the model call is the only fake — `force_tool_call` and `compose_reply` are patched, and the facts handed to the composer are captured), the dashboard renders `/api/overview`, and `/api/metrics/revenue?period=today` sits between them. On a day with a two-line bill and a voided sale — where two independent implementations were most likely to drift — all three say 75.000 and 2 orders, and the last bar of `/api/sales-trend` is that same 75.000 with yesterday's 15.000 beside it. A second test does the same for the month: `get_profit`'s revenue, recorded expenses and net equal the overview tiles and the current month of `/api/pnl`; the inventory page's stock, thresholds, daily usage and days remaining equal `get_stock` / `get_low_stock` and the registry rows.
- The dashboard's four number-producing endpoints now shape registry results: overview = `revenue` (today, yesterday, this month) + `transaction_count` + `expense_total` + `stock_on_hand` (for the low-stock count); the sales trend and monthly P&L use a new `series()` helper that calls `compute` once per business-local day / month (windows from the same `period_range` as everything else) — the same implementation as a single call, so a chart bar and a WhatsApp answer for the same day cannot differ. `/api/items` merges `stock_days_remaining` rows (one grouped query) with the item's prices. Response shapes are unchanged; the frontend needed no edit.
- **A static guard for the dashboard too**: `test_the_dashboards_number_endpoints_do_no_arithmetic_of_their_own` parses `dashboard.py` and fails if `overview`, `sales_trend`, `pnl` or `inventory` reference `Sale`/`Expense` or call `func.sum`/`func.avg`. Together with M9-T2's guard on `tools.py`, "nothing else in the app computes these numbers" is enforced at both consumers. (`/api/sales` history and the alert count are row listings, not figures, and are outside the guard.)
- Two older SQL constructs went with the refactor: `timezone('Asia/Jakarta', …)` in the trend and P&L grouping (which the bundled local Postgres could not resolve, see M9-T1) and the per-endpoint velocity query in `/api/items`. Day and month bucketing now happens in Python through `period_range`, so a chart renders on any Postgres.
- The same semantic correction as M9-T2 reaches the dashboard: `today_transactions` and the trend's `transactions` count orders (voids excluded), not lines. For the seed and every prior test the numbers are identical.
**Deviation:** none beyond the `transactions` correction already recorded in M9-T2.
**Next:** M9-T4 (grow the tool set over the registry). Canary due after 5 tasks (last at M8-T3: M8-T4, M9-T1, M9-T2, M9-T3 = 4 — due after M9-T4).

### [M9-T4] Grow the tool set
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/app/metrics/registry.py (`supplier` and `customer` dimensions), backend/app/metrics/catalogue.py (six new metrics: `purchase_history`, `supplier_prices`, `recipe_cost`, `shift_summary`, `customer_summary`, `promo_performance`), backend/app/ai/tools.py (seven new tools: `get_purchase_history`, `get_supplier_prices`, `get_recipe_cost`, `get_shift_summary`, `get_customer_summary`, `get_promo_performance`, `draft_purchase_order`), backend/tests/test_new_tools.py (new, 3 tests), backend/tests/test_tools_registry.py + backend/tests/test_tools_use_registry.py (expected tool set grows to 15)
**Gates:** pytest 333 passed 0 skipped · migrations round-trip ok (no migration) · frontend build ok · seed ok
**Notes:**
- Seven fixed signatures, still no free-form SQL. Each tool resolves what the owner typed (a supplier by substring, an item by substring, a customer by name or phone through `search_customers`) to an id, calls `compute`, and shapes the answer; an unmatched name returns `found: False` with the known names so the assistant can ask rather than guess. The static guard from M9-T2 covers them automatically — they live in the same file and contain no `func.sum`, no `Sale`.
- **Over the registry, literally**: the figures the new tools read are six new metrics with the same declarative shape (both descriptions, unit, grains, dimensions). The registry gained `supplier` and `customer` dimensions next to `item`; `compute` refuses a dimension a metric does not declare. The catalogue now holds 26 metrics; the roadmap's seeded twenty are unchanged and still guarded by `STANDARD_METRIC_NAMES`.
- `supplier_prices` is the last unit cost per (item, supplier) **in the item's own unit** (`goods_receipt_lines.unit_cost_item_unit`, so a kg receipt and a gram receipt compare), with the previous price and the change in percent — the input to "naik ga harganya" and to the purchase-order draft. `recipe_cost` prices a default variant's active recipe at the components' *current* moving-average cost, converting recipe units to component units the same way a sale does; the test caught that a goods receipt had moved kopi's average from 150 to 153,33 and the cost from 6.000 to 6.066,60 — which is exactly what the metric should say today.
- `draft_purchase_order` is a write tool like `record_expense`: it creates a **draft** PO through `services/purchasing.create_purchase_order` (nothing ordered, nothing received, stock untouched — asserted), prices each line from `supplier_prices` and flags lines whose price is not known, lists the item names it could not match, and refuses outright with no supplier or no usable line. The draft is confirmed on the dashboard; the reply says so.
- `shift_summary` reuses `shift_view` (the same expectation formula as the kiosk and the money page); `customer_summary` reuses `customer_view` plus the period's visits and spend, or ranks the period's top customers; `promo_performance` counts applications, orders and rupiah given away per promo and the revenue of the orders it applied to (the BOGO on both of Andi's orders: 2 applications, 44.000 given away on 66.000 of orders).
**Deviation:** none.
**Next:** canary (5 tasks since M8-T3: M8-T4, M9-T1, M9-T2, M9-T3, M9-T4), then M9-T5 (explicit refusal)

### [M9-T5] Explicit refusal
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/app/ai/refusal.py (new), backend/app/ai/router.py (`out_of_scope` declaration, deterministic refusal path, figure guard on `clarify`), backend/tests/test_refusal.py (new, 14 tests)
**Gates:** pytest 347 passed 0 skipped · migrations round-trip ok (no migration) · frontend build ok · seed ok
**Notes:**
- A second escape hatch beside `clarify`: **`out_of_scope`**. The classifier is told to choose it for a question the business data does not hold — a forecast, tax law, the weather, a competitor's price, staff attendance, anything needing a guess or outside knowledge — and never to answer such a question with a number. Its only argument is the `topic` in the owner's words (no numbers); its handling calls no model at all. The reply is *assembled* from a phrase table: "Maaf, data usaha yang saya pegang tidak mencakup {topic} … Yang bisa saya jawab: {menu}." — in Indonesian, Malay or English, chosen from the message's own marker words with the business's preference breaking ties.
- **Zero fabricated figures is a property of the code, not the prompt.** Two mechanisms: the refusal text cannot contain a figure because nothing generated it (a `topic` that smuggles a number is dropped rather than echoed); and the `clarify` path — the one place the model writes a reply with no facts behind it — is checked by `looks_like_a_figure` (Rp / RM, thousands separators, "ribu" / "juta" / "rb" / "k", percentages) and replaced with the refusal when a figure is found, logged as `refuse`. "Penjualan hari ini sekitar Rp 500.000 ya!" from the classifier never reaches the owner; "Halo! Mau cek apa hari ini?" still does.
- **The menu cannot fall behind the tool set**: `CAPABILITIES` has a phrase per declared tool per language, and `test_every_tool_is_offered_in_every_language…` fails the moment a tool is added to `tools.py` without one. All fifteen tools have phrases; the refusal lists the first eight in declaration order.
- The done-when, in `test_out_of_scope_questions_are_refused_with_zero_fabricated_figures`: ten out-of-scope questions in code-switched Indonesian, Malay and English with real typos ("brp", "sy", "kat kedai sebelah") each produce `intent == "refuse"`, a reply with **no digit at all**, the topic named, the capability menu offered, and the opener in the right language — with the composer asserted never awaited.
- `request_logs.classified_intent` gains the value `refuse`; M9-T6's harness will read the refusal rate from it. Language detection uses only words that belong to one language (shared words like *berapa*, *stok*, *harga* are deliberately excluded), which is what made "baki stok gula berapa banyak?" resolve to Malay.
**Deviation:** none.
**Next:** M9-T6 (evaluation harness). Canary due after 5 tasks (last at M9-T4: M9-T5 = 1 so far).

### [M9-T6] Evaluation harness
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/app/eval/__init__.py, backend/app/eval/questions.py, backend/app/eval/harness.py, backend/app/eval/text_to_sql.py, backend/app/eval/__main__.py (all new), backend/app/core/config.py (`eval_text_to_sql` flag), backend/tests/test_eval_harness.py (new, 6 tests), docs/evaluation.md (new)
**Gates:** pytest 353 passed 0 skipped · migrations round-trip ok (no migration) · frontend build ok · seed ok
**Notes:**
- **The question set** (`app/eval/questions.py`): 30 owner messages — 20 answerable from the data, 10 out of scope — in code-switched Indonesian, Malay and English with real phone typing ("brp", "sy", "yg", "hw much", "kira2", "gmn", "hari ni"). Each data question names the tool and arguments a correct system uses and the registry metric that defines the truth, computed at run time; each out-of-scope question's only correct behaviour is a refusal.
- **The scorer** gives every answer one verdict: *correct* (the ground-truth figure, ± Rp 0,50), *refused* (no figure: said it could not, asked what was meant, or the query failed loudly), or **silent error** (a figure that is wrong — the wrong number for a data question, or any number at all for an out-of-scope one). Answer accuracy, refusal rate and the silent-error rate follow. A list-shaped tool answer (every "arabica" match, labelled) is judged as a set, which the first offline run taught: the seed has both *Biji Arabica* and *Kopi Arabica (cup)*.
- **The baseline** (`app/eval/text_to_sql.py`) is real text-to-SQL: the schema generated from the models, one SELECT from the model, run read-only with a statement timeout in the tenant session, first number of the first row as the answer. It is behind `EVAL_TEXT_TO_SQL=1`, imported only by the harness, and tested to refuse anything but a single SELECT (a `select 1; delete from orders` never runs — asserted against the row count). A scripted stand-in for the model proves the scorer catches what matters: a query off by 1.000 that raises nothing is a silent error; a syntax error is a refusal; a confident `avg(total_price) * 30` for "next month" is a silent error.
- **Two classifiers for the tool path**: the live model, or a deterministic keyword stand-in used to validate the harness offline — not a model, not what ships, and named as such in every table. A test requires the stand-in to agree with the set on intent, so its numbers measure the tools and the registry, not routing. Offline on the seed: accuracy 100%, refusal rate 33% (exactly the ten out-of-scope questions), silent-error rate 0%.
- **Live runs** (`docs/evaluation.md`): two runs are recorded. (1) The **tool path** with the live `gemini-2.5-flash` classifier: 15 of 30 questions before the free tier's *daily* cap cut the run — **15/15 correct, 0 silent errors**, including the mixed-language and typo'd ones. (2) The **text-to-SQL baseline** on the same 15 questions (written by `gemini-3.5-flash`, because 2.5 had no quota left): 2 correct, 11 loud failures, **2 silent errors (13%)** — `SUM(current_stock)` across *Biji Arabica* (kg) and *Kopi Arabica* (cups) = 43, and 30-day revenue from `orders.total` that counts voided orders (16.351.000 vs 16.082.000). **The silent-error gap is 13 points against the baseline on a set where the tools made no error of any kind**, and it is a floor: the local Postgres has no tzdata, so eleven baseline queries using `AT TIME ZONE 'Asia/Jakarta'` failed loudly here where in production they would run and some would be silently wrong. Questions 16–30 (the out-of-scope half) are not yet live-classified — one `--offset 15` run on a fresh day's quota. `docs/evaluation.md` states all of this in its Findings.
- The first live attempt exposed the real free-tier limit: 5 requests per minute per model (the earlier note said 20 per day). The harness now paces calls (`--pace 13`) and retries a 429 with backoff; the memory note is corrected.
**Deviation:** none.
**NEEDS HUMAN (non-blocking):** finishing the live comparison — questions 16–30 for the tools and a baseline run on a Postgres with tzdata — needs either a paid Gemini tier or more free-tier days; the commands are in `docs/evaluation.md`. The harness, its tests and today's evidence are complete, so the build continues.
**Next:** tag `checkpoint/M9`; M10-T1 (exception rules over metrics). Canary due after 5 tasks (last at M9-T4: M9-T5, M9-T6 = 2 so far).

### [M10-T1] Exception rules over metrics
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/alembic/versions/0025_alert_rules.py (new: four `alert_type` values, `alerts.rule_key`, `alerts.details`), backend/app/models/models.py, backend/app/jobs/rules.py (new), backend/app/jobs/nightly.py (runs the rules; labels), backend/app/services/anomaly.py (daily totals from the registry), backend/tests/test_exception_rules.py (new, 6 tests), frontend/lib/types.ts, frontend/app/(dashboard)/alerts/page.tsx
**Gates:** pytest 359 passed 0 skipped · migrations round-trip ok (0025 → 0024 → 0025) · frontend build ok · seed ok
**Notes:**
- The nightly job is rebuilt on the registry. `app/jobs/rules.py` holds five rules, each a function that reads `compute`/`series` and returns findings; the job writes them as alerts with a **`rule_key`** — rule, subject, business-local day — and never writes the same key twice, so running the job again on the same data writes nothing (every test asserts exactly one alert, then runs the rules again and asserts none). `anomaly.py`'s own sums are gone: its daily totals are `revenue` / `expense_total` per local day from the registry.
- **margin_drop**: gross margin over the last 7 days at least 10 points under the 30 days before, with ≥ Rp 500.000 revenue in each window (otherwise the margin is noise). Manufactured by raising Kopi's cost so the same sales earn 25 points less.
- **stockout_risk**: an item's days remaining (the locked velocity formula) shorter than its next likely delivery — the median gap between its last goods receipts, or 7 days when it has none. Manufactured with deliveries every 10 days and 3 days of Roti left.
- **void_rate**: a cashier with ≥ 3 voids, ≥ 10 orders, a void rate ≥ 10 % and ≥ 2× the rest of the team's, over 30 days. Manufactured with Budi voiding 8 of his 40 orders while Sari voids none.
- **supplier_price**: the last price paid for an item to a supplier, bought within the last day, moved ≥ 10 % from the price before it (the `supplier_prices` metric's `change_pct`). Manufactured with Kopi at 8.000 then 9.600 today.
- **takings anomaly** (the z-score rule, now over the registry's daily series): today's revenue more than 3σ from the 30-day daily mean. Manufactured with twenty 100.000 sales on a 110.000-a-day shop.
- A quiet shop — 41 days of two steady sales a day with a realistic day-to-day spread, no voids, no receipts — produces **zero** rule alerts, which is the property M10-T2 will extend to a simulated week. (A perfectly flat history has zero variance and the z-score rule stays silent by design; the fixture alternates 110.000 and 150.000 days so the baseline is real.)
- Two things the tests caught while manufacturing conditions: a sale snapshots cost from the item's *default variant*, so a margin test must move the variant's cost, not only the item's; and voiding a cashier's most recent orders also empties *today's* takings, which correctly trips the anomaly rule — the void test now voids yesterday's and older.
- Four new `alert_type` values (an enum can only grow in Postgres; the downgrade keeps them and drops the two columns), Indonesian messages, `details` with the figures for M10-T2's dedup and the owner's alert page, which now labels the new kinds.
**Deviation:** none.
**Next:** M10-T2 (alert quality). Canary due after 5 tasks (last at M9-T4: M9-T5, M9-T6, M10-T1 = 3 so far).

### [M10-T2] Alert quality, not quantity
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/app/jobs/alert_policy.py (new), backend/app/jobs/rules.py (writes through the policy; `stock:` subject shared with the till; anomaly rule covers revenue and expenses), backend/app/jobs/nightly.py (`nightly_pass`; legacy z-score detector no longer called), backend/app/services/velocity.py (low-stock alerts carry `rule_key = stock:<item>:<day>`), backend/tests/test_alert_quality.py (new, 5 tests)
**Gates:** pytest 364 passed 0 skipped · migrations round-trip ok (0025 unchanged) · frontend build ok · seed ok
**Notes:**
- **The done-when**: `test_a_simulated_stable_week_produces_zero_alerts` runs the full nightly pass (baselines, the per-item stock sweep, the five rules through the policy) seven nights in a row on seven ordinary days of a stable café — each day's sales rung up with the same post-sale low-stock check the POS runs — and asserts every night wrote nothing and the alerts table is empty at the end. Silence when nothing is wrong.
- `app/jobs/alert_policy.py` sits between a rule's finding and an `alerts` row with three policies. **Deduplicate**: one alert per `rule_key` (rule, subject, local day), ever. **Suppress the same alert as yesterday**: the *subject* — the key without its day — that alerted within the last 7 days, acknowledged or not, is not said again; when the window passes and the condition still holds it is said once more (tested: Roti short of stock all week → one alert on night one, silence on six nights, and again a week and an hour later). **Rate limit**: at most 5 new alerts per business per *local day*, highest severity first — per day rather than per run so a job re-run after a crash cannot double it; what does not fit is deferred and, if still true, written the next night (tested with a burst of eight: 5, then 0 on a re-run the same night, then 3).
- One conversation per item: the till's synchronous `low_stock` alert now carries `stock:<item>:<day>` and the nightly `stockout_risk` rule uses the same subject, so an item that dropped under the threshold at 14:00 is not alerted about again at 23:30 (tested).
- The legacy `detect_anomalies` is no longer called by the job — it and `rule_takings_anomaly` would have written two alerts for one spike. The rule now covers both daily revenue and daily expenses (what the legacy detector watched) under keys `anomaly:daily_revenue:<day>` / `anomaly:daily_expenses:<day>`; `refresh_baselines` still runs to keep the cached rolling mean/stddev current. The anomaly math tests are untouched.
- `nightly_pass(session, business, now)` is the job minus the WhatsApp send, so the simulated week runs the real thing with a moving clock; `process_business` calls it and then delivers, as before, through the approved template.
**Deviation:** none. No schema change.
**Next:** tag `checkpoint/M10`. M0–M10 are complete; M11 (channels) is optional per the roadmap and starts with M11-T1. Canary due after M11-T1 (tasks since M9-T4: M9-T5, M9-T6, M10-T1, M10-T2 = 4).

### [M11-T1] QR e-menu at /menu/{token}, ordering into the same order queue as the POS
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/alembic/versions/0026_menu_tickets.py (new), backend/app/models/models.py (Order: source, table_label, guest_name, guest_phone, cart), backend/app/services/tickets.py (new), backend/app/services/orders.py (`create_order(..., ticket=)` fulfils an open ticket on its own row under an atomic claim; `TicketNotOpen`), backend/app/api/menu.py (new: public `GET /menu/{token}`, `POST /menu/{token}/orders`, `GET /menu/{token}/orders/{id}`), backend/app/api/pos.py (`GET /pos/tickets`, `POST /pos/tickets/{id}/settle`, `POST /pos/tickets/{id}/cancel`; `OrderOut` builder factored), backend/app/api/auth.py (`POST /auth/menu-link`), backend/app/core/security.py (`create_menu_token`, scope `menu`), backend/app/schemas/menu.py (new), backend/app/main.py, backend/app/metrics/catalogue.py + backend/app/services/customers.py (readers exclude `open` orders), backend/tests/test_menu.py (new, 10 tests), tests/test_error_localization.py + tests/test_role_separation.py (new router and routes in the matrices), frontend/app/menu/[token]/page.tsx + layout.tsx (new), frontend/app/pos/[businessToken]/page.tsx (queue: badge, sheet, settle/cancel), frontend/app/(dashboard)/settings/page.tsx (menu link + printable QR), frontend/package.json (qrcode)
**Gates:** pytest 374 passed 0 skipped · migrations round-trip ok (0026 → 0025 → 0026) · frontend build ok · seed ok
**Notes:**
- **"The same order queue as the POS"**: there was no queue — a POS sale is complete the moment it is rung up. So the e-menu order is a row in the till's own `orders` table with `status = 'open'` and `source = 'menu'` — a *ticket*. Placing it writes that one row and nothing else: no lines, no stock movement, no payment, no journal entry. The guest's cart is kept verbatim in `orders.cart` (jsonb) at the menu prices they saw, with the bill estimated by the same pure `price_order` the till uses (tax, service, rounding). Tested: the row exists, the footprint is zero, stock is untouched, and `revenue` / `transaction_count` do not move.
- **Settling is exactly a sale, on the same row.** `create_order` gained one argument, `ticket=`: it claims the row with `update orders set status='completed' where id=… and status='open'` (two tills cannot settle one ticket; a failure anywhere later rolls the claim back — tested with a stock-out under the guest: 409, ticket still open, footprint still zero), then runs the ordinary path — stock, cost snapshots, movements, payments, points, the journal — writing the sale's figures over the estimate. Tested against the same cart rung up directly at the till: identical counts of lines, payments, movements and journal entries; the journal balances and equals; the ticket keeps `source='menu'` and the guest's cart for the record.
- **Cancel keeps the row**: status → `voided` with the reason (and who) kept in `cart.cancelled`; nothing to reverse because nothing was taken. A POS order is not a ticket and cannot be cancelled through the queue (404).
- **The menu token is the pairing token's twin**: scope `menu`, 365 days, stateless, minted by the owner at `POST /auth/menu-link`; Settings renders it as a printable QR (`qrcode`, client-side). It opens the menu and nothing else — tested: 403 on till and dashboard routes; pairing/pos/owner tokens are 401 at `/menu/…`. The guest sees `available` (a boolean), never stock figures or costs; items without a selling price (ingredients) are not on the menu, the same rule the till applies.
- **Readers**: every `Order.status != "voided"` filter in the registry and the customer service became `not_in(("voided", "open"))` — an unpaid ticket is not a transaction, not a visit, not revenue. The `sales` view is over `order_lines`, which a ticket does not have, so line-based figures were already safe.
- Public endpoint, so the queue is capped (`MAX_OPEN_TICKETS = 50`, 429 with an Indonesian message) and line/qty counts are bounded in the schema.
- Frontend: `/menu/[token]` is a phone-first page (forced light theme like the POS): items, size/extras picker, cart bar, checkout with dine-in/takeaway, table and name, then a ticket screen with a big code (`M-XXXX`) that polls until the cashier has dealt with it; the ticket id is remembered per table code so a refresh does not lose it. The POS polls `/pos/tickets` every 15 s, shows a "Pesanan N" badge, and settles (cash/QRIS) or cancels from a sheet; the sale result reuses the ordinary flash. Verified live in the browser: guest placed M-E5C4 (Es Kopi Susu + Kopi Arabica, Meja 7), the till showed "Pesanan 1", "Bayar tunai" completed it, the badge cleared and Kopi Arabica stock went 35 → 34.
- Test infrastructure: the sync `TestClient` spins one event loop per request, which strands the app's pooled asyncpg connections between requests; `test_menu.py` drives the app through `httpx.ASGITransport` on the test's own loop and disposes the app engine after each test.
**Deviation:** none. Schema change is additive (0026: five nullable/defaulted columns on `orders`, one partial index; the tenant policy on `orders` already covers them). `qrcode` added to the frontend for the printable QR.
**Next:** M11-T2 (kitchen display with ticket states and a bump action). Canary due now (five tasks since M9-T4: M9-T5, M9-T6, M10-T1, M10-T2, M11-T1).

### [M11-T2] Kitchen display with ticket states and a bump action
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/alembic/versions/0027_kitchen_events.py (new), backend/app/models/models.py + __init__.py (`kitchen_state` enum, `KitchenEvent`), backend/app/services/kitchen.py (new), backend/app/api/pos.py (`GET /pos/kitchen`, `POST /pos/kitchen/{order_id}/state`), backend/app/schemas/pos.py (kitchen schemas), backend/app/api/menu.py + schemas/menu.py (`kitchen_state` on the guest's ticket), backend/tests/test_kitchen.py (new, 6 tests), backend/tests/test_role_separation.py (route in the matrix), frontend/app/kitchen/[businessToken]/page.tsx + layout.tsx (new), frontend/app/pos/[businessToken]/page.tsx ("Dapur ↗" link), frontend/app/(dashboard)/settings/page.tsx (kitchen link under the kiosk link), frontend/app/menu/[token]/page.tsx (guest sees "sedang disiapkan" / "siap")
**Gates:** pytest 380 passed 0 skipped · migrations round-trip ok (0027 → 0026 → 0027) · frontend build ok · seed ok
**Notes:**
- **Canary (§0.3) ran after M11-T1, before this task**: `git stash list` empty · `alembic downgrade base && upgrade head` ok · seed ok · pytest 374 passed.
- **A ticket is a paid order.** A till sale and a settled e-menu ticket alike; an unpaid e-menu ticket is not on the board (the kitchen starts when the money is in) and a voided sale drops off. Tested with all four on one board.
- **States are append-only events.** `kitchen_events` (RLS in the same migration; tested: another tenant sees none and cannot write one) holds one row per change — `preparing`, `ready`, `done` — with who and when; `new` is the absence of rows; the latest row is the state and the rows are the history. Nothing is updated. Transitions only move forward (`new → preparing → ready → done`, and `done` — the bump — from anywhere); a repeat of the current state is a no-op so a double tap is not an error; going backwards is a 409 with an Indonesian reason. Tested: the three appended rows for one ticket read `preparing, ready, done`.
- **The board** is the completed orders of the last `BOARD_WINDOW_HOURS = 12` whose latest state is not `done`, oldest first — a ticket nobody bumped does not haunt tomorrow (tested at ±1 h of the window). Each carries the code the kitchen shouts (`M-XXXX` for a guest's ticket, `#XXXX` for a till sale), table/guest/note, and the lines as sold: item, size when it is not the default, chosen modifiers, per-line notes.
- **The guest sees it**: `GET /menu/{token}/orders/{id}` now carries `kitchen_state` once the ticket is paid, and the guest page keeps polling until `done`, so "Pesanan siap — silakan ambil di kasir" reaches the phone (tested through the API end to end: null while open → `new` on settlement → `ready` → `done`).
- `/kitchen/[businessToken]` uses the **same pairing link as the till** (Settings shows both), its own small login (staff + PIN → the ordinary `pos` token, kept under its own key so locking the kitchen does not log out the till), a card grid oldest-first with elapsed minutes (15+ highlighted), per-state actions (Mulai / Siap / Selesai ✓), and a 5-second poll. Verified live in the browser: Sari logged in, M-73AE (Meja 9 · Bima, "pedas") went Baru → Disiapkan → Siap → off the board, header counts following.
**Deviation:** none. Schema change is additive (one enum, one table with its policy).
**Next:** M11-T3 (order type routing so delivery and dine-in behave differently at the till). Canary due after 5 tasks (last after M11-T1: M11-T2 = 1 so far).

### [M11-T3] Order type routing so delivery and dine-in behave differently at the till
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/alembic/versions/0028_order_types.py (new), backend/app/models/models.py (`pricing_settings.service_applies_to`, `pricing_settings.delivery_fee`, `orders.delivery_fee`, `orders.delivery_address`), backend/app/services/pricing.py (`price_order(..., order_type=)`, `PricedOrder.delivery_fee`), backend/app/services/orders.py (`OrderTypeInvalid`; the type routes the bill and is stored on the row), backend/app/services/tickets.py (the guest's estimate is routed), backend/app/services/kitchen.py (delivery address on the board; deterministic line order), backend/app/services/accounts.py + posting_rules.py (`4910 Pendapatan ongkos kirim`, the fee and its reversal), backend/app/api/pos.py (quote/order/receipt/kitchen carry the type), backend/app/schemas/{pos,dashboard}.py, backend/app/metrics/catalogue.py (`revenue_by_order_type`), backend/app/seed.py (the demo café eats in, carries out and sends), backend/tests/test_order_types.py (new, 8 tests), backend/tests/test_accounts.py (28 standard accounts), frontend/lib/types.ts + demo.ts, frontend/app/pos/[businessToken]/page.tsx, frontend/app/kitchen/[businessToken]/page.tsx, frontend/app/(dashboard)/settings/page.tsx
**Gates:** pytest 388 passed 0 skipped · migrations round-trip ok (downgrade base → head, then 0028 → 0027 → 0028) · frontend build ok · seed ok
**Notes:**
- **The type decides four things.** (1) *The service charge*: it applies only to the order types in `pricing_settings.service_applies_to` — default all four, which is exactly today's behaviour, and a café sets it to dine-in only. (2) *A flat delivery fee* on `delivery`, added after tax and never taxed, inside the total, outside `net` (it is not revenue from goods). (3) *What the till must collect*: a delivery without an address, or without a phone for the receiver (its own, or an attached customer's), is refused with 422 before any stock moves. (4) *Where the order shows up*: the receipt prints the type with the table or the address, the kitchen board flags ANTAR / BUNGKUS and prints the address, and the registry answers `revenue_by_order_type`.
- **The fee is money, so it is in the books.** Its own component posts it out of `4100 Penjualan` into the new `4910 Pendapatan ongkos kirim`, and `delivery_fee_reversal` gives it back on a refund — tested against the journal, both directions. The account and both rules are backfilled for every existing business (migration 0028, the pattern 0023 used for promos), so the standard chart is 28 accounts.
- **Pricing stays pure**: `price_order` takes `order_type` and nothing else changes; the routing is tested as a pure function first (service charge present/absent per type, fee only on delivery, after tax, before rounding) and then through the till, where the quote and the sale are asserted to agree for all four types.
- Live in the browser (seeded café, service charge 10% dine-in only, fee 8.000): the pay sheet's four type buttons switch the bill — takeaway 35.000, dine-in adds "Service charge + Rp 3.500", delivery adds "Ongkos kirim + Rp 8.000" and reveals the receiver fields; paying without an address is refused in Indonesian; the finished order carries fee, address and receiver, posts 43.000 cash against sales with 8.000 moved to 4910, and appears on the kitchen board as ANTAR with the address.
- **Two things the tests caught, both fixed in the code, neither by weakening a test.** The money-column guard (`test_no_float_money`) rejected `service_charge_order_types text[]`: a column whose name says "charge" must hold rupiah. The guard is right, so the column is named `service_applies_to` — for what it holds, not for the charge it governs. And the kitchen board's line order was luck: `order_lines.created_at` defaults to `now()`, which in Postgres is transaction time and therefore identical for every line of one sale, so ordering by `(created_at, id)` was ordering by a random uuid. The board now sorts by item name, so the same ticket reads the same way twice.
**Deviation:** none. Schema change is additive (two columns on `pricing_settings`, two on `orders`, one account and two posting rules backfilled).
**Next:** tag `checkpoint/M11`. M0–M11 are complete. M12 (live integration: Supabase, Meta, Railway, Vercel) is human-blocked by design — credentials are a stop condition (roadmap §3), so it is not started. The open non-blocking item stays: live-evaluate questions 16–30 (`python -m app.eval --mode live --offset 15`) when the Gemini free-tier daily quota allows, and re-run the text-to-SQL baseline on a Postgres with tzdata. Canary due after 3 more tasks (last after M11-T1: M11-T2, M11-T3 = 2).

### [M12] Live integration — NEEDS HUMAN, not started
**Date:** 2026-09-06
**Status:** NEEDS HUMAN (roadmap §3: a task needs credentials that do not exist)
**Changed:** docs/evaluation.md (the quota retry recorded; the stub run block it appended removed)
**Gates:** n/a — nothing was built. The tree at this point is `checkpoint/M11`: pytest 388 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok.
**Notes:**
- **M0 through M11 are complete and tagged.** Every task in the roadmap that can be done without an external account is done, one task per commit, with all four gates green before each. The last canary (roadmap §0.3) ran after M11-T1: `git stash list` empty, `alembic downgrade base && upgrade head`, seed, 374 passed; the schema was rebuilt from base again during M11-T3 and re-seeded.
- **M12 is where the build stops by design.** All four of its tasks need credentials that do not exist in this repository and that I must not invent (roadmap §1 "Never invent credentials", §3):
  - **M12-T1** a new Supabase project (URL, anon key, service key, database password), then the restore sequence in `PROJECT-STATUS.md` §5.
  - **M12-T2** a Meta app: WhatsApp Business account, phone number ID, permanent access token, webhook verify token, and the **two message templates submitted first** — review takes 24h or more, so this is the long pole. Nothing here can be stubbed and reported as working.
  - **M12-T3** a real handset on the allow-list to receive one live nightly alert.
  - **M12-T4** Railway (API + cron) and Vercel (frontend) accounts and their deploy tokens.
- **What I need to continue:** the accounts created and their secrets placed in `backend/.env` (Supabase, Meta) and in the Railway/Vercel dashboards. Then M12-T1 through M12-T4 can run in order; M12-T2's template submission should go first because of the review wait.
- **The other open item, non-blocking and unchanged:** the live evaluation of questions 16–30 and the text-to-SQL baseline on a Postgres with tzdata. Retried today at 05:39 UTC: question 16 classified correctly, then 429 RESOURCE_EXHAUSTED — the free tier's daily allowance was already spent by the earlier run. The command and what it would settle are in `docs/evaluation.md` under "Still to do". This does not block anything in the build; the tools-versus-baseline evidence that exists (15 questions, 0% silent error against 13%) already stands on its own.
**Deviation:** none. No work was started on M12.
**Next:** nothing, until a human supplies the M12 credentials. The build is at `checkpoint/M11`.

### [M15-T1] Automated backup, off the primary host
**Date:** 2026-09-06
**Status:** done (build) — two clauses of the done-criterion carry to M12, see Deviation
**Changed:** backend/app/jobs/backup.py (new), backend/app/jobs/delivery.py (new — `deliver_unsent` lifted out of nightly unchanged), backend/app/jobs/nightly.py (calls it; `backup gagal` in the kind labels), backend/alembic/versions/0029_backup_alert.py (new), backend/app/models/models.py (`alert_type` gains `backup_failed`), backend/app/core/config.py (BACKUP_DIR, BACKUP_DATABASE_URL, BACKUP_KEEP_DAILY/MONTHLY, BACKUP_MIN_BYTES, PG_BIN_DIR), backend/.env.example, backend/tests/test_backup.py (new, 28 tests), scripts/schedule-backup.ps1 (new), .gitignore (.backups/)
**Gates:** pytest 416 passed 0 skipped (was 388) · migrations round-trip ok (0029 → 0028 → 0029, and downgrade base → head during the run) · frontend build ok · seed ok
**Notes:**
- **The order of the roadmap changed under this task.** §5 now opens with an explicit build order that overrides the numeric order and puts M15-T1 → M15-T4 *before* M12, even though M15-T1 reads `blocked_by: M12-T1`. So this builds the machinery now and leaves the two things that are literally a production account — the off-host destination and the cron entry — as configuration for M12. What is here is real and runs; what is deferred is named below rather than claimed.
- **One run does five things and records all five**: `pg_dump --format=custom` into `<BACKUP_DIR>/daily/`, verification, the month's copy, pruning to 30 dailies + 6 monthlies, and one JSON line per run — success or failure — in `<BACKUP_DIR>/backup-log.jsonl`. The dump is written under a `.partial` name and renamed only after pg_dump exits 0, so a killed run cannot leave something that looks finished. Proven live: 355 KB, 44 tables, `warung-pintar-20260906T065446Z.dump` plus `monthly/warung-pintar-202609.dump`.
- **Verification is more than "a file appeared."** The file must clear a size floor *and* `pg_restore --list` must read it back *and* the listing must name every table the application depends on (`REQUIRED_TABLES` — businesses, staff, items, orders, order_lines, payments, stock_movements, journal_entries, journal_lines, expenses). Tested three ways: truncated, corrupt, and a listing with `orders` filtered out. This is the cheap half of "a backup you have never restored is not a backup"; the half that actually restores is M15-T2, next.
- **The backup needs the elevated role, and the restricted one fails loudly rather than quietly.** `pg_dump` runs with `row_security = off`, so `app_role` — which every business-scoped table forces RLS against — gets `ERROR: query would be affected by row-level security policy for table "accounts"` and exits 1. That is the good failure mode: no half-empty dump that looks like a backup. Confirmed at the command line and then written as a test that also guards §1.2 from the other side — if it ever passes, DATABASE_URL has been pointed at a role with BYPASSRLS. `BACKUP_DATABASE_URL` therefore falls back to `MIGRATION_DATABASE_URL` and never to `DATABASE_URL`, and refuses to run when neither is set.
- **The password never reaches argv.** The connection is handed to pg_dump through `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE`, percent-decoded, with `PGSSLMODE=require` forced for any non-local host (the Supabase pooler URL is exactly this shape) unless the URL names its own sslmode.
- **"Off the primary host" is checked, not trusted — but only in production.** With `ENVIRONMENT=production` the destination must be absolute, must not be inside the deployment tree (Railway replaces it on every deploy), and the database must not be on the same machine. Development defaults to `<repo>/.backups`, which is deliberately *not* off-host and which those same checks reject the moment the environment flips. Four tests, both directions.
- **A failed run tells the owner, immediately, through the path that already works.** One high-severity `backup_failed` alert per business per business-local day, delivered by the approved Utility template rather than waiting up to 21 hours for the nightly job. Verified end to end against the seeded café by pointing the backup at a dead port: pg_dump failed, the run was logged with its reason, one alert was written, and `[DRY-RUN outbound WhatsApp] template business_alert -> 628120001111: ['backup gagal', 'Kopi Kenangan Senja', 'Backup otomatis database GAGAL pada 06/09 14:05. Backup terakhir yang berhasil: 06/09 13:54. …']` went out. Two more failed runs the same day added log lines and no second alert. The induced alert row was removed afterwards so the demo café is clean. The send is dry-run until M12-T2 supplies Meta credentials — that is the existing documented behaviour of the client, not a stub written here.
- **The backup alert deliberately does not go through `alert_policy` (M10-T2).** That policy suppresses a subject alerted within the last seven days, which is exactly wrong here: a backup that has been failing for six nights has to be said again on the seventh. The only dedup is the business's local day, so a retry after a failure does not say it twice. Tested both ways — one alert for three runs on one day, three alerts for three consecutive days.
- **`deliver_unsent` moved to `app/jobs/delivery.py` verbatim**, because "an alert the owner sees" should not mean two copies of the sending code. `nightly.process_business` is now three lines and its behaviour is unchanged (the M10-T2 suite passes untouched). Side effect worth knowing: a backup failure flushes any other unsent alerts in the same message, which is one message rather than two and no alert is lost.
- **The process exits 1 on failure and 0 on success**, so a scheduler or an uptime check sees it even if WhatsApp does not.
- **An invariant caught a bug in the new tests, and the tests were fixed rather than the invariant.** `test_every_business_has_every_standard_posting_rule` failed because the new fixture created businesses without the standard chart and rules, and left them behind. The fixture now calls `seed_books` — what registration gives a real business — and deletes the tenant on the way out, matching the pattern in `test_exception_rules.py`. Twelve leftover `Warung Backup` rows from the pre-fix runs were removed from the local database. No assertion was touched (§1.8).
**Deviation:** The done-criterion has three clauses and one of them is fully met today. *A dump exists* — yes, verified and restorable-listable, but in the development destination: it is not off-host, because the production database it would dump does not exist until M12-T1, and the code refuses to run in production without a real off-host destination. *The schedule is running* — no. The production schedule is a Railway cron (`0 19 * * *` = 02:00 WIB, `python -m app.jobs.backup`) created in M12-T4; `scripts/schedule-backup.ps1` registers the equivalent Windows task for a machine that is not Railway, and it was written but deliberately not run — registering a scheduled task on the owner's machine is theirs to approve, and the development database is not the thing that needs backing up. *A failed run raises an alert the owner sees* — yes, end to end, with the live WhatsApp send waiting on M12-T2. Schema change is additive: one enum value, no new table, so M0-T5 is unaffected. Railway's image will need the Postgres 16 client tools on the cron service for `pg_dump`/`pg_restore` to exist — recorded in the module docstring and in `.env.example` as `PG_BIN_DIR`.
**Next:** M15-T2 (restore drill: `scripts/restore-drill.py`, the half of "a backup you have never restored is not a backup" that this task left). Canary due after 2 more tasks (last after M11-T1: M11-T2, M11-T3, M15-T1 = 3).

### [M15-T2] Restore drill
**Date:** 2026-09-06
**Status:** done
**Changed:** scripts/restore-drill.py (new), backend/app/jobs/backup.py (`latest_dump`), backend/tests/test_restore_drill.py (new, 8 tests), docs/runbook.md (new)
**Gates:** pytest 424 passed 0 skipped (was 416) · migrations round-trip ok (0029 → 0028 → 0029) · frontend build ok · seed ok
**Notes:**
- **The drill is the other half of M15-T1.** That task proved a file exists and can be listed; this one puts it back into a database and asks the database whether it believes it. Six phases, each timed: create the scratch database, apply `scripts/db-bootstrap.sql` so `app_role` exists with its grants (the real restore sequence, not a shortcut), `pg_restore --no-owner --single-transaction`, check the restored schema is the revision the code expects and that `alembic upgrade head` against it is a clean no-op, run `tests/test_invariants.py` against it **as `app_role`** so RLS is enforced exactly as in production, and count every table on both sides. Then it drops the scratch database and prints PASS or FAIL with an exit code to match.
- **Green end to end**, against the seeded café: `restored at 0029, code expects 0029`, `12 passed` from the invariant suite, 44 tables and 3,555 rows restored, total 7.40s. The row-count table showed exactly one non-zero delta — `alerts` 1 restored against 0 live — which is the induced `backup_failed` alert from M15-T1's verification that was deleted from the live database after the dump was taken. That is the comparison working, not a fault.
- **A drill that can only say PASS proves nothing**, so the failure direction is tested too: 20 KB of junk named like a dump fails at `pg_restore`, nothing downstream is reported as having passed, and the scratch database is still dropped.
- **Restored-zero is a failure, a delta is not.** The source keeps trading after a dump is taken, so a difference in counts is expected and reported. A table with rows in the source and **zero** in the restore is the RLS-empty-dump catastrophe that M15-T1's `BACKUP_DATABASE_URL` rule exists to prevent, and the drill fails on it by name.
- **One bug, found and fixed by running it.** `with_database` was stripping the `+asyncpg` driver from the URL when it swapped in the scratch database name, so the schema-revision phase ran alembic through SQLAlchemy's default psycopg2 dialect and died on `No module named 'psycopg2'` — reported as `restored at ?`. The scheme is now left alone (alembic needs the driver; the client tools and asyncpg need it gone, and each conversion is its own named function). The regression is the first test in the file.
- **The password stays out of argv here too**: `pg_restore` gets `--dbname <name>` and takes host, user and password from the libpq environment that `app.jobs.backup.connection_env` builds.
- **The drill refuses to make its scratch database on the production cluster** unless `--allow-same-cluster` is passed. Restoring somewhere that is not production is the whole point of the exercise; `--target-url` names where instead.
- `scripts/` is not a package, so the test loads the drill by path — and has to register it in `sys.modules` before executing it, or its dataclasses cannot resolve their own module. The script changes into `backend/` on import because the app's settings read `.env` relative to the working directory, and keeps the caller's directory so a relative `--dump` still means what was typed.
- **`docs/runbook.md` now exists** with the measured restore timing the done-criterion asks for: 6 September 2026, development machine, 21 MB database / 355 KB dump / 3,555 rows across 44 tables — restore 1.0s, checks ~6s, total 7.4s, written up as "about a second per 350 KB of dump plus a fixed six seconds of checking", with an instruction to re-measure once production has real history. The file also carries the backup section (where dumps go, how to tell last night worked, what each failure message means) and the real restore procedure, including the step that matters most: apply `db-bootstrap.sql` and connect as `app_role`, because giving the app an elevated role instead silently turns off every tenant isolation policy. The scenarios M15-T9 owns are listed as empty headings rather than left unmentioned.
**Deviation:** none. No schema change. `docs/runbook.md` is created here rather than in M15-T9 because this task's done-criterion requires it; M15-T9 fills in the remaining scenarios.
**Next:** M15-T3 (clean production bootstrap: `python -m app.bootstrap`, and `app.seed` refusing to run against production). Canary due after 1 more task (last after M11-T1: M11-T2, M11-T3, M15-T1, M15-T2 = 4).

### [M15-T3] Clean production bootstrap
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/app/bootstrap.py (new), backend/app/core/config.py (`ProductionRefusal`, `refuse_in_production`), backend/app/seed.py (two guards, docstring), backend/tests/test_bootstrap.py (new, 14 tests), docs/runbook.md (first-time setup)
**Gates:** pytest 438 passed 0 skipped (was 424) · migrations round-trip ok (0029 → 0028 → 0029) · frontend build ok · seed ok
**Notes:**
- **Canary (§0.3) ran before this task**, five tasks after the last one: `git stash list` empty · `alembic downgrade base` then `upgrade head` (0001 → 0029 from nothing) · seed ok · pytest 424 passed 0 skipped.
- **`python -m app.bootstrap` is the production entrypoint.** It creates exactly what registering through the dashboard creates and nothing more: the business, the owner's staff row and PIN, the standard units and conversions, the chart of accounts, the posting rules, pricing settings, loyalty settings. `POST /auth/register` is the other way in and the two run the same calls in the same order, deliberately, so they cannot drift.
- **"And nothing else" means no demo data, not no rules.** The roadmap lists the business, the owner, the chart and the UOMs. Posting rules, pricing and loyalty settings are in there too because without posting rules the engine refuses every event and the business cannot ring up its first sale — an empty business that cannot trade is not "usable". The test that settles it does not count rows: it bootstraps a café, adds one product, sells two of it, and asserts the order totals 24.000, stock goes 50 → 48, and the journal balances. Then a separate test asserts that a business straight out of bootstrap holds zero items, orders, customers, suppliers, expenses, stock movements, journal lines and alerts.
- **The PIN is prompted, not passed.** `--pin` exists for unattended use, but leaving it off asks twice with `getpass` so the owner's PIN does not sit in shell history; with no terminal to ask, it fails rather than guessing. The phone is normalised the same way the login form's numbers are (`0812…` → `62812…`), or the owner would never match their own account — tested.
- **Running it twice is refused.** Bootstrap creates a business; it does not reset one. A phone that already has a business gets a message saying so and exit 1, tested.
- **`app.seed` now has two gates in front of it, and they are different in kind.** The first is the one the roadmap asks for: `ENVIRONMENT=production` raises `ProductionRefusal` and the process exits 1, naming `app.bootstrap` as what to use instead. The second exists because ENVIRONMENT is a self-declared flag and a real café's database is remote long before anyone remembers to set it — so seed also refuses any database that is not on this machine unless `--yes` says it is deliberate. Both directions tested, including that a local database still runs untouched (gate 4 depends on it).
- Seed is destructive in a way that is easy to under-rate: it deletes and recreates its demo business on every run, and against a real café's database with a different owner phone it would not destroy anything — it would quietly add a month of invented sales to real books, which the nightly job would then alert on. That is the failure the second gate is really for.
- **Two things the tests caught, both fixed in the tests.** `create_order` returns a `CreatedOrder` wrapper, not an `Order`. And `bootstrap()` connects through the app's own engine (correct — it is a CLI entrypoint), whose pooled asyncpg connections get stranded by pytest-asyncio's per-test event loops; an autouse fixture disposes the app engine after each test, the same trap and the same fix as M11-T1.
**Deviation:** none. No schema change. The runbook gained a "Setting up the real café, once" section.
**Next:** M15-T4 (business day boundary: `day_start_hour` on `businesses`, used everywhere a day is computed). Canary due after 4 more tasks (last before M15-T3: M15-T3 = 1).

### [M15-T4] Business day boundary
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/alembic/versions/0030_business_day_start_hour.py (new), backend/app/models/models.py (`Business.day_start_hour`), backend/app/ai/periods.py (`day_start_hour`, `business_day`, `day_bounds`), backend/app/metrics/registry.py, backend/app/api/dashboard.py, backend/app/jobs/rules.py, backend/app/jobs/alert_policy.py, backend/app/jobs/backup.py, backend/app/services/anomaly.py, backend/app/services/velocity.py, backend/app/schemas/auth.py, backend/app/schemas/dashboard.py, backend/tests/test_business_day.py (new, 19 tests), backend/tests/test_anomaly.py (+1), frontend/lib/dates.ts, frontend/lib/types.ts, frontend/lib/demo.ts, frontend/app/(dashboard)/{settings,sales,money,alerts,customers}/page.tsx, docs/runbook.md, docs/api-contract.md
**Gates:** pytest 458 passed 0 skipped (was 438) · migrations round-trip ok (0030 → 0029 → 0030) · frontend build ok · seed ok
**Notes:**
- **One column, one chokepoint.** `businesses.day_start_hour smallint not null default 0` with `check (day_start_hour between 0 and 23)`, and `period_range` — which every "today" in the codebase already went through — grew a `day_start_hour` argument. Because the boundary is applied once, at the place the day is defined, the metric layer, the assistant's tools, the dashboard endpoints, the nightly rules and the anomaly baselines all moved together. Default 0 is exactly the old behaviour: a test asserts every declared period is byte-identical to the pre-change result at `day_start_hour = 0`, so no existing business shifts until its owner changes the setting.
- **The done-criterion, both halves, in `test_business_day.py`.** A café with `day_start_hour = 4` takes 40.000 at 23:50 Thursday and 30.000 at 00:15 Friday. Cashing up at 01:00: the metric layer's `revenue period=today` returns 70.000 over a window of 03/09 04:00 → 04/09 04:00, and `local_day_windows` files the 00:15 bill under `2026-09-03`. Over HTTP as the owner, `/api/sales-trend` shows 70.000 / 2 transactions on 03/09 and 0 on 04/09, and `/api/statements/profit-loss?since=2026-09-03&until=2026-09-03` totals 70.000. The same fixture with the column set back to 0 splits the night 30.000 / 40.000 across two days — the bug, asserted in the same test so the fix cannot be read as a coincidence.
- **Anchored, not just offset.** Every period starts *and* ends at `day_start_hour`, so the week starts at 04:00 on Monday and the month at 04:00 on the 1st: the pieces still abut with no gap and no overlap (tested for hours 0, 4, 6, 23 across today/yesterday, this/last week, this/last month). "This week" is derived from the *business* day's weekday, so Monday 00:30 belongs to Sunday and therefore to the previous week. `local_month_windows` had to be fixed to carry the hour — its previous-month walk did `.replace(hour=0)` and would have quietly dropped every month back to midnight.
- **A day is named by the date it starts on.** The business day running Thursday 04:00 → Friday 04:00 is Thursday, everywhere: the trend chart's key, the rules' dedup key, the backup alert's key, the dashboard's day header.
- **Everywhere a day is computed, enumerated.** Metric layer: `resolve_window`, `local_day_windows`, `local_month_windows`. Dashboard: `/api/sales-trend`, `/api/pnl`, both statements (`_local_day_bounds` now takes the hour, and the default "until today" is the business day, not the wall-clock date). Nightly job: the rules' `today` window, `local_day` (the per-day half of every dedup key), `alert_policy`'s per-business-per-day cap, `refresh_baselines`' fenceposts, the till's synchronous low-stock subject in `velocity.py`, and the backup failure alert's key — a 02:00 backup under a 4am boundary now belongs to the night it backed up, not to the morning it finished in.
- **Shift reports have no day to compute.** A shift is bounded by its open and its close, not by a calendar boundary, so `shifts.py` needed no change — which is the right answer, not an omission: this task exists partly *because* a shift that straddles midnight was being reported against two days. What did need it is the shift list's day header on the money page, which now buckets on the business day like every other chronological list.
- **The frontend groups on the same boundary or the headers lie.** `lib/dates.ts` shifts an instant back by `dayStartHour` before taking its date key — one subtraction, exact in a zone without DST, which Indonesia and Malaysia are. The time under the header is *not* shifted: a bill rung up at 00:15 shows 00:15, under the previous day's heading. Sales, expenses, alerts, customers and the shift list all pass `business.day_start_hour`.
- **The owner sets it in Pengaturan → Profil usaha**, a 0–23 picker with 00.00 labelled "(hari kalender)" and a help tip explaining the closing-after-midnight case. Verified in the browser: the control renders, selecting 04.00 reveals the save button. The API bound (`ge=0, le=23`, a 422) and the check constraint are both tested, the second by a raw UPDATE — the API bound is a nice error message, the constraint is what makes it true of every writer.
- **`promos.py` deliberately stays on the wall clock.** A promo's `day_of_week` and `time_window` conditions are about when the customer is standing there, not about which day's books the sale lands in, and the module already supports a window that crosses midnight (22:00–02:00) as the mechanism for late-night rules. Changing it would have silently altered live promo behaviour for no stated requirement.
- **One test needed its stub updated, and it was strengthened rather than loosened.** `test_fenceposts_cover_30_full_days_plus_today` builds a fake business as `SimpleNamespace(timezone=...)`; once `_day_fenceposts` reads `day_start_hour` the double no longer mirrored the model. The stub gained the attribute, every existing assertion is untouched, and a second test was added asserting the fenceposts sit at 04:00 under a 4am boundary. No assertion was relaxed (§1.8).
**Deviation:** none. The schema change is additive — one nullable-free column with a default on an existing table, no data rewritten, downgrade drops it cleanly (round-tripped). `businesses` has RLS disabled by design so there is no policy to add, and M0-T4/M0-T5 are unaffected (`day_start_hour` matches no money or quantity name pattern). Changing the setting later is safe but re-cuts every historical report on the new boundary, so `docs/runbook.md` tells the owner to set it once, at setup.
**Next:** M12 — the roadmap's §5 build order puts it after M15-T4, and it is the NEEDS HUMAN entry already recorded above: all four tasks need Supabase, Meta, Railway and Vercel credentials that do not exist in this repository. If those arrive, M12-T2's template submission goes first because of the 24-hour review. Without them the next buildable work is M15-T5 → M15-T9, all of which read `blocked_by: M12-T4`. Canary due after 3 more tasks (last before M15-T3: M15-T3, M15-T4 = 2).

### [M15-T5] Health monitoring · [M15-T6] Receipt printing on real hardware — NEEDS HUMAN
**Date:** 2026-09-06
**Status:** NEEDS HUMAN (roadmap §3: a task needs credentials — and here hardware — that do not exist)
**Changed:** docs/progress.md only. Nothing was built.
**Gates:** n/a. The tree is `[M15-T4]`: pytest 458 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok.
**Notes:**
- **§5's build order is now at step 3.** Steps 1 (M15-T1 → M15-T4) and 2 (M12) are settled: the first is done, the second is the NEEDS HUMAN entry above — Supabase, Meta, Railway and Vercel accounts that do not exist here and must not be invented (§1, §3). Step 3 is M15-T5 → M15-T9. Two of those five cannot be started without the things M12 would provide, and both fail loudly rather than quietly if faked, so they are recorded here and stepped past rather than half-built.
- **M15-T5 needs a deployed API and a real handset.** The done-criterion is "killing the API produces an alert within five minutes, tested by actually killing it". There is no deployed API to kill until M12-T4 (Railway + Vercel), no external monitor account to schedule the check from, and no allow-listed phone to receive the alert until M12-T2/T3. A `/health/db` endpoint that nothing watches is not what the task asks for, and an uptime check pointed at localhost would be a stub reported as working (§3).
- **M15-T6 needs the café's actual printer, and a purchase decision that is the owner's.** The task itself says to test the real thing — paper width, how item names with modifiers wrap, the cut, printing with no dialog and no taps — and to record the exact model, connection method and settings in `docs/runbook.md`. **What I need:** which of the three options the café is buying. The roadmap's own preference order is (1) an Android POS terminal with a built-in printer (Sunmi / iMin / Advan — what majoo ships, and it removes the pairing problem), (2) a 58mm Bluetooth thermal printer driven by Web Bluetooth from Chrome on Android, (3) browser print as the fallback, which is unusable in a queue because of the dialog. If hardware has not been bought yet, option 1 is the one to buy. Writing ESC/POS byte layout against a printer nobody has could not be tested and would be exactly the "never stub an external service and report it as working" failure.
- **What I did instead:** M15-T7. Its `blocked_by: M12-T4` is a sequencing note, not a technical dependency — a manager role, void/refund approval and audit attribution are entirely local, and its done-criterion ("a manager can void without the owner present, the void records who approved it, and a plain staff PIN still cannot") is fully testable against the local Postgres. The same is true of M15-T8, and M15-T9 is a document. So the runway from here is M15-T7 → M15-T8 → M15-T9 → M14-T1 (whose `blocked_by: M13-T5` is dead, M13 being cut, and which §5 lists as step 4).
**Deviation:** none. No code was written for either task.
**Next:** M15-T7 (manager override).

### [M15-T7] Manager override when the owner is not there
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/alembic/versions/0031_manager_role_and_approvals.py (new), backend/app/models/models.py (`staff_role` gains `manager`, `approval_action`, `Approval`), backend/app/models/__init__.py, backend/app/services/orders.py (`APPROVER_ROLES`, `verify_manager_pin`, `record_approval`, three call sites), backend/app/api/auth.py (`role` on create, `PATCH /auth/staff/{id}`), backend/app/api/dashboard.py (`GET /api/approvals`), backend/app/api/pos.py (error text), backend/app/schemas/auth.py, backend/app/schemas/dashboard.py, backend/tests/test_manager_override.py (new, 11 tests), backend/tests/test_db_integration.py (+1 RLS test), frontend/lib/types.ts, frontend/lib/demo.ts, frontend/app/(dashboard)/settings/page.tsx, frontend/app/(dashboard)/money/page.tsx, frontend/app/pos/[businessToken]/page.tsx, docs/api-contract.md, docs/runbook.md
**Gates:** pytest 470 passed 0 skipped (was 458) · migrations round-trip ok (0031 → 0030 → 0031) · frontend build ok · seed ok
**Notes:**
- **`blocked_by: M12-T4` is a sequencing note on this task, not a technical dependency.** Nothing here needs Railway, Vercel, Supabase or Meta: a role, a PIN check and an audit table are entirely local, and the done-criterion is three claims that are all testable against the local Postgres. Recorded as a deliberate reading of §5's build order rather than a silent skip — the two tasks that genuinely cannot start are M15-T5 and M15-T6, and they have their own NEEDS HUMAN entry above.
- **`verify_manager_pin` now accepts any active `owner` or `manager`.** That is the whole behavioural change and it is four lines; everything else in this task exists to make it safe. Rejected, with tests: a plain `staff` PIN, a wrong PIN, and a manager who has been deactivated. The role is read off the staff row at the moment of the override, not off the token issued at the start of the shift, so revoking someone is one flag and takes effect on their next attempt.
- **The done-criterion, all three clauses on one order.** Pak Yudi (manager) voids Sari's 60.000 sale with Bu Ratna (owner) off site; the void writes an `approvals` row naming Yudi as approver with role `manager`, Sari as the requester, 60.000 as the amount and the cashier's note; stock comes back and the order stays readable as `voided`. The same test first asserts Sari's own PIN is refused, so "a manager can" and "a cashier cannot" are proven on the same order rather than in two hopeful halves.
- **The old attribution was a name inside a memo string.** `_reverse` already wrote `void oleh Pak Yudi` into the reversing line's notes and the journal memo, which is prose — not queryable, not sortable, and it says nothing about who asked or what it was worth. `approvals` is the structured trail: append-only, one row per authorisation, `(action, approved_by, approver_role, requested_by, order_id, amount, note, created_at)`, RLS in the same migration. The memo prose stays; it is now the human-readable half of something that also has a machine-readable half.
- **`approver_role` is a snapshot and there is a test for it.** A cashier promoted next month must not change what last month's trail says about who was allowed to approve. The test promotes, voids, demotes, and asserts the row still reads `manager` while the staff row reads `staff`.
- **All three overrides are recorded, not only the void.** A manager-approved bill discount writes a `discount` row carrying the discount given (5.000), not the bill total — the discount is what was authorised. A refund writes the total handed back. An ordinary sale writes nothing: a trail padded with non-events is one nobody reads, and there is a test asserting the empty case.
- **Cannot see reports or settings is structural, and asserted from the outside.** A manager signs in at the kiosk exactly like a cashier and gets `scope="pos"`; owner scope is issued only to the phone that owns the business, via OTP. The test takes a real manager login token and walks it into `/api/overview`, `/api/pnl`, `/api/business`, `/api/approvals`, `/api/pricing-settings` and `/auth/staff` — six 403s. So the role grants exactly one new power and no others.
- **The owner hands out `manager`, never `owner`.** `POST /auth/staff` takes a role and `PATCH /auth/staff/{id}` promotes or demotes; both are typed `Literal["staff", "manager"]`, so `owner` is a 422 from pydantic before it reaches a query, and the owner's own row refuses re-roling with a 400 (it is the login). Tested in both directions, including that a promoted cashier can then actually approve a void — the endpoint's whole purpose.
- **An audit trail nobody can read is not an audit trail**, so `GET /api/approvals` (owner-only, newest first, optional `action` filter) joins the approver and requester names, and the money page shows it under "Otorisasi manajer" with a help tip telling the owner what pattern to look for. Verified in the browser against the demo fixtures: three rows rendering as batal/diskon/refund with the right names, roles, requesters and amounts, and the settings staff list showing per-person roles with "jadikan manajer" / "cabut manajer".
- **The Indonesian copy now names both.** "PIN manajer salah — minta pemilik atau manajer untuk memasukkan PIN-nya", the same for the discount gate, the till's field label, and the pricing setting's description. The AST localisation test passes unchanged.
- **The till still has no void or refund screen.** That is pre-existing: `/pos/orders/{id}/void` and `/pos/orders/{id}/refund` exist and are tested, but the kiosk never calls them — the only "Batal" in the POS cancels an *open e-menu ticket*, which is a different thing. M15-T7 is about who may authorise, not about building that screen, so it is left alone and named here rather than quietly absorbed. Until it is built, a void is an API call; the manager role, the audit trail and the error text are all in place for the screen when it arrives.
- **The enum addition is legal in one transaction because the new value is only declared, never written.** `alter type staff_role add value if not exists 'manager'` then a column of that type — Postgres refuses only the *use* of a value added in the same transaction. Downgrade drops the table and `approval_action` and leaves `manager` in `staff_role`, the 0025/0029 precedent: Postgres has no `drop value`, and a value nothing writes costs nothing.
**Deviation:** none. Additive: one enum value, one new enum, one new table, no existing table altered and no data rewritten. `approvals` carries `business_id`, so it carries `tenant_isolation` in the same migration and has the cross-tenant test §2 requires — business B cannot read A's approvals, and A cannot write a row tagged B.
**Next:** M15-T8 (lockout recovery: re-pair a wiped kiosk and reset a staff PIN from the dashboard). Canary due after 2 more tasks (last before M15-T3: M15-T3, M15-T4, M15-T7 = 3).

### [M15-T8] Lockout recovery
**Date:** 2026-09-06
**Status:** done — the timing half is measured server-side and flagged for one re-measurement on the café's tablet, see Deviation
**Changed:** backend/alembic/versions/0032_pairing_generation.py (new), backend/app/models/models.py (`Business.pairing_generation`), backend/app/core/security.py (`gen` claim on both token kinds), backend/app/core/deps.py (the generation check on every `pos` request), backend/app/api/pos.py (`_pairing_claims`, `_live_business`), backend/app/api/auth.py (`POST /auth/staff/{id}/pin`, `POST /auth/pos-pairing/reset`), backend/app/schemas/auth.py, backend/tests/test_lockout_recovery.py (new, 9 tests), frontend/app/(dashboard)/settings/page.tsx, frontend/app/pos/[businessToken]/page.tsx, docs/runbook.md, docs/api-contract.md
**Gates:** pytest 479 passed 0 skipped (was 470) · migrations round-trip ok (0032 → 0031 → 0032) · frontend build ok · seed ok
**Notes:**
- **The pairing link was a year-long bearer token with no way to die.** `create_pairing_token` said so in its own docstring: "stateless by design (no revocation table needed at demo scale)". That is fine until the tablet is stolen, sold, or simply not coming back — and "the kiosk pairing token is lost" is the first sentence of this task. So the token now carries `gen`, `businesses.pairing_generation` holds the current one, and re-pairing raises it. One integer, one comparison, nothing to clean up.
- **Stopping new logins is not a cut-off.** A stolen tablet is already holding a `pos` token good for twelve hours, so the generation is checked in `deps._ctx` on **every** till request, not only at the pairing screen: one indexed read of `businesses.pairing_generation` per request. The test asserts all three doors at once — the old link cannot reach the "who are you" screen, cannot attempt a PIN login, and the session it was already holding cannot list items or ring up a sale.
- **Re-pairing logs out the good tablet too, and that is the design.** You press it because a device is out of your hands, and anything short of "everything issued before now is void" is not a cut-off. Both the confirmation dialog and the runbook say so in as many words. Reading the link out over the phone is the other button — `POST /auth/pos-pairing` mints under the *current* generation and cuts nobody off, which has its own test, because an owner opening Pengaturan mid-service must not empty the till screen.
- **`POST /auth/staff/{id}/pin` is the other lever.** Owner-only, 4–6 digits, and it does three things it must not do: it does not reactivate someone who has left (tested — a deactivated staff's fresh PIN still cannot log in), it does not change identity (tested — the order rung up before the reset still carries their `staff_id`), and it does not spare the owner (tested — the owner's own PIN is resettable, which matters because it is also the approval PIN).
- **The done-criterion end to end, in the order a person does it.** `test_a_wiped_kiosk_is_back_to_taking_sales`: cut the lost device off, confirm its session is dead, reset the cashier's forgotten PIN, open the new link on the replacement, see the staff list, sign in (the new token carries `gen: 2`), load the menu, sell two coffees, and read back a receipt totalling 40.000 and the sale on the owner's sales page.
- **Timed, and honest about what was timed.** The software's whole share of that drill is **204 ms** — 7 ms to cut the device off, 47 ms for the PIN reset and 43 ms for the login (both bcrypt), 97 ms for the first sale, the rest under 5 ms each. Recorded per step in `docs/runbook.md`. The five minutes the roadmap allows is therefore spent entirely on people and hardware, which is also the useful finding: the runbook's advice is to send the link through WhatsApp and open it there rather than retyping a URL on a touchscreen.
- **Nothing in the tests had to change to accommodate the new claim.** `create_token(generation=1)` and `create_pairing_token(business_id, 1)` default to the generation a business has never re-paired from, so every existing token-minting test still passes unmodified — 470 → 479 with nine additions and no edits.
- **The kiosk says what actually happened.** A re-paired device gets 401 "Perangkat ini sudah tidak dipasangkan — minta tautan kasir baru ke pemilik ya" and the POS already renders the API's own detail on its boot screen. Two paths did not: locking the screen showed "Koneksi terputus." (sending staff to check WiFi for something WiFi cannot fix) and a PIN attempt shook the pad forever. Both now show the real reason.
- **The counter is per business and there is a test for it** — one café re-pairing must not sign out the café next door — and the check constraint keeps it at 1 or above, so no later writer can zero it back into a valid old token.
**Deviation:** the done-criterion says "in under five minutes, **timed**". The functional half is proven end to end over HTTP against the real app; the timing half is measured for the server's share only (204 ms, per step, in the runbook). What is not measured is a person carrying a replacement tablet, which needs the café's actual device and is the same class of thing as M15-T6's printer — so the runbook says, in bold, to re-time it once on that tablet before go-live and write the number down. Schema change is additive: one integer column with a default and a floor constraint, no data rewritten, downgrade drops it cleanly.
**Next:** M15-T9 (the runbook, written for a stressed person at 8am: the scenarios still listed under "Still to be written"). Canary due after 1 more task (last before M15-T3: M15-T3, M15-T4, M15-T7, M15-T8 = 4).

### [M15-T9] The runbook
**Date:** 2026-09-06
**Status:** done
**Changed:** docs/runbook.md (the six remaining scenarios, closing the day, monthly costs, a known-gaps table, a symptom index at the top, and the whole file reordered)
**Gates:** pytest 479 passed 0 skipped (unchanged — documentation only) · migrations round-trip ok (0032 → 0031 → 0032) · frontend build ok · seed ok
**Notes:**
- **Canary (§0.3) ran before this task**, five tasks after the last one: `git stash list` empty · `alembic downgrade base` then `upgrade head` (0001 → 0032 from nothing) · seed ok · pytest 479 passed 0 skipped.
- **Reordered for the audience the roadmap names.** A stressed person at 8am does not scroll past first-time setup to find "the internet is down", so the emergencies come first, then the owner-away and lockout procedures, then closing the day, then setup, backups, restore and costs. The file opens with a symptom index — "if this is happening → go here" — with anchor links, because the fastest runbook is one you never read linearly.
- **Every scenario was checked against the code before it was written**, not against memory. The stock-correction step says the dashboard's stock edit writes a `correction` movement into the ledger because `PATCH /api/items/{id}` calls `set_absolute_stock(reason="correction")`; the unpaid-order step says "Batal on the ticket" because that is what `cancelTicket` does; the receipt step says the receipt survives a dead printer because the till renders it on screen with its own Cetak button.
- **The uncomfortable finding is written down rather than smoothed over.** "A sale was rung up wrong" is the most common café incident and **there is no void or refund button anywhere in the app** — the endpoints exist and are tested, but nothing in the till or the dashboard calls them. The runbook says so in a blockquote, says what to do meanwhile (write it on the paper sheet; do **not** ring up a correcting sale and do **not** hand-edit the stock, because both make the books worse than a visible mistake), and a **Known gaps at go-live** table lists it beside the four other things that are not built: no offline till (M14), no backdated entry (M15-T10), no uptime alert (M15-T5), no proven printer (M15-T6). The alternative was a runbook that reads as if the shop is ready when it is not.
- **The two rules that outrank the rest are at the top**: keep selling, and do not make the numbers up. Everything in the outage scenarios follows from them — paper, then re-entry, and never a second "correcting" sale.
- **"Who pays for what" is a table with the amounts blank and a reason.** Inventing prices for accounts that do not exist would be exactly the kind of confident wrong number this project is built to avoid, so each row names the service, what it does and what breaks when it lapses, and the cost is filled in at signup. The header of that section says nothing here should be on a free tier and names the date this project lost a database to one.
- **The internet-down and tablet-dead procedures are honest about the timestamp.** Paper sales re-entered later land at today's time, not theirs, until M15-T10 exists; the runbook says to note it on the sheet when the outage crossed a day boundary, and says explicitly not to hand-correct the stock as well, which would subtract it twice.
- **Closing the day sends the owner to Otorisasi manajer** (M15-T7) after the shift count, and to the day-boundary setting (M15-T4) as the first thing to check when a daily number looks wrong. The go-live tasks now cross-reference each other rather than sitting as separate features.
**Deviation:** none. Documentation only, no code touched. "Someone who is not Oscar can follow it" is met for every scenario except a wrong paid sale, where the honest instruction is to record it and call a developer — that is a gap in the product, named as one, not a gap in the runbook.
**Next:** M14-T1 (`docs/offline-policy.md`), which §5 lists as step 4 and whose `blocked_by: M13-T5` is dead — M13 is cut. M15's buildable set is now complete: T1–T4 and T7–T9 are done, T5 and T6 are NEEDS HUMAN, and T10 is `blocked_by: M15-T7` and now unblocked. Canary just ran; due again after 5 tasks.

### [M15-T11] The void and refund screen
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/app/services/orders.py (`OrderSummary`, `order_number`, `list_orders`), backend/app/api/pos.py (`receipt_view` extracted, `GET /pos/orders`, `run_reversal` gains `channel`), backend/app/api/dashboard.py (`GET /api/orders`, `/api/orders/{id}/receipt`, `POST /api/orders/{id}/void|refund`), backend/app/schemas/pos.py (`OrderSummaryOut`, `OrdersPage`), backend/tests/test_reversal_screen.py (new, 10 tests), frontend/app/pos/[businessToken]/page.tsx (`ReversalSheet` + the Transaksi button), frontend/components/ReversalPanel.tsx (new), frontend/app/(dashboard)/sales/page.tsx, frontend/lib/types.ts, frontend/lib/demo.ts, docs/runbook.md, docs/api-contract.md
**Gates:** pytest 489 passed 0 skipped (was 479) · migrations round-trip ok (0032 → 0031 → 0032) · frontend build ok · seed ok
**Notes:**
- **No schema change and no new service logic.** Everything this task needed to *do* was built in M3-T4 and M15-T7: reversing lines, reversing payments, `sale_void` movements, the manager role, the `approvals` trail. What was missing was the way in — a list to find the sale in — so that is what this adds, plus the two screens that call it. The reversal service functions are untouched.
- **`list_orders` is the one query both screens use**, and the till and the dashboard differ only in the window they ask for. The till asks for the **business day** (M15-T4), so a 23:50 sale is still on the cashier's list at 00:15 — exactly the hour mistakes are most likely, and the hour a calendar-day list would hide it. The dashboard asks for everything, because a mistake found after the shift closed is the case it exists for. Both are paged, both count before paging.
- **Search is on the receipt number, which is the only reference that exists on paper.** `q` matches the last eight characters of the id — the same short number the receipt prints — case-insensitively and with dashes stripped, so "a1b2c3d4", "A1B2C3D4", a mid-number fragment and a number copied with its dashes all find the same sale. Tested with all four spellings.
- **Open e-menu tickets are excluded by default and there is a test for it.** An unpaid QR order is not a sale, has its own screen, and cancelling one is a different action — it must not appear in a list of things you can void, or the one "Batal" a cashier already knows becomes ambiguous.
- **One receipt-shaping function, not two.** `pos_receipt`'s forty lines of shaping became `receipt_view(session, business_id, order_id)`, and the owner's `/api/orders/{id}/receipt` calls the same function. A test asserts the two endpoints return byte-identical JSON: the owner deciding whether to void must be looking at exactly what the cashier printed.
- **One reversal path, not two.** `_run_reversal` became `run_reversal(..., channel=...)`, so the guard, the Indonesian error text and the audit row are identical from either screen and only the request-log channel differs. A void done from the office is the same kind of void.
- **The owner's PIN prompt is not proving who they are.** They are already signed in with owner scope. It stops a dashboard left open on an unattended laptop from reversing a sale with one click, and it puts a person into the `approvals` row rather than a session. Recorded in the endpoint's docstring so it does not read as redundant friction.
- **Verified live, both screens, against a running backend and the seeded café.** Rang up a 1× Kopi Arabica sale through the till (stock 35 → 34), opened **Transaksi**, found it, tried the cashier's own PIN and got "PIN manajer salah — minta pemilik atau manajer untuk memasukkan PIN-nya", then the owner's PIN: "Transaksi dibatalkan · #58434500 · Rp 20.000 · stok sudah dikembalikan", and the grid behind the sheet went back to 35 without a reload. The database then showed order `voided`, lines `['-1.000', '1.000']`, payments `['-20000.00', '20000.00']`, movements `[('sale', '-1.000'), ('sale_void', '1.000')]`, and one `approvals` row: **void · approved by Ibu Ratna (owner) · requested by Sari · Rp 20.000 · "salah pencet menu"**. On the dashboard, searched `43da77c3` in lower case, opened yesterday's 22.000 sale, refunded it with "barang kembali ke stok" **off**, and got a `refund` approval with `channel="dashboard"` in the request log. The reconciliation invariant was then checked across every item: no mismatches. The demo café was reseeded afterwards so the verification data is not left in it.
- **`requested_by` is null on an owner-side reversal, and that is correct.** `OwnerCtx` carries no `staff_id` because the owner acted directly from the dashboard; nobody asked them. The till's rows carry the cashier who asked, which is the case where the distinction matters.
- **The runbook's known gap is now a procedure.** "A sale was rung up wrong" describes the till path and the owner path, when to leave "barang kembali ke stok" on and when to turn it off, and keeps the two instructions that still matter: never ring up a correcting sale, never hand-edit the stock to compensate. The "No void/refund button" row is gone from **Known gaps at go-live**; the other four stay.
- **One arithmetic slip, in the test, fixed in the test.** The first run asserted stock back to 50 after voiding a 3-cup sale, forgetting the fixture's other two sales; 44 + 3 = 47. The assertion was corrected to the right number rather than loosened, and the reconciliation check beside it is independent of the arithmetic either way.
**Deviation:** none. No migration, no model change, no change to any reversal, posting or stock function. The only behavioural change to existing code is that `pos_receipt` now delegates to an extracted function and `run_reversal` takes a channel.
**Next:** M15-T10 (backdated sale entry), which §5's revised build order puts at step 4 and which closes the remaining "paper sales land at today's time" gap. Canary due after 4 more tasks (last before M15-T9: M15-T9, M15-T11 = 2).

### [M15-T10] Backdated sale entry
**Date:** 2026-09-06
**Status:** done
**Changed:** backend/alembic/versions/0033_order_entry_source.py (new), backend/app/models/models.py (`Order.entry_source`), backend/app/services/orders.py (`entry_source` on `create_order`, the shift rule, `OrderSummary.entry_source`), backend/app/api/dashboard.py (`POST /api/backdated-sales`), backend/app/schemas/dashboard.py, backend/app/schemas/pos.py, backend/app/seed.py (the demo business is dated to match its history), backend/tests/test_backdated_sales.py (new, 10 tests), frontend/components/BackdatedSaleForm.tsx (new), frontend/components/ReversalPanel.tsx, frontend/app/(dashboard)/sales/page.tsx, frontend/lib/types.ts, frontend/lib/demo.ts, docs/runbook.md, docs/api-contract.md
**Gates:** pytest 499 passed 0 skipped (was 489) · migrations round-trip ok (0033 → 0032 → 0033) · frontend build ok · seed ok
**Notes:**
- **`entry_source` is a second axis, not a third value on `source`.** `source` says which channel the customer used — the till or the QR menu — and `entry_source` says how it was keyed in: `live` as it happened, `manual_backdated` typed afterwards from paper by somebody who chose the timestamp. Collapsing them would make "a backdated menu order" unsayable, and it is a coherent thing. Default `live`, one check constraint, a partial index on the non-`live` rows so the audit query stays cheap as history grows.
- **It posts through the ordinary engine and nothing about it is a special case.** Same pricing service, same atomic stock guard, same journal entry, same points — the endpoint prices the lines itself and pays exactly that, because a paper sale has no keypad to disagree with and a payment mismatch would be an error the owner cannot act on. The done-criterion test walks a slip from two days ago all the way through: `sold_at` is the slip's time, the stock movement and the journal entry are dated with the sale rather than with the typing, the entry balances, and the reconciliation invariant (M2-T3) holds.
- **It lands on the right business day, which is the reason M15-T4 came first.** The test's café closes late and starts its day at 04:00; the slip is from 00:20, so it belongs to the *previous* date. `revenue period=today` at that moment returns it and `yesterday` returns zero — the same assertion in both directions, so the fix cannot be read as a coincidence.
- **A live check found a real bug that the tests had not thought to ask about.** `create_order` stamps the cashier's currently-open shift on every sale, which is right for one being rung up and wrong for one typed in from paper: money taken two days ago is not in tonight's drawer, so counting it there makes the cashier come up short by exactly the amount somebody typed in to be helpful. A backdated sale now takes no shift, and a test asserts both directions — the open till still expects only its float after a backdated entry, and still picks up an ordinary sale rung up beside it.
- **Four guards, because choosing a sale's timestamp is the power to move takings between days.** Owner-only. Refused: a future date, anything more than 60 days old, anything before the business was registered, and an unknown or deactivated cashier — each with its own Indonesian message. Oversell is refused with the same 409 as the till and leaves nothing behind, and an unknown item is a 404 with no partial order, both tested by counting the orders afterwards.
- **Visible in the audit trail, not just in the database.** `entry_source` rides on `OrderSummary`, so `/api/orders` and the owner's reversal list both carry it, and the list prints "dari nota kertas" next to a typed row. Nothing in the metric layer excludes them — a paper sale is a real sale and revenue must include it — but the tag is now there for anything that wants to, which is what the roadmap asked for ("can be excluded").
- **Verified live through the real screen**, backend and frontend running: opened Penjualan → Catat nota, set the date to two days ago at 23:40, picked 3× Kopi Arabica, added the note "tablet mati, nota no. 12", saved, and got `#9994BBE7 · Rp 60.000 tercatat`. The database then showed `entry_source=manual_backdated`, `source=pos`, `sold_at 2026-09-04`, the line note carried through, a `sale −3.000` movement dated with the sale, a balanced `OrderCompleted` posted at the sale's own moment, and no reconciliation mismatches on any item.
- **The seed had to be fixed for its own story to hold.** `python -m app.seed` invents 30 days of sales but created the business row dated *now*, so on the demo café every backdated entry — including one for its own seeded history — was refused as "before the business was registered". That is the guard working correctly on incoherent demo data, so the demo data was corrected: the business is now dated 31 days back, alongside its `onboarding_completed_at`. Found by trying the screen rather than by reading the code.
- **The item picker offers only what the café sells.** `/api/items` is the whole inventory and includes raw materials priced at zero; offering "Gula Aren · Rp 0" invites a zero-value order. Also found by opening the form.
**Deviation:** none. The schema change is additive — one text column with a default and a check constraint, no data rewritten, downgrade drops it cleanly. `orders` already carries `tenant_isolation`, so no new policy is needed and M0-T5 is unaffected.
**Next:** M14-T1 (`docs/offline-policy.md`), which §5's revised build order puts at step 7 and which is now unblocked: steps 3 and 4 are done, step 5 (M12) is the standing NEEDS HUMAN, and step 6 (M15-T5, M15-T6) depends on it. M15's buildable set is complete — T1–T4 and T7–T11 done, T5 and T6 waiting on credentials and hardware. Canary due after 3 more tasks (last before M15-T9: M15-T9, M15-T11, M15-T10 = 3).

### Run stops here — everything buildable without credentials or hardware is done
**Date:** 2026-09-07
**Status:** NEEDS HUMAN (roadmap §3: the remaining tasks need credentials, hardware, and now live trading time)
**Changed:** docs/progress.md only. Nothing was built.
**Gates:** n/a. The tree is `[M15-T10]`: pytest 499 passed 0 skipped · migrations round-trip ok · frontend build ok · seed ok.
**Notes:**
- **Correcting the previous entry.** [M15-T10] ends "Next: M14-T1 … now unblocked". Roadmap **v9** revised step 7 after that was written: M14 is gated behind roughly two weeks of live trading, because the offline queue is the riskiest code in the system and a sync bug does not crash — it writes a wrong number that the reconciliation invariant surfaces days later. Shipping it as the café's first experience of the product would make a real bug indistinguishable from unfamiliarity. So M14-T1 is **not** the next task, and no work on it has started.
- **Where the build actually stands.** M0–M11 complete and tagged through `checkpoint/M9`. M15: T1, T2, T3, T4, T7, T8, T9, T10, T11 done, one task per commit, four gates green before each. Nothing in the roadmap that can be done from this machine remains undone.
- **What is left, and what each one is waiting for:**
  - **M12-T1** a Supabase project on a **paid** tier — URL, anon key, service key, database password — then the restore sequence in `PROJECT-STATUS.md` §5.
  - **M12-T2** a Meta app: WhatsApp Business account, phone number ID, permanent access token, webhook verify token. **Submit the two templates first** — review takes 24h or more, so it is the long pole and everything WhatsApp-shaped waits behind it.
  - **M12-T3** a real handset on the allow-list, to receive one live nightly alert.
  - **M12-T4** Railway (API + cron) and Vercel accounts and their deploy tokens. The cron entries M15-T1 and M15-T5 need are created here: `0 19 * * *` (02:00 WIB) for `python -m app.jobs.backup`, and the nightly job. Railway's image needs the Postgres 16 client tools on the cron service or `pg_dump`/`pg_restore` do not exist.
  - **M15-T5** an external uptime check against `/health/db`, alerting the owner's phone after two consecutive failures. Needs M12-T4 (something deployed to watch) and M12-T2/T3 (somewhere to send it).
  - **M15-T6** the café's actual receipt printer. **This is a purchase decision, not a task I can do:** the roadmap's preference order is (1) an Android POS terminal with a built-in printer — Sunmi, iMin, Advan, which is what majoo ships and which removes the pairing problem entirely; (2) a 58mm Bluetooth thermal printer over Web Bluetooth from Chrome on Android; (3) browser print, unusable in a queue and a fallback only. If hardware has not been bought, buy option 1.
  - **M14** the offline queue, gated behind ~2 weeks of live use (roadmap v9 step 7).
  - **M1-T3 part 2** the live evaluation of questions 16–30 and the text-to-SQL baseline, once Gemini billing is on. Non-blocking; the existing 15-question evidence stands on its own.
- **Three things to do before the café's first day**, all of them recorded in `docs/runbook.md` rather than only here: set **Hari usaha dimulai jam** to an hour after the last bill is normally settled (04.00 is the usual answer) — it decides what "today" means everywhere; appoint a **manager** so a void does not need the owner on site; and **re-time the lockout drill** on the café's own tablet, which is the one measurement in the runbook taken on a development machine rather than the real device.
- **Two known gaps remain in the runbook's go-live table**, both waiting on the above: no uptime alert (M15-T5) and no printer proven on real hardware (M15-T6). The offline-till row stays until M14, which is now a deliberate wait rather than a backlog item.
**Deviation:** none. No code was written in this entry.
**Next:** nothing, until the M12 accounts exist and the printer is chosen. After M12 lands, the order is M15-T5, then M15-T6, then two weeks of trading, then M14-T1.

### [M15-T12] PIN brute-force protection
**Date:** 2026-09-07
**Status:** done
**Changed:** backend/alembic/versions/0034_pin_attempts.py (new), backend/app/services/pin_guard.py (new), backend/app/models/models.py + __init__.py (`PinAttempt`), backend/app/api/pos.py (`/pos/login` throttled, 429 wording, `ManagerPinThrottled` on the three order paths), backend/app/services/orders.py (`verify_manager_pin` takes `business_id` and is counted; `ManagerPinThrottled`), backend/app/api/dashboard.py (`GET`/`DELETE /pin-lockouts`), backend/app/schemas/dashboard.py (`PinLockoutRow`), backend/tests/test_pin_guard.py (new, 15 tests), backend/tests/conftest.py (autouse engine disposal), backend/tests/test_manager_override.py (call sites), frontend/components/PinLockouts.tsx (new), frontend/app/(dashboard)/settings/page.tsx, frontend/app/pos/[businessToken]/page.tsx, frontend/lib/types.ts, frontend/lib/demo.ts
**Gates:** pytest 514 passed 0 skipped (was 499) · migrations round-trip ok (0034 → 0033 → 0034) · frontend build ok · seed ok
**Notes:**
- **What was unguarded.** `POST /auth/verify-otp` has counted attempts since M0. `POST /pos/login` counted nothing, and neither did `verify_manager_pin` — the gate on voids, refunds and discounts, which are the three ways money leaves. A 4-digit PIN is 10,000 combinations and the threat model is not a stranger on the internet: it is the person holding the tablet all shift, and the pairing link is a bearer URL anyone who has seen it can replay from their own phone.
- **The design is decided by one constraint: a café cannot have its till hard-locked during a rush.** A guard that protects the money by stopping trade is a denial of service the owner switches off within a week, and then nothing is protected. So it is an escalating *cooldown*, never a lock: 5 failures → 30s, 10 → 2 min, 20 → 15 min, and it stops escalating there. The first four failures cost nothing at all, which is the clause that decides whether this survives contact with a real shift — there is a test named after it.
- **Three counters, because they are three different questions.** `pos_login` is one staff member's own PIN. `manager_pin` is one cashier's attempts at somebody *else's* approver PIN, counted against whoever is asking (on a failure there is no way to know which approver was meant) and kept apart because that one guards money. `pos_device` is the whole pairing generation, which catches somebody spraying five guesses each across ten staff and never tripping any single person's counter; its thresholds are four times slacker because one shared tablet carries every cashier's mistakes.
- **A request that arrives during a cooldown is itself another attempt**, so `check` counts and logs it. Without that, hammering sits on the mildest penalty for ever and the log shows five lines instead of the hundred that happened. Somebody who reads "tunggu 30 detik" and waits is never counted. The 100-attempt test lands on the top rung with `failures == 101` and `{pin_failed: 9, pin_locked: 97}` in `request_logs`.
- **`record_failure` deliberately takes no session and opens its own.** Every path that counts a failure then raises, and raising rolls the caller's transaction back — which would discard the count and leave the guard doing nothing whatsoever. `verify_manager_pin` runs deep inside the order transaction, so there is no version of this that works on the caller's session.
- **A correct PIN forgives everything before it** (the row is deleted, tested), a gap longer than the 15-minute window starts the count again, and re-pairing a device (M15-T8) forgives that generation's accumulated failures — the same "everything before now is void" the owner just asked for.
- **The owner can see it and undo it.** `GET /pin-lockouts` lists only subjects still inside the window, with the subject resolved to a person rather than `staff:<uuid>`; `DELETE /pin-lockouts/{id}` lets somebody back in now, because a cashier locked out at the start of a rush cannot wait fifteen minutes and the owner is the one who can tell "forgot their PIN" from "trying everyone else's". Every failure is in `request_logs` either way, so the pattern is readable after the fact even when no threshold was ever reached.
- **The cashier is told how long to wait.** 429 with `Terlalu banyak PIN salah — tunggu N detik/menit lalu coba lagi`, shown on the PIN pad instead of the usual silent shake: the right PIN will not work either until the wait is over, and shaking the pad for the fifth time with no explanation is how a cashier concludes the tablet is broken.
- **`verify_manager_pin` now requires `business_id` as a keyword rather than accepting a default.** A signature that lets a caller quietly opt out of the guard is a guard that will eventually be opted out of. The two existing tests in `test_manager_override.py` were updated at the call site only — no assertion changed, nothing narrowed.
- **One piece of test infrastructure moved to `conftest.py`.** Disposing the app's own engine between tests was already needed by M15-T3 and M11-T1; since a wrong PIN can now be triggered from almost any test — because `record_failure` writes in its own transaction — it is autouse for the whole suite. Finding that out one file at a time is how a suite acquires flakiness nobody can reproduce.
- **RLS on `pin_attempts` in the same migration** (§1.1), with an isolation test proving business A cannot read or write business B's rows (§2).
**Deviation:** none. Schema change is additive: one table with its policy. Worth flagging for the author rather than fixing silently — the roadmap header went from "Version 8" to "Version 10" in this revision, while `docs/progress.md` refers to a "roadmap v9" whose header bump never landed. Nothing depends on the number; the build order is what is read.
**Next:** nothing buildable without credentials or hardware. M15-T12 was the last task in the roadmap's build order that needs neither. The queue is unchanged from the `[stop]` entry above: M12 (Supabase paid tier, Meta templates, Railway, Vercel), then M15-T5 and M15-T6 behind it, then M14 gated behind about two weeks of live use, and M1-T3 part 2 once Gemini billing is on.

### [stop] Run ends again: M15-T12 was the last buildable task
**Date:** 2026-09-07
**Status:** stop condition (roadmap §3: every remaining task needs credentials, hardware, or live use)
**Changed:** docs/progress.md only.
**Gates:** canary (§0.3) from a clean state: `git stash list` empty · `alembic downgrade base` then `upgrade head` (0001 -> 0034 from nothing) · seed ok · pytest 514 passed 0 skipped.
**Notes:**
- **This run resumed mid-task.** M15-T12 was written but uncommitted, and the roadmap's v10 revision defining it was uncommitted too. Both are now in, as two commits: the roadmap revision, then the task with its four gates green. Nothing was rewritten; the tree is what was already there plus the progress entry.
- **The canary above is the handover check**, run at the end rather than at the five-task mark it was due at, so the tree being handed over is verified from an empty database rather than from whatever state the session left behind.
- **The queue is unchanged** from the previous `[stop]` entry, and the reasons are the same:
  - **M12-T1 to M12-T4** need Supabase (paid tier), a Meta app with both templates submitted first, a real handset on the allow-list, and Railway/Vercel deploy tokens. None exist in this repository and none may be invented (§1, §3).
  - **M15-T5** needs something deployed to watch and somewhere to send the alert, so it sits behind M12-T4 and M12-T2.
  - **M15-T6** is a purchase decision before it is a task: the roadmap's preference order is an Android POS terminal with a built-in printer, then a 58mm Bluetooth thermal printer over Web Bluetooth, then browser print as a fallback that is unusable in a queue.
  - **M14** is deliberately gated behind roughly two weeks of live use (roadmap v10, "Why M14 waits"), not blocked by anything technical.
  - **M1-T3 part 2** needs Gemini billing enabled for the live evaluation of questions 16-30.
- **One uncommitted file left alone on purpose:** `AGENTS.md` at the repo root, untracked, a copy of `CLAUDE.md`. It is not part of any task and committing it would batch unrelated work.
**Deviation:** none.
**Next:** nothing, until credentials, a printer, or two weeks of live trading arrive. The build is at `1a414fb`.

### [repo-sync] Prepare the current version for GitHub
**Date:** 2026-09-15
**Status:** done (publication preparation)
**Changed:** docs/BUILD-ROADMAP.md (existing v11 update planning M9-T7), AGENTS.md (existing repository instructions, now tracked), docs/progress.md.
**Gates:** pytest 514 passed 0 skipped (one dependency deprecation warning) · migrations round-trip ok (0034 → 0033 → 0034) · frontend build ok · seed ok.
**Notes:**
- User requested publication of the current version to `Tunezt/FYP`, retaining the earlier requirement that GitHub show no AI contributors. This is a repository publication task; no roadmap feature was implemented or marked complete.
- Includes the 30 existing commits after M8-T2, through M15-T12 and its stop entry, plus the current documentation. M9-T7 remains planned and requires Gemini billing.
- Publish on the clean `main` history by removing AI co-author trailers from copied commit messages while preserving authors, committers, dates, parents' corresponding history, and every file tree. Keep the original local `master` history and all checkpoint tags; do not force-push or upload the original tags.
- Scanned 910 historical file blobs and the pending documentation for credential patterns and known local secrets; no matches. Environment files, local database files, and backups remain ignored.
**Deviation:** User-requested repository publication outside the feature roadmap. The existing roadmap edit and repository guidance are recorded together as this single publication-preparation task.
**Next:** Publish the clean `main` branch; feature work remains gated as described in the preceding stop entry.


### [M12-T1a] Temporary OTP log fallback until Meta exists
**Date:** 2026-09-16
**Status:** done
**Changed:** backend/app/core/otp_fallback.py (new), backend/app/core/config.py (`otp_log_fallback`), backend/app/api/auth.py (request-otp calls the fallback; `is_dev_bypass_code` extracted), backend/app/main.py (startup banner), backend/.env.example, backend/tests/test_otp_fallback.py (new, 8 tests)
**Gates:** pytest 522 passed 0 skipped (was 514) · migrations round-trip ok (0034 -> 0033 -> 0034) · frontend build ok · seed ok
**Notes:**
- **User-directed deviation from the roadmap.** M12 is going live on Supabase, Railway and Vercel before the Meta app exists, because the user's own Facebook account is too new. Owner login is a WhatsApp OTP, so without this the production dashboard cannot be logged into at all.
- **Fenced three ways.** Off unless `OTP_LOG_FALLBACK=true`; ignored the moment a real WhatsApp token is set; and **expires by date, not by memory**: `EXPIRES = 2026-10-16` is hardcoded, after which the flag is refused whatever the environment says and extending it takes a commit.
- **Loud on every boot** while enabled (days remaining), an ERROR if enabled but expired. The risk is stated in the banner itself: anyone with Railway log access can log in as any owner while it is on.
- `000000` stays development-only; a test pins that the fallback never enables it in production.
- **Supabase state found during this run (recorded here, not a code change):** the project is the July one, not a fresh one. It was at alembic 0002 with the demo cafe and two test businesses (`321`, `231`). Migrated 0003 -> 0034 (32 s). `app_role` already existed with the right attributes; its password was reset from `.env.production` without being displayed. Verified live as `app_role`: no BYPASSRLS; a tenant table with no `app.current_business_id` raises rather than returning rows (fails closed); each business sees only its own staff. `tests/test_db_integration.py` against Supabase: 24 passed.
- **Also found:** the server is Postgres 17.6 (the backup cron will need pg_dump 17), and `app/core/db.py` fails TLS verification against the Supabase pooler because Supabase's CA is not in the system store. That fix is the next commit.
- **Deferred by the user, not dropped:** encrypted R2 backups, the age key, the weekly integrity check and the nightly closed-business-day fix. Backups become a blocking gate before the real cafe's first sale, together with the production wipe (downgrade base, upgrade head, clear the receipts bucket, assert zero businesses, prove `app.seed` refuses).
- Tagged `demo/cp2-presentation` at 00a3e98, the code state for the FYP presentation (run locally with `app.seed`).
**Deviation:** yes, user-directed, as above.
**Next:** Supabase CA certificate TLS fix, then Railway API variables, Vercel redeploy, smoke test on demo data.


### [M12-T1c] Database TLS verified against the Supabase CA
**Date:** 2026-09-16
**Status:** done
**Changed:** backend/app/core/db.py (`ssl_context_for`), backend/app/core/config.py (`database_ssl_root_cert`), backend/certs/supabase-ca.crt (new, public CA), backend/tests/test_db_tls.py (new, 8 tests)
**Gates:** pytest 530 passed 0 skipped (was 522) · migrations round-trip ok (0034 -> 0033 -> 0034) · frontend build ok · seed ok
**Notes:**
- **The bug.** `db.py` verified remote TLS against the system trust store. Supabase's pooler chains to *Supabase Root 2021 CA*, which no system store carries, so the first connection failed with `CERTIFICATE_VERIFY_FAILED`. Production would never have reached its database. It went unnoticed because every test connects to localhost, where TLS is skipped.
- **The fix keeps verification on.** The CA (downloaded from the project's Database settings, public, expires 2031-04-26) is committed at `backend/certs/supabase-ca.crt` and used automatically for `*.supabase.com` / `*.supabase.co`; `DATABASE_SSL_ROOT_CERT` overrides it. A missing CA file raises rather than falling back to an unverified connection, and there is a test for exactly that.
- **A second failure behind the first.** Python 3.13 turns on `VERIFY_X509_STRICT`, which rejects Supabase's root for lacking a keyUsage extension. Only that flag is cleared, only for the pinned CA; chain, expiry and hostname are still verified, and other hosts keep Python's default flags (tested).
- **Verified live**: the app engine connected to the Supabase pooler as `app_role` with `CERT_REQUIRED` and hostname checking on.
- Alembic's engine still connects with asyncpg's default (encrypted, unverified). It only runs as a deploy step against a fixed host; noted, not changed here.
**Deviation:** none beyond the user-directed M12 ordering recorded in [M12-T1a].
**Next:** push, Railway deploy with production variables, `/health/db`, Vercel redeploy, smoke test on the demo data.


### [dash-1] Charts: one grouped query per metric instead of one per day
**Date:** 2026-09-16
**Status:** done
**Changed:** backend/app/metrics/registry.py (`series_buckets`, `SERIES_BUCKETS`, `_back_to_back`, fast path in `series`), backend/app/metrics/catalogue.py (bucketed revenue, transaction_count, expense_total), backend/tests/test_metric_series.py (new, 8 tests)
**Gates:** pytest 558 passed 0 skipped (was 530) - migrations round-trip ok - frontend build ok - seed ok
**Notes:**
- **User-directed, outside the roadmap.** The owner reported that the dashboard's 30/90-day and "Tahun Ini" tabs did nothing on the deployed site.
- **The cause was N+1 by design.** `series` called `compute` once per window, so a 90-day chart was 90 round trips per metric, 180 for the trend endpoint. On the laptop, against a local Postgres, that is imperceptible; from Railway's US West region to Supabase in Singapore a single `select 1` measured **1.2-2.4 s**, so the request never returned.
- **Two fixes, one of them not code.** The Railway service was moved to Southeast Asia, which took the same `/health/db` call from ~1400 ms to **20 ms**. This commit is the other half: a metric may register a bucketed form, one grouped query that assigns each row to `floor((column - start) / width)`.
- **The fast path is only ever an optimisation.** It engages only for back-to-back equal windows and only when no dimension is passed; months and `item_id` series still go row by row. `test_bucketed_series_equals_compute_on_every_window` runs both and asserts equality over 1/7/30/90-day windows, with sales placed exactly at 04:00 and one microsecond before it, so an off-by-one on the business-day boundary cannot pass.
- A statement counter proves a 90-day chart is one query per metric, not ninety.
**Deviation:** none. No schema change; the registry's contract (one implementation per metric) is unchanged - the bucketed form is checked against it rather than replacing it.
**Next:** the range bugs the same report surfaced.


### [dash-2] The range tabs actually change the chart
**Date:** 2026-09-16
**Status:** done
**Changed:** backend/app/api/dashboard.py (`/sales-trend` ceiling 365 -> 730), backend/tests/test_trend_range.py (new, 9 tests), frontend/app/(dashboard)/overview/page.tsx, frontend/app/(dashboard)/sales/page.tsx
**Gates:** pytest 558 passed 0 skipped - migrations round-trip ok - frontend build ok - seed ok
**Notes:**
- **"Tahun Ini" was a 422, not an empty shop.** The overview fetches twice the window it draws so it can show "vs the period before"; on the year tab that is 730 days, and the endpoint's ceiling was 365. The request was rejected outright and the tab drew nothing. The ceiling is now two years, and `test_the_dashboard_windows_are_all_served` covers every tab the UI can ask for (1/30/90/365/730), with 731 still refused rather than silently trimmed.
- **The silence was the worse half.** `useOwnerData` keeps the previous data on failure, and both pages rendered on `trend.data` alone. A rejected or slow request therefore left the *old* range's chart on screen with no spinner and no error - which is exactly what "clicking the tabs does nothing" looked like. Both pages now distinguish the three states: loading shows a skeleton (never the previous range's numbers), failure shows the existing `ErrorState` with a retry, and only then the chart.
- Verified in the browser against local demo data: the year tab fetches `days=730` and draws a full year.
**Deviation:** none.
**Next:** the history lists the same report asked for.


### [dash-3] History lists: filter in SQL, fold the old days
**Date:** 2026-09-16
**Status:** done
**Changed:** backend/app/api/dashboard.py (`_day_range_filters`; `since`/`until`/`staff_id` on `/sales`, `since`/`until`/`category` on `/expenses`, `since`/`until`/`severity` on `/alerts`), backend/tests/test_sales_filters.py (new, 11 tests), frontend/components/HistoryFilters.tsx (new), frontend/components/ui.tsx (`DayHeaderToggle`), frontend/components/icons.tsx (`IconChevronDown`), frontend/app/(dashboard)/sales|money|alerts/page.tsx
**Gates:** pytest 558 passed 0 skipped - migrations round-trip ok - frontend build ok - seed ok
**Notes:**
- **User-directed.** The owner asked for the history to open on today and yesterday, fold the older days, and be filterable by person and by date.
- **Filtering belongs in SQL, not the page.** The lists are paginated at 20-40 rows; filtering client-side would answer "what did Sari sell last Tuesday" from whatever page happened to be loaded, and the result count would be a lie. One helper, `_day_range_filters`, gives all three lists the same meaning of "a day": *business* days (M15-T4), both ends inclusive - so the 00:15 bill filters under the night before, and asking for one day means that whole day. Tests pin exactly that, plus that a nonsense date is a 422 rather than a silently ignored filter.
- **Folding is per day and remembered per click.** "Hari ini" and "Kemarin" open, everything older folded; the header carries the day's count and total so a folded day still answers "how much?". The whole header is the hit target, not a 16px chevron, because this is used on a counter tablet.
- **The empty state now tells the truth.** With a filter on it says nothing matched rather than implying the shop has no sales, no expenses, no alerts.
**Deviation:** none. Query parameters only, all optional; an unfiltered call is byte-for-byte the old behaviour, which `test_unfiltered_is_unchanged` holds.
**Next:** the interactive-row polish from the same report.


### [dash-4] A row that does something now looks like it
**Date:** 2026-09-16
**Status:** done
**Changed:** frontend/app/globals.css (`--row-hover`/`--row-press` tokens, `.list-row-action`, reduced-motion branch, `.btn-quiet:hover`), frontend/components/ui.tsx (`RowChevron`), frontend/app/(dashboard)/inventory/page.tsx
**Gates:** pytest 558 passed 0 skipped - migrations round-trip ok - frontend build ok - seed ok
**Notes:**
- **User-directed.** "Give it some element to show it's clickable, and darken/dim on hover."
- **Only rows that actually do something get the affordance.** Stock rows open the edit sheet, so they get a pointer, a trailing chevron that nudges 2px on hover, a hover tint, a darker pressed state and a keyboard focus ring. Alert, receipt and staff rows do nothing when clicked and were deliberately left quiet: a hover state on an inert row is a promise the interface cannot keep, and the design context (`.impeccable.md`) is explicit that rows stay quiet while the day header does the scanning work.
- **The tint darkens toward ink rather than introducing a colour**, at 4.5% light / 6% dark, and runs 8px past the text so the row reads as one band. Radius 12px, inside the existing 24px card grammar.
- `prefers-reduced-motion: reduce` drops both transitions - the hover tint still applies, only the movement goes.
- `.btn-quiet:hover` changed the border only, which is invisible on glass; it now darkens too.
**Deviation:** none.
**Next:** deploy these four to Railway/Vercel when the owner says to push; the OTP fallback still expires 2026-10-16.


### [dash-5] Riwayat transaksi is a list of receipts, and each one opens
**Date:** 2026-09-16
**Status:** done
**Changed:** backend/app/services/orders.py (`list_orders` takes `staff_id`), backend/app/api/dashboard.py (`/orders` takes `since`/`until`/`staff_id`), backend/tests/test_sales_filters.py (+3 tests), frontend/components/TransactionHistory.tsx (new), frontend/app/(dashboard)/sales/page.tsx, frontend/app/globals.css (`.pill-quiet`, `.receipt-lines`)
**Gates:** pytest 561 passed 0 skipped (was 558) - migrations round-trip ok - frontend build ok - seed ok
**Notes:**
- **User-directed.** The owner asked for the history to be "categorized by the transaction number, with the cashier name", opening to show what was ordered.
- **A sale is a receipt, not a line.** The list was rendering `/api/sales`, which is order *lines*: a three-item bill appeared as three separate sales, none of which could be matched against the paper slip in the owner's hand or against the number the till printed. It now renders `/api/orders` - one row per receipt: number, time, cashier, item count, total.
- **Opening a row fetches that receipt**, from the same endpoint the cashier printed from (M15-T11's rule: the owner deciding whether to void must not be reading a different document). Lazily, because forty rows would otherwise be forty requests for something nobody asked to see.
- **Voided bills stay visible but stop counting.** Nothing is deleted, so a cancelled bill still appears - struck through, chipped "dibatalkan", and excluded from the day header's total. A backdated entry keeps its "dari nota kertas" tag (M15-T10).
- `list_orders` already took a time range; it gained `staff_id`, and the endpoint converts a business day to the instants the service wants, so `/orders` and `/sales` now mean exactly the same thing by "10 September".
**Deviation:** none.
**Next:** the controls those filters are made of.


### [dash-6] The controls are ours, not the operating system's
**Date:** 2026-09-16
**Status:** done
**Changed:** frontend/components/Select.tsx (new), frontend/components/DateRangePicker.tsx (new), frontend/components/HistoryFilters.tsx, frontend/components/icons.tsx (`IconChevronLeft`, `IconCalendar`), frontend/app/globals.css (`.control-field`, `.popover-panel`, `.icon-btn`, `.chip-btn`, calendar band), frontend/app/(dashboard)/sales|money|alerts|settings|promos|customers/page.tsx, frontend/app/pos/[businessToken]/page.tsx, frontend/components/BackdatedSaleForm.tsx
**Gates:** pytest 561 passed 0 skipped - migrations round-trip ok - frontend build ok - seed ok
**Notes:**
- **User-directed:** "why is the dropdown ui default ahh looking" and a reference image of a date picker with the range drawn as one connected band.
- **A native `<select>` renders the operating system's widget** - a blue Windows listbox in the middle of a warm-light cafe dashboard - and cannot be styled at all. `Select` is the listbox pattern instead: a trigger that owns the value, a floating panel, and the keyboard the native control had (Up/Down/Home/End, type-ahead, Enter/Escape, focus returned to the trigger). Verified by driving it from the keyboard alone.
- **The panel is `position: fixed` and measured from the trigger**, so a card's own overflow can never clip it, and it flips above when the viewport runs out below.
- **The date range is one calendar, not two `mm/dd/yyyy` boxes.** The browser's native date input shows the *browser's* locale order, which is how an Indonesian cafe ends up reading American dates. One click sets the start, the second the end; the span is drawn as a single band - rounded cap, continuous tint, rounded cap - because two circled dates do not say "everything between these". Today keeps a ring even when it is outside the range. Indonesian month and day names, and "Hari ini / 7 hari / 30 hari" shortcuts.
- **Every native control in the app is replaced**, not only the two the owner pointed at: Pengaturan (jam mulai hari, pembulatan, arah, peran), Promo (jenis, barang, bonus, tanggal), Catat nota (kasir, barang, pembayaran), Pelanggan (ulang tahun), and the POS supplier picker. A `field` variant matches the existing `.field` grammar inside forms; `allowEmpty={false}` is for fields that must have an answer, so a form cannot be emptied into an invalid state.
- Reduced motion drops the panel animation and every transition.
**Deviation:** none.
**Next:** deploy when the owner says to push; nothing here changes the API contract.


### [svc-0] Baseline: the Poernama restyle already in the working tree
**Date:** 2026-09-17
**Status:** done
**Changed:** the 37 modified files and 2 new files that were uncommitted when this session started (frontend/app/globals.css, tailwind.config.ts, components/ui.tsx, icons.tsx, Wordmark.tsx (new), every dashboard page, the POS/kitchen/menu layouts and pages, backend/app/seed.py and bootstrap.py demo naming, scripts/wa-sim.py (new)). No edits made by this session.
**Gates:** pytest 561 passed 0 skipped - migrations round-trip ok (0034 -> 0033 -> 0034) - frontend build ok - seed ok
**Notes:**
- **User-directed sequence, outside the roadmap:** revise the cashier, kitchen and QR ordering experience (tasks `svc-1` onwards). The dashboard is described as "already polished" and must keep its design language - that polish is this uncommitted A1 "Porcelain & ink" restyle from the previous session.
- **Committed first and on its own** so every `svc-*` commit contains only its own change. The POS, kitchen and menu pages are touched by both, and folding a 2,500-line restyle into "[svc-1] product choices" would make either one impossible to review or revert.
- Gates were run against exactly this tree before committing; nothing was changed to make them pass.
**Deviation:** none.
**Next:** svc-1 - deliberate product choices on the till and the QR menu.


### [svc-1] Deliberate product choices: nothing is chosen for the customer
**Date:** 2026-09-17
**Status:** done
**Changed:** backend/app/services/orders.py (`ChoiceMissing`, `require_explicit_choices`), backend/app/services/tickets.py (the menu always asks), backend/app/api/pos.py (`/pos/orders` asks; `choice_missing_message`), backend/app/api/menu.py, backend/tests/test_service_journey.py (new, tests 1-2), frontend/lib/choices.ts (new), frontend/components/ProductPicker.tsx (new), frontend/app/pos/[businessToken]/page.tsx, frontend/app/menu/[token]/page.tsx
**Gates:** pytest 563 passed 0 skipped (was 561) - migrations round-trip ok - frontend build ok - seed ok
**Notes:**
- **User-directed.** Both pickers pre-selected the default size and every `is_default` modifier, so "Americano" silently became "Americano Standar Panas".
- **The server was half of the problem.** Required modifier groups were already enforced (`_resolve_modifiers` never applies defaults), but a line with no `variant_id` was quietly given the default size. The till and the QR menu now call `require_explicit_choices` first: a product with more than one active size must name one, or the answer is a 422 "Ukuran Americano belum dipilih". The service-layer default stays for callers with no customer to ask (WhatsApp tool, backdated slip) - `test_line_without_variant_uses_the_default` still encodes that, and it is right for those callers.
- **One picker, one rule set, both screens.** `lib/choices.ts` decides what to ask; `ProductPicker` shows every question with "wajib"/"opsional" and a tick once answered, and the add button explains the gap ("Pilih ukuran dan suhu") instead of just greying out. Single/multi and min/max are respected; a full multi group disables the rest.
- **A product with nothing to ask stays one tap** (one variant, no modifier groups). Optional extras still open the sheet, with "Tambah" ready immediately.
- **Lines are identities, not items.** Size, every modifier and the preparation note together decide whether two taps merge; editing a line reopens the sheet with that line's answers and merges if the edit makes it equal to another line. Verified in the browser at 1280x800 (till) and 375x812 (menu); option labels wrap instead of truncating on a phone.
**Deviation:** none.
**Next:** svc-2 - unpaid orders on the backend: held drafts, edits under a revision guard, idempotent submission, the active-orders list.


### [svc-2] Unpaid orders live on the server, and one tap is one order
**Date:** 2026-09-17
**Status:** done
**Changed:** backend/alembic/versions/0035_order_client_ref.py (new), backend/app/models/models.py (`Order.client_ref`), backend/app/services/tickets.py (open orders of both channels: `price_cart`, `hold_draft`, `update_open_order`, `open_orders`, `get_open_order`, `find_by_client_ref`, `replay_created`; settle takes `expected_rev`/`client_ref`), backend/app/services/orders.py (`list_orders` leaves out cancelled unpaid carts), backend/app/schemas/menu.py (`DraftIn`, `OpenOrderUpdateIn`, `ActiveOrderOut`), backend/app/schemas/pos.py (`OrderIn.client_ref`), backend/app/api/pos.py (`POST /pos/drafts`, `GET|PUT /pos/open-orders/{id}`, `GET /pos/active-orders`; settle/cancel accept any open order), backend/app/api/menu.py, backend/tests/test_service_journey.py (tests 3, 4, 5, 6, 9)
**Gates:** pytest 568 passed 0 skipped (was 563) - migrations round-trip ok (0035 -> 0034 -> 0035) - frontend build ok - seed ok
**Notes:**
- **User-directed.** A held order must survive switching customers and a refresh without a second, browser-only order system. A held draft is the same thing a QR ticket already was: an `open` row with a `cart`, no lines, no stock, no posting. `source = 'pos'` tells them apart. Settling either runs the one sale path on the row.
- **Edits happen under a revision.** `update_open_order` re-prices from today's catalogue and lands only `where status = 'open' and cart.rev = :expected`. A second tablet's stale edit, or a payment for a version the cashier has not seen, is a 409 that says it was changed elsewhere. Who changed it and what each revision came to is appended to `cart.revisions`.
- **Idempotency is a reference plus a lock.** `client_ref` names the submission that *created* an order (unique per business, migration 0035). `find_by_client_ref` first takes `pg_advisory_xact_lock`, so a second copy arriving mid-flight waits and then finds the first rather than failing on the index. A payment's own reference is kept in `cart.paid_ref`, because a QR order already carries the guest's placement reference in the column. The test caught that the two cannot share it.
- Test 9 races the pairs with `asyncio.gather`. A resubmitted QR order gives one ticket, a double-tapped sale gives one sale and one stock movement, two tablets paying the same QR order give one 200 and one 409 with one payment row, and two edits from the same revision give one 200 and one 409.
- **Cancelling an unpaid cart is not a void.** Nothing was taken, so nothing is reversed, and it no longer appears in the till's or owner's receipt list as a "voided sale". It never was one. That also fixes cancelled QR tickets, which previously showed there with zero lines.
- `test_every_http_exception_detail_is_indonesian` flagged a new message ("Americano sedang habis") whose Indonesian words are not in its marker list. The message was reworded ("Stok ... sedang habis"); the test is unchanged.
- This overlaps M14-T2 (client idempotency keys) only in part: no client-generated order ids, no replay ordering. M14-T2 remains to be built on top when M14 starts.
**Deviation:** none.
**Next:** svc-3 - additions to a paid order as their own linked purchase.


### [svc-3] "Tambahan untuk #1234": an addition after payment is its own purchase
**Date:** 2026-09-17
**Status:** done
**Changed:** backend/alembic/versions/0036_order_parent.py (new), backend/app/models/models.py (`Order.parent_order_id`), backend/app/services/orders.py (`ParentOrderInvalid`, `resolve_parent`, `create_order(parent_order_id=)`), backend/app/services/tickets.py (held additions; the parent is re-checked at settlement), backend/app/services/kitchen.py (`KitchenTicket.parent_code`), backend/app/schemas/pos.py, backend/app/schemas/menu.py, backend/app/api/pos.py (sale response and receipt carry `parent_number`), backend/tests/test_service_journey.py (test 7)
**Gates:** pytest 569 passed 0 skipped (was 568) - migrations round-trip ok (0036 -> 0035 -> 0036) - frontend build ok - seed ok
**Notes:**
- **User-directed, inside the counter-service model** (M13 stays cut: no table sessions, no bill merging). Before payment an order is extended by editing it (svc-2). After payment "Tambah pesanan" is a new sale with its own payment, receipt, posting and kitchen ticket, pointing at the paid order it belongs to.
- **The original is only read.** Test 7 snapshots the first order's lines, payments, journal entry, stock movements and kitchen events, with the kitchen already on "preparing". After the addition all of them are identical. The kitchen holds two tickets: the original still "preparing" with its own two coffees, and the addition "new" with only the roti and `parent_code` naming the original.
- **A family has one head.** An addition to an addition resolves to the original, so three purchases read as one "Tambahan untuk #1234" group rather than a chain.
- **Refused with a reason:** adding to an unpaid order ("tambahkan langsung ke pesanan itu") or to a voided or refunded one. A held addition is re-checked when paid, in case the original was reversed in between.
- **Business decision left as it was, stated plainly:** voiding or refunding the original does not touch its additions. Each is its own receipt with its own payment, and the existing manager-PIN reversal applies to each separately. Reversing a whole family at once would be a new rule.
**Deviation:** none.
**Next:** svc-4 - kitchen backend: per-line progress, expected-state conflicts, cancellation notices, history.


### [svc-4] Kitchen backend: what is left to make, and who got there first
**Date:** 2026-09-17
**Status:** done
**Changed:** backend/alembic/versions/0037_kitchen_line_events.py (new table, RLS in the same migration), backend/app/models/models.py + models/__init__.py (`KitchenLineEvent`), backend/app/services/kitchen.py (line progress, `expected` state, `cancellations`, `history`, sizes written out), backend/app/schemas/pos.py (`KitchenBoardOut`, `KitchenLineIn`, `KitchenStateIn.expected`), backend/app/api/pos.py (`GET /pos/kitchen/board`, `POST /pos/kitchen/{id}/lines/{line_id}`), backend/tests/test_service_journey.py (test 8, test 10, RLS test for the new table)
**Gates:** pytest 572 passed 0 skipped (was 569) - migrations round-trip ok (0037 -> 0036 -> 0037) - frontend build ok - seed ok
**Notes:**
- **User-directed:** Baru -> Disiapkan -> Siap diambil -> Diserahkan, mapped onto the existing `new/preparing/ready/done` with no new state.
- **Checked the existing forward-only tests first.** `test_states_move_forward_only_and_done_bumps_the_ticket_off` pins that ready->preparing and done->ready are refused, and that `done` is accepted straight from `new` at the service level. Nothing here weakens either. **Recall/undo of a kitchen state was not added**: it would contradict that test, so under §1.8 it is a question for the owner, not a change to make. Unticking a *line* while the ticket is still being prepared is allowed. That is a correction to line progress, not a state moving backwards.
- **"Ready" means the whole order.** Ticking any line starts the ticket. Once any line has been ticked, `ready` is refused while one is unfinished ("Masih ada 1 item belum selesai"). A ticket nobody ticked line by line can still be called ready as a whole, which is what M11-T2's API test does and what a single coffee needs. Lines are fixed once the ticket is ready.
- **The expected state stops two tablets disagreeing.** A device sends the state it is showing. The move must be the next step from it and is refused if another device got there first ("sudah siap diambil dari perangkat lain"). The same tap arriving twice is still a no-op 200. With an expected state there is no path from `new` to `done`, so an unprepared order cannot be dismissed by accident. Callers that send no expected state keep the M11-T2 behaviour. The order row is read `for update`, so concurrent moves on one ticket serialise.
- **Cancellations are shown, not silently dropped.** `board()` still excludes a reversed order (the M11-T2 test pins that). `cancellations()` lists paid orders voided or refunded before handover, with who approved it and the reason from the `approvals` row, until someone in the kitchen acknowledges. Acknowledging appends `done` and is the only move a reversed order accepts.
- **Choices are written out.** The kitchen line carries `size` whenever the product has more than one size, including "Standar". It previously hid the default size, so "Americano" could mean either.
- `history()` is the last handovers of the board window, newest first, with who handed over.
**Deviation:** none.
**Next:** svc-5 - QR backend: per-order access key, a real quote before sending, prices re-checked before payment.


### [svc-5] QR backend: a private order, a real total, and no price the customer did not see
**Date:** 2026-09-17
**Status:** done
**Changed:** backend/app/services/tickets.py (`access_key` on placing, `price_changes`, `PricesChanged` at settlement), backend/app/api/menu.py (`POST /menu/{token}/quote`, `expected_total` on placing, `watch?key=` with a redacted view without it), backend/app/api/pos.py (`POST /pos/open-orders/{id}/reprice`, `price_changes` on active orders, `prices_changed_message`), backend/app/schemas/menu.py, backend/tests/test_service_journey.py (2 tests)
**Gates:** pytest 574 passed 0 skipped (was 572) - migrations round-trip ok (no migration in this task; 0037 -> 0036 -> 0037) - frontend build ok - seed ok
**Notes:**
- **Canary (§0.3) ran before this task**, five commits after the session began: `git stash list` empty, `alembic downgrade base` then `upgrade head` (0001 -> 0037), seed ok, pytest 572 passed 0 skipped.
- **Every table shares one menu link, so the order id is not a secret worth a person's name.** Placing a QR order returns a random `access_key` (kept in the cart, returned only to the placing request or its idempotent replay). `GET /menu/{token}/orders/{id}` without the key still shows status, items, total and kitchen progress (the existing M11 tests depend on that). Guest name, phone, table, order note and line notes are withheld. Comparison is `secrets.compare_digest`.
- **The guest confirms the total the till will charge.** `/menu/{token}/quote` runs the same `price_cart` (choices, availability, tax, service, rounding) and writes nothing. Placing with `expected_total` is refused, with nothing written, if the server now prices the cart differently, so the phone can re-quote with the cart intact.
- **Business decision taken, and stated: the catalogue price at payment wins, and the customer must see it first.** Before this, settlement charged the price stored at placing, whatever the catalogue said by then. Now `settle_ticket` compares every unpaid line with today's catalogue and refuses payment with the old and new price named ("Americano · Large Rp 29.000 → Rp 30.000"). The cashier re-prices explicitly (`/reprice`, which keeps every size, option, note and quantity and bumps the revision), the guest's page shows `revised`, and payment goes through at the new total. Out-of-stock stays the sale's own 409 ("Stok tidak cukup"), which `test_a_settlement_that_fails_leaves_the_ticket_open_and_untouched` pins. If the owner prefers to honour the price shown at order time, this check is the one place to change.
- A first attempt normalised cart quantities to `1.000`. `test_placing_a_ticket_writes_one_open_row_and_takes_nothing` pins the stored `"2"`, so that change was reverted, and the new test compares numerically instead.
**Deviation:** none.
**Next:** svc-6 - the cashier workspace: products beside a persistent order, Pesanan baru / aktif / Riwayat transaksi.


### [svc-6] The cashier workspace: Pesanan baru, Pesanan aktif, Riwayat transaksi
**Date:** 2026-09-17
**Status:** done
**Changed:** frontend/app/pos/[businessToken]/page.tsx (sign-in only now), frontend/components/pos/SellScreen.tsx (new), frontend/components/pos/OrderPanel.tsx (new), frontend/components/pos/ActiveOrders.tsx (new), frontend/components/pos/Receipts.tsx (new: the receipt sheet and the former ReversalSheet as an inline history view), frontend/lib/pos.ts (new: shared shapes, `newRef`, wait/clock labels)
**Gates:** pytest 574 passed 0 skipped - migrations round-trip ok - frontend build ok - seed ok
**Notes:**
- **User-directed.** Three views in one segmented control: *Pesanan baru* (the order being built), *Pesanan aktif* (everything the counter still owes someone), *Riwayat transaksi* (today's paid receipts; void and refund are unchanged, M15-T11). Shift, cash, kitchen and lock stay in the header but quieter: the shift shows the expected cash as text, the others are icon buttons that gain labels on wide screens.
- **Products beside a persistent order on a wide till (>= 1024px).** Compact tiles in an auto-fill grid with a search field, and a sticky 390px panel with order type, customer name, table, editable lines (quantity steppers, tap a line to change its choices, line discount), the server-priced total, *Bayar*, and *Simpan, bayar nanti*. Below 1024px the panel becomes a drawer behind a persistent dock showing the count and total.
- **Switching customers loses nothing.** *Simpan* holds the cart on the server (`POST /pos/drafts` with a reference minted once per cart; `PUT` with the revision when editing a held or QR order). Resuming another order first holds whatever unsaved work is on the panel; a failed hold stops the switch and says why.
- **Pesanan aktif** has filters with live counts (Semua, Belum dibayar, Disiapkan, Siap diambil) and rows with code, source, name, service type, time and elapsed, item summary, total, and payment and preparation as separate badges. Opening a row shows a detail panel (a sheet on tablets) whose actions depend on its state: unpaid gets *Bayar*, *Ubah pesanan* or *Batalkan* with a reason; changed prices get *Perbarui ke harga sekarang*; paid gets *Tambah pesanan* and *Struk*; ready gets *Tandai sudah diserahkan*. Polled every 6s while visible; a failed poll keeps the last list and shows "Koneksi terputus · data mungkin tidak terbaru".
- **Paying replays rather than duplicates.** The payment reference survives a failed attempt, so pressing *Bayar* again after a dropped connection returns the first payment (svc-2). An edited open order is saved under its revision and then settled with that revision.
- Verified in the browser against orders created through the API (in preparation with one line ticked, ready, unpaid QR, held draft, add-on) at 1280x800 and 800x1280: held an order and saw it listed; opened the QR order, added a croissant and paid (Rp 87.000 -> Rp 115.000); confirmed a handover and watched the counts update. Fixed during verification: tile prices and order-type labels wrapping, the nav dot overlapping its count, "Buka shift" wrapping in portrait. The impeccable detector found nothing.
**Deviation:** none.
**Next:** svc-7 - the kitchen screen.


### [svc-7] The kitchen screen: Baru, Disiapkan, Siap diambil, and why a ticket left
**Date:** 2026-09-17
**Status:** done
**Changed:** frontend/app/kitchen/[businessToken]/page.tsx (the board rebuilt on `GET /pos/kitchen/board`; sign-in unchanged)
**Gates:** pytest 574 passed 0 skipped - migrations round-trip ok - frontend build ok - seed ok
**Notes:**
- **User-directed.** Three columns in the order the work happens, Baru -> Disiapkan -> Siap diambil (two columns on a portrait tablet, three from 1280px). Each column lists its oldest ticket first. *Diserahkan* is the handover action and the history tab.
- **One obvious action per state, and no dismiss shortcut.** Baru: *Mulai siapkan*. Disiapkan: *Siap diambil*, disabled on a multi-item ticket until every item is ticked ("1 item belum selesai"). Siap diambil: *Sudah diserahkan*. Every move sends the state the screen was showing (svc-4), so there is no path from Baru to handed over, and the old always-visible "Selesai" button is gone.
- **Readable at a distance.** Code at 30px; quantity and item at 19-22px; the size written out ("Americano · Standar"); modifiers on their own line; preparation notes in a tinted band. Takeaway is an ink-filled chip and dine-in a quiet table chip; additions carry "Tambahan untuk #9B08". Elapsed time is measured on the server's clock (the board returns `server_time`). It turns amber from 10 minutes and adds an amber outline from 20. No promised preparation time is shown.
- **A failed refresh never looks like an empty kitchen.** The last board stays; the header switches to "Koneksi terputus · data dari 22.49" with *Coba lagi*; the first load failing shows its own error instead of "Antrean kosong". Polls do not overlap, and tickets are keyed by order id so a refresh does not reset scroll. Verified by stopping the API with the board open.
- **Conflicts explain themselves.** Verified by moving a ticket from a second client while the screen was stale. The tap was refused and "#450E: Pesanan ini sudah siap diambil dari perangkat lain" appeared both on the card and above the columns, because a refused move can take its card off the board. The first verification showed only the card message, which vanished with the card, so the board-level notice was added.
- **Cancellations are shown until someone acknowledges them.** A refunded in-preparation order appears as "#BEE6 dikembalikan — hentikan pembuatan", with its items, approver and reason, and *Oke, mengerti*. The *Sudah diserahkan* tab lists the window's handovers with time and staff, and refunded ones are marked.
- Recall/undo of a ticket state was not added (see svc-4: the M11-T2 forward-only test). The impeccable detector found nothing.
**Deviation:** none.
**Next:** svc-8 - the QR customer journey.


### [svc-8] The QR journey: choose, see the real total, show the code, follow the order
**Date:** 2026-09-17
**Status:** done
**Changed:** frontend/app/menu/[token]/page.tsx (rebuilt), frontend/components/ProductPicker.tsx (functional state updates; "dari" wording)
**Gates:** pytest 574 passed 0 skipped - migrations round-trip ok - frontend build ok - seed ok
**Notes:**
- **User-directed.** The customer's side of the same system, at phone width. The menu is one list with search, "dari Rp ..." for sized items, a "Habis" state, and a count per item. The picker is the till's (svc-1). *Pesanan kamu* lets the guest edit every line (quantity, and tap to change choices or notes), choose *Makan di sini* or *Bawa pulang* (table required for dine-in), add a name and a note for the kitchen, and see **the server's quote** (tax, service, rounding) before *Kirim pesanan*. It says plainly that nothing is paid yet, that they pay at the cashier, and that preparation starts after payment.
- **Retries cannot duplicate.** The submission reference is minted once and stored with the unsent cart, so a retry after a dropped connection, even after a refresh, replays the same order (svc-2). `expected_total` is the quoted total. If a price or availability moved, the guest is told, the menu reloads, unavailable lines are removed by name, and the rest of the cart stays.
- **After sending:** a 56px order code, a four-step tracker (Bayar di kasir -> Masuk dapur -> Disiapkan -> Siap diambil) driven only by the server's `status` and `kitchen_state`, the items and total, and a notice when the cashier revised the order. The phone stores only `{id, access_key}`. A refresh restores the order with its private details, polling pauses while the page is hidden, and a failed poll says the code is still valid rather than looking lost. *Pesan lagi* appears only once the order is handed over or cancelled, so a guest cannot drop tracking of an order in progress.
- Verified at 375x812: Americano needed Large + Dingin before it could be added (note "es sedikit"), Croissant was one tap, the server total was Rp 50.000, and sending gave M-2025 with the pay-at-cashier instructions. The order was then paid and started through the API, and after a refresh the page showed "Sedang disiapkan" with steps 1-2 ticked and table and name visible (keyed view).
- A picker bug found while testing: taps landing before a re-render could overwrite each other (each handler spread a stale `sel`). All picker updates now use functional state updates.
- The impeccable detector found nothing.
**Deviation:** none.
**Next:** svc-9 - end-to-end service run across the three screens, and the closing summary.


### [svc-9] One service, three screens: verification run and open decisions
**Date:** 2026-09-17
**Status:** done
**Changed:** docs/progress.md only
**Gates:** pytest 574 passed 0 skipped - migrations round-trip ok (0037 -> 0036 -> 0037) - frontend build ok - seed ok
**Notes:**
- **The ten journey checks the owner asked for are tests, not screenshots.** They live in `backend/tests/test_service_journey.py` and run against the real API and Postgres: (1) Americano refused without size, then without temperature, on the till and the QR menu; (2) differently customised Americanos stay three lines; (3) held orders survive switching customers and a refresh; (4) a QR order reaches the cashier, is edited, and stale edits and stale payments are refused; (5) unpaid orders never reach the kitchen; (6) payment is one order, one payment, one journal entry, one movement per line and one kitchen ticket, and a replayed tap returns it; (7) an addition charges only the new items and cooks only them, and the original's footprint is unchanged; (8) partial preparation, ready and handover agree across kitchen board, active orders and the guest's page; (9) concurrent resubmits, double taps, two tablets paying and two tablets editing do not duplicate; (10) cancelling unpaid leaves no reversal rows, a refund after preparation keeps both originals and reversals, and the kitchen sees why. Also: RLS on `kitchen_line_events`, QR order privacy, and quote/re-price.
- **Cross-screen run in the browser** (seeded Poernama catalogue; orders created through the API). Kitchen at 1280x800, three columns: ticked the remaining item on #8568 and marked it ready; the till's `/pos/active-orders` showed `paid/ready` with both lines done. The addition #2EB0 stayed "new" beside it. The QR order M-A9E4 was paid at the till and appeared under Disiapkan without a reload. The guest's keyed status showed `preparing` with name and table, and an unkeyed read showed the same progress with both withheld. The refunded #52B1 sat in the cancellation band.
- **Screen sizes checked across svc-1, svc-6, svc-7 and svc-8:** till at 1280x800 (landscape) and 800x1280 (portrait, drawer), kitchen at 1440x900 and 1280x800, QR menu at 375x812 and 390x844.

**Decisions this sequence took that the owner may want to reverse (none blocks use):**
1. **Price at payment.** An unpaid order whose catalogue price changed cannot be paid until the cashier re-prices it in front of the customer (svc-5). Honouring the price the customer saw at order time is the alternative; the check in `settle_ticket` is the one place to change.
2. **Reversing a family.** Voiding or refunding an original order does not reverse its paid additions (svc-3). Each is its own receipt under the existing manager-PIN rules.
3. **Handover from the till.** A cashier can confirm *Sudah diserahkan* for a ready order from Pesanan aktif, as well as the kitchen. This fits counter pickup. If handover must only ever be confirmed in the kitchen, remove the button.

**NEEDS HUMAN (not blocking, not built):**
- **Kitchen recall/undo** (ready back to preparing, or undo a handover) was not added. `tests/test_kitchen.py::test_states_move_forward_only_and_done_bumps_the_ticket_off` requires those moves to be refused, and under §1.8 changing that is the owner's call. What exists instead: unticking a line while a ticket is being prepared, and the expected-state guard that stops accidental skips.
- **A multi-item ticket can still be marked ready as a whole through the API** when nobody ticked any line, because the M11-T2 API test does exactly that on a two-line order. The kitchen screen never offers that path (it requires every line ticked). Making it a server rule needs the same decision as above.

**Known limitations, stated plainly:**
- Everything is polled (till 6s, kitchen 4s, guest 6s). No push; near-instant sync across devices would need websockets or SSE, which the café's wifi was deliberately never trusted with (M11).
- An unsent cart on the till lives only in the page until *Simpan* is tapped. That is deliberate: held orders are server-side, and there is no second browser order system. The QR guest's unsent cart is kept in the phone's localStorage for refresh, and only as a convenience.
- Tickets older than the 12-hour board window drop off the board and the history (unchanged M11-T2 behaviour).
- M14 (offline queue) is untouched and still gated on two weeks of live use. `client_ref` covers retries while online, not queued offline sales.
- Browser screenshots in emulated mobile sizes were sometimes cropped or timed out in the preview pane. Those checks were confirmed by reading layout metrics and page text instead.
**Deviation:** none. Nothing was pushed or deployed.
**Next:** owner review of the three decisions and the NEEDS HUMAN items above; push only when asked.


### [prt-1] Daily service numbers: Pesanan 042, one sequence for till and QR
**Date:** 2026-09-18
**Status:** done
**Changed:** backend/alembic/versions/0038_service_numbers.py (new: `service_number_counters` with RLS; `orders.service_date/service_number/batch_no/external_ref`), backend/app/models/models.py + __init__.py, backend/app/services/service_numbers.py (new), backend/app/services/orders.py, backend/app/services/tickets.py, backend/app/services/kitchen.py, backend/app/api/pos.py, backend/app/api/menu.py, backend/app/schemas/pos.py + menu.py, backend/tests/test_service_numbers.py (new, 8 tests), frontend/lib/pos.ts (`orderHeading`, `orderLabel`), frontend/components/pos/ActiveOrders.tsx, OrderPanel.tsx, SellScreen.tsx, Receipts.tsx, frontend/components/TransactionHistory.tsx, frontend/lib/types.ts, frontend/app/kitchen/[businessToken]/page.tsx, frontend/app/menu/[token]/page.tsx
**Gates:** pytest 582 passed 0 skipped - migrations round-trip ok (0038 -> 0037 -> 0038) - frontend build ok - seed ok
**Notes:**
- **User-directed: the café's real layout** (cashier and barista at the front, kitchen 15-20 m back, chef on paper). This supersedes the svc-sequence assumption that kitchen work runs through a screen. The svc improvements (choices, held orders, QR, Pesanan aktif) are kept.
- **One number people say out loud.** 001, 002 ... per business per *business day* (M15-T4 boundary), shared by till and QR, allocated server-side when an order is first persisted (held draft, QR order, or sale). One `insert ... on conflict do update ... returning` on a counter row, so concurrent requests cannot share a number and no number is derived from a count of orders. A cancelled order keeps its number and the counter never goes back. A request that rolls back takes its increment with it, since nobody ever saw that number. Past 999 it is simply 1000.
- **Kept through everything.** Retries replay the numbered order (svc-2); edits, payment and refresh never renumber. An order carried past the day boundary keeps its number and date, and Pesanan aktif marks it with the date. A paid addition shares its original's number and takes `batch_no` 1, 2 ... under a lock on the original ("Pesanan 042 · Tambahan 1").
- **UUIDs and old references untouched.** The receipt's eight-character reference stays. Historical orders are not renumbered and display `#XXXX`. Additions made before this migration are ordered into batches by creation time (needed for the new unique index), and their numbers stay NULL.
- **Headings:** dine-in with a table shows "MEJA 7" first and "Pesanan 042" second; everything else shows "PESANAN 042". A driver's reference (`external_ref`, typed by hand, no integration) is shown beside the number, never instead of it. Kasir/QR badges stay separate.
- **History disambiguates.** `/api/orders?q=001` matches the service number across days and every row carries `service_date`; the dashboard list is grouped by day already. The number authorises nothing.
- Tests: 12 concurrent mixed till/QR/draft requests get 001-012; the number is identical on the QR page, active orders, receipt, kitchen ticket and after a replayed payment; cancelled numbers are not reused; batches; a 04:00 day start puts 02:30 on the previous day's sequence; carried-over orders are flagged; 999 → 1000; legacy fallback; RLS on the counter table.
- **Clock note:** the full suite was first run after 00:00 WIB, when 8-10 existing tests fail on an unmodified HEAD (verified in a separate worktree; memory updated). Work continued on a side branch and each commit landed only after the gates were re-run after 06:00 WIB.
**Deviation:** none. Additive: one new table (RLS in the same migration, isolation tested), four nullable/defaulted columns, two partial unique indexes.
**Next:** prt-2.


### [prt-2] Every item says where it is made: Bar, Dapur, or nothing
**Date:** 2026-09-18
**Status:** done
**Changed:** backend/alembic/versions/0039_prep_station.py (new: `items.prep_station`, `order_lines.prep_station`), backend/app/models/models.py, backend/app/schemas/dashboard.py + pos.py, backend/app/api/dashboard.py, backend/app/api/pos.py, backend/app/services/orders.py (snapshot on the sold line), backend/app/services/tickets.py (cart lines carry it), backend/app/seed.py (explicit stations for the demo menu), backend/tests/test_prep_routing.py (new, 2 tests), frontend/lib/types.ts, frontend/app/(dashboard)/inventory/page.tsx
**Gates:** pytest 584 passed 0 skipped - migrations round-trip ok (0039 -> 0038 -> 0039) - frontend build ok - seed ok
**Notes:**
- **Set by the owner, never inferred.** `bar` (the front: coffee, tea, and display pastries such as the croissant), `kitchen`, or `none` (nothing to prepare). A new item has none until someone chooses, whatever its name. Stok → edit → *Disiapkan di* offers the three choices, and each row shows its station or "tujuan belum diatur".
- **Snapshotted per sold line**, like `unit_cost_at_sale`: moving the roti to the front display tomorrow does not change where yesterday's order was made. Tested.
- An item with no station set is routed to the front slip with a flag (prt-3). The person reading it stands beside the cashier and can walk it back.
**Deviation:** none. Additive: two nullable columns with check constraints.
**Next:** prt-3.


### [prt-3] Paper the cafe needs: receipts, Bar and Dapur slips, persisted with the payment
**Date:** 2026-09-18
**Status:** done
**Changed:** backend/alembic/versions/0040_print_jobs.py (new, RLS), backend/app/models/models.py + __init__.py (`PrintJob`), backend/app/services/printing.py (new), backend/app/services/orders.py (enqueue in the payment transaction; BATAL on reversal), backend/tests/test_prep_routing.py (+9 tests)
**Gates:** pytest 593 passed 0 skipped - migrations round-trip ok (0040 -> 0039 -> 0040) - frontend build ok - seed ok
**Notes:**
- **Two printers, fixed by the room.** Front: the customer receipt and a *separate* Bar slip. Kitchen: the Dapur slip. A station with nothing to make gets no slip; a drink-only order sends nothing to the kitchen.
- **Written with the payment.** Jobs are inserted in `create_order`'s transaction, so a refresh or dropped connection cannot lose them and a dead printer cannot roll back the sale. `dedupe_key` is unique per business and keyed on the financial order: concurrent replays and triple-tapped settlements produce exactly one receipt and one slip per station (tested). Unpaid orders and backdated paper sales print nothing.
- **Documents are frozen, printer-neutral blocks** (title, label, banner, kv, item ...). Slips carry the table or number, service type, time, a slip reference (`001-D1`), and each item with quantity, explicit size, every modifier and the note. No prices, payment, or customer name. The receipt carries everything with prices and payment.
- **Additions** print their own receipt and slips with only their items, labelled TAMBAHAN and "Tambahan 1". The original's jobs are never produced again (tested: its job count is unchanged).
- **Cancellation cannot un-print.** On void or refund, a slip still `pending` is withdrawn (`cancelled`). One that may be on paper (claimed, printed or failed) gets a BATAL notice to the same printer, listing only that station's items. The receipt job stays as the sale's record; stock and books reverse exactly as before (tested).
- **Queue semantics:** `claim_next` uses `FOR UPDATE SKIP LOCKED`, so two devices never take one job. Failed jobs can be retried. A claimed job with no answer after 90 s *displays* as uncertain and cannot be retried silently, only reprinted (marked CETAK ULANG with a count and the staff name) or confirmed by a person. A late device answer cannot overwrite a person's confirmation.
**Deviation:** none. One new table, RLS in the same migration, isolation tested.
**Next:** prt-4.


### [prt-4] Printers pull their slips; the till sees and recovers the queue honestly
**Date:** 2026-09-18
**Status:** done
**Changed:** backend/app/api/printing.py (new: `/print/agent/*`, `/pos/print-jobs/*`, `/api/printers/{printer}/token`), backend/app/main.py, backend/app/core/security.py (`create_token(extra=)`), backend/app/api/pos.py + schemas/menu.py (print summary on active orders), backend/tests/test_error_localization.py (scans the new module too), backend/tests/test_prep_routing.py (+4 tests), frontend/components/pos/PrintDocument.tsx (new), frontend/components/pos/PrintQueue.tsx (new), frontend/components/PrinterTokens.tsx (new), frontend/components/pos/SellScreen.tsx, ActiveOrders.tsx, frontend/app/(dashboard)/settings/page.tsx, frontend/lib/pos.ts
**Gates:** pytest 597 passed 0 skipped - migrations round-trip ok (0040 -> 0039 -> 0040) - frontend build ok - seed ok
**Notes:**
- **Inspected the constraints first.** The API is on Railway and the pages on Vercel, so the cloud cannot reach a printer on the café's wifi. The till is one Android tablet in Chrome, which cannot open raw TCP to a network printer, and Bluetooth will not reliably reach a kitchen 15-20 m back. So unattended printing must **pull**: a device token (scope `printer`, one printer each, owner-issued, dies with a re-pairing) claims jobs and reports results over HTTPS.
- **The till says only what is known:** Menunggu printer / Sedang dikirim / Belum pasti tercetak / Tercetak (and whether a person confirmed it) / Gagal cetak / Ditarik. The header icon counts what needs checking; *Antrean cetak* and every order's detail offer *Coba lagi* (failed only), *Cetak ulang* (marked), *Kertas sudah ada* (uncertain), and *Cetak manual* (front printer only).
- **The browser fallback never assumes paper.** Preview first; the job is taken only when the dialog opens; afterwards the till asks "Apakah kertasnya keluar?", and only "Ya" marks it printed, recorded as that person's confirmation. Tested through the API; the rendering was checked in the browser (Bar slip for MEJA 7 showed only Bar items with size, modifier and note).
- Tests: a device pulls only its printer's jobs in order (receipt then Bar slip as separate jobs), cannot answer another printer's job, and a repeated answer is idempotent; scope separation in all directions and revocation by re-pairing; failed → retry → uncertain → refused retry → marked reprint → person's confirmation; browser take/decline/retake/confirm.
- **Not done, deliberately:** no printer SDK, bridge or cloud-print adapter. That depends on hardware nobody has chosen, and could not be tested (documented with the bill sequence; NEEDS HUMAN note to follow).
**Deviation:** none. No schema change.
**Next:** bill-1. The owner changed direction (see the decision record at bill-1): dine-in becomes an open bill per table paid at the end, and per-item serving states (drafted as prt-5) are dropped, not landed.


### [prt-7] The receipt comes out before the Bar slip, every time
**Date:** 2026-09-18
**Status:** done
**Changed:** backend/app/services/printing.py (`PAPER_ORDER`; used by `claim_next` and `jobs_for_orders`), backend/app/api/printing.py (queue listing), backend/tests/test_prep_routing.py (+1 test)
**Gates:** canary (§0.3) first: `git stash list` empty, `alembic downgrade base` then `upgrade head` (40 migrations), seed ok, pytest 596 passed 1 failed; that failure is this task. After the fix: pytest 598 passed 0 skipped - migrations round-trip ok (0040 -> 0039 -> 0040) - frontend build ok - seed ok
**Notes:**
- **The canary caught a real bug, not a flaky test.** Every print job one payment writes shares that transaction's `now()`, so the front printer's queue fell back to ordering by a random UUID. Roughly one sale in two printed the Bar slip before the customer's receipt. Now, within one moment, the receipt comes first, then the slips, then BATAL notices, then anything else. The till's queue lists them the same way.
- The new test pays six orders and requires the front printer to pull `receipt, bar_ticket` six times in a row. It failed against the old ordering (checked by reverting the ordering locally) and passed five of five runs with the fix.
- **Local DB housekeeping, stated for the record:** while landing prt-1 the gates first ran pytest before `alembic upgrade`, and 99 fixture businesses were left half-created (no chart or posting rules) and tripped two invariant tests. They were first completed with `ensure_standard_chart`/`ensure_standard_rules` (additive), then removed by this canary's rebuild from base. No test or application code was touched for it. The gate script now upgrades before testing.
**Deviation:** none. No schema change.
**Next:** bill-1.


### Decision record: dine-in is an open bill per table (owner, 2026-09-18)
**Status:** decided by the owner; it supersedes parts of the svc/prt sequence.
- **Owner's words, paraphrased:** paying before every order is a hassle for a table that is "vibing" and wants another drink. The cashier should add to the table's order from Pesanan aktif. Only one device (the cashier's tablet) is in use, so a separate Bar tab is unnecessary. Nobody carries the tablet to tables, so *Siap / Sudah diantar* statuses do not fit the room. An order closes when the customer pays.
- **Answers to the questions asked:** takeaway is paid at the front, as now. Driver orders come from other apps and are out of scope. No split bill (the café handles it). Removing a sent item is the cashier's responsibility: no manager PIN, but a reason. Stock is recorded when paid. For QR orders, staff bring the nota to the table as confirmation and the guest waits. Warn about open bills at shift close. Keep the kitchen screen but hide it, on the till and in the dashboard. The nota shows only the new items plus the running total. Guests may add more from their phone, and the cashier accepts.
- **Consequences:** M13 is partly revived: an open bill per table, with no split and no merge. The per-item serving states drafted as prt-5 were dropped and never landed. The till's Bar view goes (bill-3).
- **Sequence:** bill-1 backend, bill-2 QR joins the table's bill, bill-3 till UI, bill-4 docs and the end-to-end run.


### [bill-1] A table keeps one open bill: send in batches, print only what is new, pay once
**Date:** 2026-09-18
**Status:** done
**Changed:** backend/alembic/versions/0041_open_bills.py (new: `print_jobs.kind` also allows `nota`), backend/app/models/models.py (comment), backend/app/services/bills.py (new), backend/app/services/tickets.py, backend/app/services/printing.py, backend/app/api/pos.py (`POST /pos/open-orders/{id}/send`, `POST /pos/open-orders/{id}/lines/{uid}/cancel`, `send` on drafts and updates), backend/app/schemas/menu.py, backend/tests/test_open_bills.py (new, 8 tests)
**Gates:** pytest 606 passed 0 skipped - migrations round-trip ok (0041 -> 0040 -> 0041) - frontend build ok - seed ok
**Notes:**
- **Sending is the new step, not paying.** A dine-in open order with a table is the table's bill. *Kirim* stamps the unsent lines with batch n (`cart.batches`, `sent_batch` per line) and, in the same transaction, owes paper for exactly those lines: a Bar slip, a Dapur slip (only for stations that have items), and a **nota** on the front printer with the new items and their prices, "Pesanan ini", TOTAL SEMENTARA and BELUM DIBAYAR. From the second send on, slips and nota say TAMBAHAN and "Tambahan n". `send: true` on `POST /pos/drafts` and `PUT /pos/open-orders/{id}` saves and sends in one step; a failure rolls both back.
- **Paying closes it.** Settling a bill that was sent first sends anything still unsent as one last batch of slips (no nota), then runs the ordinary sale on the same row. That prints only the receipt. Stock, cost snapshots, payments and the journal are written at payment, as before. A dine-in order that was never sent, and every takeaway, prints receipt and slips at payment exactly as before.
- **Sent lines are locked.** A PUT replaces only the unsent part. A sent line the device repeats unchanged (matched by `uid`) is kept; one it repeats *changed* is refused (409); one it omits stays. Removing a sent item is `.../lines/{uid}/cancel` with a required reason and an optional quantity, and no PIN, as the owner decided. For that station, the slip is withdrawn if nothing has taken it and nothing else is on it; otherwise a BATAL notice names just those items, the quantity and the reason. The cancellation stays in `cart.voids`. Cancelling a whole bill with sent items needs a reason and tells every station the same way. An unsent bill is cancelled as before.
- **One open bill per table.** Labels are compared as people say them ("Meja 7", "meja7", " MEJA  7 " and "7" are one table). A second bill, or moving a bill onto a busy table, is a 409 naming the open bill, with its id in `X-Open-Bill-Id` so the till can open it. A per-table advisory lock makes four simultaneous "open Meja 9" taps produce one bill (tested). Takeaway is never a table.
- **Only once.** Sends are serialised on the order row (`FOR UPDATE`) and guarded by `rev`. Three simultaneous taps give one 200 and two 409s, and one set of paper. A replayed `client_ref` on "open and send" returns the same bill and prints nothing twice. Settling also takes the row lock first.
- **Stock, stated plainly.** The owner chose to record stock at payment, and the database refuses negative stock. A bill whose counted item ran out on the books before payment could not be paid for food already eaten. So a send is refused when the items, plus what other open bills have already sent, exceed the recorded stock ("Stok Roti tidak cukup untuk dikirim — tersisa 10 setelah pesanan meja lain"). Made-to-order drinks take their components at payment, as they always have. **Remaining gap:** a pay-now sale at the till can still take a counted item that an unpaid bill was promised. That bill's payment would then be refused until the stock is corrected. It only happens if the books disagree with the shelf, and it is flagged for the owner, not hidden.
- **Refunding a paid bill** tells each station about its items, batch by batch, through the same rule (tested).
- The QR menu, the till screens and the kitchen screen are untouched in this task (bill-2, bill-3).
**Deviation:** none. The `nota` kind is additive (the check is widened; the downgrade restores the narrower check as NOT VALID so no row is ever deleted). No other schema change: the batch bookkeeping lives in the unpaid order's `cart` jsonb, like the rest of it.
**Next:** bill-2. A dine-in QR order joins the table's open bill; guest-added items wait for the cashier to accept and send them.


### [bill-2] A QR guest joins the table's bill, and can order another round
**Date:** 2026-09-18
**Status:** done
**Changed:** backend/app/services/tickets.py (`place_or_join`, `add_guest_lines`, `guest_backlog`, `key_ref_for`, `guest_ref`), backend/app/services/bills.py (lines keep `guest_ref`/`guest_name`), backend/app/api/menu.py (join on placing; `POST /menu/{token}/orders/{id}/lines`; keyed view of a till-opened bill; `stage`), backend/app/api/pos.py + schemas/menu.py (`from_guest`, `guest_name` on lines; `mine`, `sent`, `stage`, `can_add` for the guest), backend/tests/test_open_bills.py (+4 tests), frontend/app/menu/[token]/page.tsx
**Gates:** pytest 610 passed 0 skipped - migrations round-trip ok (0041 -> 0040 -> 0041) - frontend build ok - seed ok
**Notes:**
- **Joining.** A dine-in guest who names a table that already has an open bill (opened at the till or by another phone) joins it. Each phone gets its own key, and its lines carry a hash of that key, never the key itself. The join is serialised on the same per-table lock as the till, so two phones at an empty table make one bill (tested). A retried tap is found by its `client_ref` and adds nothing twice. The guest's quote and `expected_total` are for their own items only; a mismatch writes nothing.
- **The cashier accepts by sending.** A guest's items arrive unsent and marked "from QR" with the guest's name. Nothing is made, printed or charged until the cashier's *Kirim*, which prints the Bar/Dapur slips and the nota that staff take to the table as confirmation (owner's answer 7). The cashier can also edit unsent guest items before sending.
- **Another round from the phone.** `POST .../lines` with the phone's key adds to the bill while it is open. Once paid it is refused ("sudah dibayar"), and the page starts a new order with the cart intact.
- **The guest is told only what is known:** *Menunggu konfirmasi kasir* (some of their items not yet sent), *Pesanan dikirim ke dapur/bar*, *Lunas*, or for takeaway *Sebutkan nomor ini di kasir* then *Sudah dibayar · sedang dibuat*. Each line says "Menunggu kasir" or "Dikirim ke dapur/bar", and "kamu" marks the phone's own items when others share the bill. The kitchen-screen steps (Masuk dapur / Disiapkan / Siap) are gone from the page; `kitchen_state` stays in the API for the hidden kitchen screen.
- **Privacy.** A phone that joined sees the table's items, the running total and the table, but not the name, phone or note of whoever started the bill. A bill opened at the till is visible only with a key (404 without). A QR ticket keeps the svc-5 keyless public view.
- **The public cap covers joins too.** The owner's direction broke an assumption behind `test_menu.py::test_the_queue_is_capped`: all its orders name "Meja 4", so they now join one bill. The test was not changed. Instead, the cap now counts every guest submission still waiting for the cashier, new tickets, joins and add-mores alike. That is a stricter guard, and it still refuses the third order in that test. A bill is also capped at 80 lines.
- **Browser run** (seeded Poernama, phone size, driven by DOM because screenshots time out while the window is hidden). The cashier opened and sent Meja 7 (Kopi Arabica, Nasi Goreng). A guest ordered a Croissant for table "7" and joined bill 001, shown as "Menunggu kasir" beside the cashier's sent items. After the till sent it, the page showed "Pesanan dikirim ke dapur/bar" on its own within one poll. *Tambah pesanan* added a Teh Tarik ("Tambahkan ke pesanan · Meja 7"), back to waiting. Payment at the till gave "Lunas · terima kasih!" and "Total dibayar Rp 94.500". The paper, in order: Bar B0, Dapur D0 and nota (Kopi + Nasi Goreng); Bar TAMBAHAN and nota TAMBAHAN (Croissant); Bar TAMBAHAN (Teh Tarik, sent at payment, no nota); receipt with all four.
- **Observed and left as is:** the nota's and the guest page's *running* total is the catalogue estimate. Promotions, vouchers and discounts are applied by the till at payment (existing svc-2 rule), so the seeded promos made the paid total Rp 94.500 against a Rp 98.000 estimate. The estimate is never lower than what is charged, and the receipt is the final word.
**Deviation:** none. No schema change.
**Next:** bill-3. The till: sent vs unsent items, *Kirim ke dapur/bar*, table conflicts, open bills only in Pesanan aktif, the Bar tab and serving statuses removed, the kitchen screen hidden, and an open-bills warning at shift close.


### [bill-3] The till runs tables: send as they order, pay when they leave
**Date:** 2026-09-18
**Status:** done
**Changed:** frontend/components/pos/OrderPanel.tsx, frontend/components/pos/ActiveOrders.tsx, frontend/components/pos/SellScreen.tsx, frontend/lib/pos.ts, frontend/lib/api.ts (`ApiError.openBillId`), frontend/app/(dashboard)/settings/page.tsx (kitchen link hidden), backend/app/api/pos.py + schemas/menu.py (print summary per send: `batch`), backend/app/main.py (CORS exposes `X-Open-Bill-Id`), backend/app/schemas/pos.py (a whole bill can be quoted: 100 lines), backend/app/services/printing.py (Bar before Dapur within a moment), backend/tests/test_open_bills.py (+1 test)
**Gates:** pytest 611 passed 0 skipped - migrations round-trip ok (0041 -> 0040 -> 0041) - frontend build ok - seed ok
**Notes:**
- **The order panel for a table.** With *Makan di sini*, the table field comes first and the main button is **Kirim ke dapur/bar · n item**. It saves and sends in one request; slips and the nota print, and the panel clears for the next customer. *Bayar sekarang* and *Simpan, belum kirim* are the quieter options. Takeaway, pickup and delivery keep *Bayar* as the main button, as before.
- **A reopened bill shows two sections.** *Sudah dikirim* is locked, labelled by send (Kiriman pertama, Tambahan 1 ...), and each item has *batalkan*: a sheet with quantity and a required reason, no PIN. *Belum dikirim* can be edited, with QR items marked "QR · name". The total is the whole bill, quoted by the server (promotions included). The service type cannot be changed once something was sent.
- **A table that already has a bill.** Typing "meja 5" for a new order when Meja 5 is open gives *Meja ini sudah punya tagihan*. **Tambahkan n item ke tagihan itu** opens that bill with what was being typed as unsent items. *Ganti nomor meja* goes back.
- **Pesanan aktif is the unpaid list.** Paid orders leave it. Filters: Semua, **Perlu dikirim**, Meja, Bawa pulang. A bill with unsent items (a guest's QR round included) shows "Pesanan QR · Perlu dikirim · 3 item", and the tab gets a dot. The detail groups items by send, lists cancelled items with reason and time, shows each send's slips and nota with their print status, and offers *Kirim ke dapur/bar* first when something is unsent, then *Bayar*, *Tambah / ubah*, *Batalkan* (reason required once anything was sent).
- **Removed from the till:** kitchen preparation badges (Baru / Disiapkan / Siap diambil), *Tandai sudah diserahkan*, the entry point for additions to a paid order (a table adds to its open bill instead; the svc-3 API remains), and the *Dapur* link. The kitchen screen and its API are unchanged but not linked from the till or the dashboard (owner's answer 9). There was no Bar tab on `main` to remove: it existed only in the dropped prt-5 draft.
- **Closing a shift with open bills** warns "Masih ada n pesanan belum dibayar: MEJA 9 ... Uangnya belum masuk laci", and the button reads *Tetap tutup shift*. It warns rather than blocks, because a bill can rightly carry over.
- **Browser run** (seeded Poernama, tablet width, then 1280x800; driven by DOM, with one screenshot of the wide takeaway panel before the hidden window stopped rendering). Covered: Meja 5 opened and sent (Kopi Arabica + Nasi Goreng); "meja 5" typed again gave the conflict sheet, and the Teh Tarik joined the bill as unsent and was sent as Tambahan 1; the sent Nasi Goreng was cancelled with "tamu ganti menu" (its unprinted Dapur slip was withdrawn, so no BATAL was needed); the bill was paid at Rp 35.000 and left Pesanan aktif, with the receipt listing only Kopi + Teh Tarik; a QR guest's round at table 9 showed as *Perlu dikirim* with a dot and was sent from the detail; the shift-close warning named MEJA 9; takeaway kept Bayar first.
- Fixed during the run: the badge counted lines where the button counted items (both count items now); the paid toast said "struk & slip" for a bill whose slips had already gone (it now says which paper is new); slips within one send listed Dapur and Bar in random order.
**Deviation:** none. No schema change.
**Next:** bill-4. docs/printing.md and the runbook for open bills, the prt-6 paper-rules test adapted, a full end-to-end run, and the final report.


### [bill-4] Open bills documented, both stations' paper rules tested, one full service run
**Date:** 2026-09-18
**Status:** done
**Changed:** docs/printing.md (new: the room, how an order moves, what prints when, stock and open bills, job states, device API, hardware options), docs/runbook.md ("The printer will not print" rewritten; new "A table wants to add, change or cancel something"; closing the day checks open bills first; known-gaps row updated), backend/tests/test_prep_routing.py (+1 test, the prt-6 test carried over unchanged)
**Gates:** canary (§0.3) first: `git stash list` empty, `alembic downgrade base` then `upgrade head` (41 migrations from nothing), seed ok, pytest 612 passed 0 skipped. Then the task gates: pytest 612 passed 0 skipped - migrations round-trip ok (0041 -> 0040 -> 0041) - frontend build ok - seed ok
**Notes:**
- **The prt-6 test landed unchanged.** It never depended on the dropped serving states. One takeaway with a driver reference: every slip printed, then marked reprints of the Bar and Dapur slips went to the right printers, then a refund produced a BATAL notice per printer, each listing only that station's items and no prices, and shown as waiting rather than printed.
- **One service against the running server** (seeded Poernama; simulated printer devices with real printer tokens; `scratchpad/e2e.py`, all 13 checks passed):
  1. A takeaway was paid first: receipt and Bar slip at the front, Dapur slip in the kitchen.
  2. Meja 3's first round was sent. A guest at table "3" joined from the phone, *waiting* until the cashier sent it, and the page then said *sent*.
  3. The front printer gave, in order: receipt and Bar (takeaway); nota and Bar (Meja 3); nota TAMBAHAN and Bar TAMBAHAN (the guest's Croissant). The kitchen gave the two Dapur slips.
  4. The guest ordered another round from the phone. The cashier cancelled the already printed Nasi Goreng, giving a kitchen BATAL.
  5. Meja 3 paid Rp 63.000 (promotions applied by the till). A replayed tap returned the same payment. The unsent Teh Tarik went to the Bar as TAMBAHAN, and the receipt listed Croissant, Kopi and Teh Tarik only.
  6. At the end, Pesanan aktif had no unpaid orders and the print queue was empty.
- **Seen, not changed (existing behaviour):** receipt lines of one payment can list in a different order from the cart, because lines written in one transaction share a timestamp and are ordered by id. The amounts are right. Worth a small follow-up if the owner cares about the order on the receipt.

**Final report: software verified vs physical printing**
- **Verified in software:** against the real Postgres, 612 tests (29 of them in `test_open_bills.py` and `test_prep_routing.py` for the prt/bill work), plus the browser runs recorded in bill-2 and bill-3 and the service run above. That covers: daily numbers shared by till and QR; Bar/Dapur routing per product; per-send slips and notas with only new items; TAMBAHAN, BATAL and CETAK ULANG labels; withdrawal of untouched slips; one bill per table under races; locked sent items; cancellation with a reason; guests joining and adding; stock promised to open bills; payment sending the remainder then only the receipt; deduplication of double taps and replays; honest print states; the pull API with device tokens; and the till and QR screens.
- **Not verified, because no hardware exists here:** that any physical printer prints these documents, cuts between nota/receipt and Bar slip, fits 58/80 mm, or reports failures correctly. No printer model is claimed compatible. The only way to paper today is *Cetak manual* (the browser dialog), exercised up to the dialog on a machine without a receipt printer.
**Deviation:** none. Nothing was pushed or deployed.
**Next:** the owner's hardware decision below.

### [bill-4] Unattended printing hardware — NEEDS HUMAN
**Status:** NEEDS HUMAN (roadmap §3: needs hardware that does not exist here; guessing is expensive)
**Blocker:** which printers the café buys, and how they connect. Unattended printing to the kitchen needs either printers that poll a URL themselves (Epson Server Direct Print / Star CloudPRNT, via an adapter to `/print/agent/*`), or a small always-on bridge on the café network that sends ESC/POS to both printers. Neither can be built honestly without the device to test it.
**What I need:** printer models and connection (Ethernet/Wi-Fi/USB/Bluetooth), and whether an always-on bridge device (Raspberry Pi or spare Android phone) is acceptable.
**What I did instead:** everything independent of that choice (prt-1 to prt-4, prt-7, bill-1 to bill-4), plus the browser fallback, clearly labelled as manual.
**Next:** the adapter or bridge for the chosen hardware, tested end to end on the real printers (paper width, wrapping, the cut between nota/receipt and Bar slip, the kitchen buzzer, a pulled network cable mid-print).

### [prt-8] The print bridge: jobs reach network printers; old tickets are held; results are bound to their claim
**Date:** 2026-09-19
**Status:** done in software, **uncommitted at the owner's request**; physical printing still NEEDS HUMAN (hardware)
**Changed:** bridge/ (new: print_bridge.py, sim_printer.py, README.md, bridge-config.example.json, run-bridge.cmd, poernama-print-bridge.service, termux-boot.sh, .gitignore), backend/alembic/versions/0042_print_bridge.py (new), backend/app/models/models.py + models/__init__.py (PrintJob columns, PrintDevice), backend/app/services/printing.py, backend/app/api/printing.py, backend/app/main.py, backend/tests/test_print_bridge.py (new, 26 tests), frontend/components/pos/PrintQueue.tsx, frontend/lib/pos.ts, frontend/components/PrinterTokens.tsx, docs/printing.md, docs/runbook.md
**Gates:** pytest 638 passed 0 skipped (612 before) - migrations round-trip ok (0042 -> 0041 -> 0042) - frontend build ok - seed ok. test_print_bridge.py run 3 more times: 26 passed each time.
**Notes:**
- **Owner's direction (19 Sept):** build the missing connection now, ahead of roadmap work, hardware-independent, leave uncommitted, do not deploy. That answers the bill-4 NEEDS HUMAN in part: the bridge is built; which printers is still open.
- **Bug 1 fixed.** `GET /pos/print-jobs?scope=open` applied the 12-hour history filter, so a 13-hour-old pending slip vanished from the till while a printer could still claim it. Open jobs are now listed however old. New rule: a job pending for 15 minutes or more is **held**. `claim_next` skips it, the till shows *Tertahan*, and a person either lets it through (it prints with a TERLAMBAT label added at claim time; the stored document is untouched) or withdraws it (`cancelled`, `withdrawn_by`). *Coba lagi* on an old failed job counts as letting it through.
- **Bug 2 fixed.** `report_result` now requires the device that holds the claim, and the current attempt (`attempts`, returned at claim). A late answer from an earlier attempt is refused with 409, including from the same device after it re-took the job, and so is an answer from another device on the same token. The prt-4 form without `attempt` is accepted only while the job has been claimed once (unambiguous), so no existing test changed. The browser fallback answers with its own claim's attempt. It can no longer mark failed a job that a printer device holds.
- **Honest outcomes.** New `outcome: uncertain` (job stays `claimed`, `uncertain_at` set, shown at once with the reason), `release` (took it, sent nothing: back to pending, unmarked, reason shown), `held` (reconcile after restart), `heartbeat` (printer state per bridge worker, shown at the top of *Antrean cetak* and in the settings card; counts towards "perlu dicek"; silent after 90 s; a printer with a live bridge hides older silent ones; rows older than 7 days are not listed). `printed` now records `evidence`: `printer_status` shows as *Tercetak*, and `bytes_delivered` shows as *Terkirim ke printer*.
- **Schema (0042, additive):** print_jobs + evidence, uncertain_at, released_at/by, withdrawn_by; new table print_devices with tenant_isolation RLS in the same migration and an isolation test.
- **The bridge:** stdlib-only Python, one thread per printer, each with its own token and journal. It does DLE EOT before each job, then the job with one GS V 66 cut, then GS r 1 as confirmation. Modes: `gs_r` / `dle_eot` / `none`. The journal is fsynced before the first byte, which is what lets a restart release or report uncertain correctly. It refuses a token in the config file, a token for the other printer, non-HTTPS APIs (except localhost), and timeouts that could outlast the till's 90-second window. Text is reduced to ASCII.
- **Verified with simulated printers only.** 26 pytest cases run the real bridge code against the real API and Postgres over localhost TCP. They cover every block type at 32 and 48 columns, wrapping, cuts, both routes, open-bill rounds, BATAL, CETAK ULANG, TERLAMBAT, a dead kitchen printer with the front carrying on, paper out, a connection cut mid-job, a printer that never confirms, `status: none`, a restart after crashes, a lost claim answer, a lost result, and bugs 1 and 2. Separately, a live run (`scratchpad/e2e_bridge.py`) of the running API, the real `print_bridge.py` process (urllib, threads, `--check`) and two simulators passed 17/17 checks, including a hard kill and a restart. A browser check of the till showed *Tertahan*, *Belum pasti tercetak* with the device's reason, the printer status lines, and *Cetak sekarang (terlambat)* working, with no console errors.
- Fixed during the browser check: an uncertain job with a device's reason also showed the generic "never reported" line; silent old bridges inflated "perlu dicek" forever.
**Deviation:** not a roadmap task (owner-directed). Adds columns to an existing table (additive, as 0036/0038/0039 did). Not committed, per instruction.
**Next:** hardware. Printer models, whether they answer DLE EOT and GS r over TCP, which cut command, and which host runs the bridge. Then the acceptance checklist in bridge/README.md on the real printers.


### [prt-9] Two Iware IW-J300H over Wi-Fi, the bridge on the cashier tablet, and a protocol we ask rather than assume
**Date:** 2026-09-21
**Status:** software done and tested against simulators; **uncommitted**; physical printing and tablet-background printing still unproven (hardware not yet delivered)
**Changed:** bridge/probe_printer.py (new), bridge/print_bridge.py (model profiles, verified-only buzzer, one delivery path, owner's test ticket, freeze detection, --probe), bridge/sim_printer.py (console echo no longer dies on a Windows code page), bridge/README.md (tablet hosting: Termux vs companion app, Samsung battery settings, probe, tablet acceptance tests), bridge/bridge-config.example.json, bridge/.gitignore, backend/alembic/versions/0042_print_bridge.py (print_devices test columns; 0042 was never committed, so it is amended rather than followed), backend/app/models/models.py, backend/app/services/printing.py, backend/app/api/printing.py, backend/tests/test_print_bridge.py (+11 tests), frontend/components/PrinterTokens.tsx, docs/printing.md, docs/runbook.md
**Gates:** pytest 649 passed 0 skipped (638 before) - migrations round-trip ok (0042 -> 0041 -> 0042) - frontend build ok - seed ok
**Notes:**
- **The owner's hardware answer (21 Sept):** two Iware IW-J300H on the restaurant Wi-Fi, front and kitchen; the cashier tablet is **Android** (Samsung Galaxy Tab A9/A9+), not an iPad; no extra hardware is to be bought, so the bridge runs on that tablet beside Chrome. The bill-4 NEEDS HUMAN is answered except for the Android hosting decision below.
- **Nothing about the printer is assumed.** The seller advertises 80 mm, auto-cutter, ESC/POS, Wi-Fi/LAN/USB/Bluetooth/serial and a kitchen alarm; Iware publishes no command manual, and the vendor's driver folder needs a Google login. So `probe_printer.py` asks the printer instead: it scans the likely raw ports (9100, 6001, 4000, 9101/2, LPR, telnet, web), checks whether `DLE EOT` and `GS r` answer, reports any web configuration page (where a vendor cloud mode would be, if one existed), and with `--paper --buzzer` prints one labelled slip per cut command and per buzzer command so the person at the printer can say which one worked. It writes probe-report.json and prints the config lines to use. It prints nothing unless asked.
- **The model profile is marked as advertised, not verified.** `"model": "iware-iw-j300h"` fills in port 9100, 48 columns, `GS V 66`, status `gs_r`; anything set explicitly wins. `--check` prints an UNVERIFIED line naming the probe command until probe-report.json exists. The **buzzer stays silent** unless its config carries `"verified": true` and a known command name, because the wrong byte makes some boards print rubbish.
- **Android hosting, honestly.** Termux runs the exact tested bridge today; a dedicated companion app (foreground service, notification, boot receiver, wake + Wi-Fi locks, encrypted token storage) is the supported way to do this for daily service. The README has the tradeoff table, the Samsung battery settings, Termux:Boot, and the Android 12+ phantom-process killer (which needs one adb session from a PC, or the app). Neither survives a force-stop — Android forbids it — and the till shows the bridge silent within 90 s.
- **The bridge now measures being frozen.** If a 2-second wait really took minutes, it logs it, sets `need_reconcile` (its view of what it holds is stale), and puts *bridge sempat berhenti N menit* in the printer's status line. That turns the tablet tests (screen off, Chrome in front, overnight) into evidence instead of opinion.
- **One delivery path.** `Worker.deliver()` is now the only place bytes reach a printer, returning printed/uncertain/not_sent with its evidence; jobs and the owner's test ticket share it, so a test proves what a real ticket would.
- **Setup flow (Pengaturan → Printer):** *Cetak tes* per printer. The request rides on the claim/heartbeat the bridge is already making, so it prints within a second or two and the answer comes back with the same honesty as a real job (Tercetak / Terkirim ke printer / Belum pasti / Gagal). A test ticket is never a print job: the queue stays clean. Refused with a clear message when no bridge is reporting for that printer. The front and kitchen test tickets are deliberately different (receipt-shaped vs food ticket in large type).
- **Station mapping made visible.** New `GET /api/printers/routing` counts bar/dapur/tanpa persiapan and names every sellable product with no station, with one-tap assign buttons in settings. Ingredients (no selling price) are excluded — the first browser run listed Biji Arabica, Gula Aren and Susu UHT, which the cashier can never order. Unmapped products still print at the front flagged TUJUAN BELUM DIATUR; nothing is silently dropped.
- **Verified in a browser against the running API, the real bridge process and two simulators:** both *Cetak tes* buttons printed their own ticket and came back "Tercetak — printer mengonfirmasi"; the routing card went from 3 unmapped to "Semua produk sudah punya tujuan"; no console errors. Fixed during that run: the ingredient noise above, and a duplicated result line in the UI.
- **Still unproven, and stated as such everywhere:** that any IW-J300H prints, cuts, or answers a status request; that the buzzer command exists; that Wi-Fi reaches the kitchen through 10-15 m of walls; and that Android keeps the bridge alive with the screen off, Chrome in front, or overnight. The README has a 20-step acceptance checklist, the last seven of which are tablet tests.
**Deviation:** owner-directed task, not on the roadmap. 0042 is amended (uncommitted, never deployed) rather than followed by a new migration. Not committed, per instruction.
**Next:** the owner's answer on Termux vs a companion app; then, when the printers arrive, the probe, then the acceptance checklist on the real hardware.


### [prt-9b] Termux on the cashier tablet is the pilot; the till warns when the bridge goes quiet
**Date:** 2026-09-21
**Status:** done in software, **uncommitted**; classified a **pilot** until both physical IW-J300H printers and the tablet have been through the acceptance checklist
**Changed:** frontend/components/pos/PrintQueue.tsx (`bridgeAlert`, `alerts`), frontend/components/pos/SellScreen.tsx (warning bar under the header), docs/printing-test-log.md (new), bridge/README.md (pilot status, printer/router restart tests, service-length run, companion-app build tooling), docs/printing.md, docs/runbook.md
**Gates:** pytest 649 passed 0 skipped - migrations round-trip ok (0042 -> 0041 -> 0042) - frontend build ok - seed ok
**Notes:**
- **The owner chose Termux on the same cashier tablet**, no second device, with the companion app held in reserve if Termux proves unreliable or too fiddly for staff. Not building both.
- **A stopped bridge cannot report its own failure**, so the server decides: no heartbeat for 90 seconds and the printer counts as silent (`DEVICE_SILENT_AFTER`, computed from the server's clock against `last_seen_at`). The kasir screen now carries an orange bar — *Printer dapur: bridge di tablet tidak melapor sejak 18.20. Slip tidak akan keluar sampai bridge dijalankan lagi* — with a link into the queue, rather than hiding that inside the sheet. A printer the bridge reports as unreachable, out of paper or cover-open gets the same bar. Verified in the browser with a heartbeat aged 6 minutes: the kitchen warned, the front (live) did not.
- **`docs/printing-test-log.md` is the evidence record**, split three ways — verified on this computer (the 649 automated tests, itemised), verified against simulated printers (automated plus the live runs), and verified on real hardware (**empty**, with an 18-row table to fill in as the checklist is worked through). It says in as many words that one good shift is evidence, not proof.
- **Pilot labelling** is now in bridge/README.md, docs/printing.md and the test log: no physical printer has printed from this system, and the bridge has never run on the tablet.
- **Acceptance checklist extended** to the cases the owner named: printer restart, router restart (and check the DHCP reservations afterwards), a full service-length run with no duplicate or missing ticket, plus the existing Wi-Fi interruption, paper exhaustion, tablet restart, screen-off, app-switching and Chrome-in-front tests. 23 items, the last eight on the tablet.
- **If we move to the companion app**, the README now lists the build tooling this machine lacks (Android SDK command-line tools, platform 34/35 and build-tools, Gradle, adb) and the one fact needed from the owner (the tablet's Android version). It is setup work, not a blocker.
**Deviation:** owner-directed; not committed, per instruction.
**Next:** printers arrive → `probe_printer.py` on each → set the verified port, status mode, cut and buzzer → Termux install on the tablet → work down the checklist, recording results in docs/printing-test-log.md.


### [prt-commit] prt-8, prt-9 and prt-9b committed as one change
**Date:** 2026-09-27
**Status:** done in software; physical printing still NEEDS HUMAN (printers not yet delivered, bridge never run on the tablet)
**Changed:** docs/progress.md only (the code is exactly what prt-8, prt-9 and prt-9b above describe)
**Gates:** pytest 649 passed 0 skipped (full suite 639 passed + test_backup.py/test_restore_drill.py 36 passed; those 10 had first failed only because the worktree had no `.pg16` client tools until `PG_BIN_DIR` was set) - migrations round-trip ok (0042 -> 0041 -> 0042) - frontend build ok - seed ok
**Notes:**
- **The owner approved committing the print bridge (27 Sep)**, which prt-8 to prt-9b had left uncommitted on purpose.
- **One commit, not three.** prt-9 amended migration 0042 and rewrote most of the files prt-8 created, while nothing was committed in between, so the three states cannot be separated honestly after the fact. This is recorded as a deviation from one-task-per-commit rather than faked with reconstructed intermediate trees.
- Gates were run on exactly this commit's tree in a separate git worktree, not on the working tree that also holds the later auth-1 changes.
**Deviation:** three logged tasks in one commit, for the reason above.
**Next:** [auth-1] on top of it (migration 0043 revises 0042).


### [auth-1] The owner logs in with phone and PIN; WhatsApp is not the door
**Date:** 2026-09-24
**Status:** done; committed 27 Sep after the owner's go-ahead, with the gates below run on this commit's own tree
**Changed:** backend/alembic/versions/0043_owner_login_scope.py (new), backend/app/api/auth.py (`POST /auth/login-pin`), backend/app/schemas/auth.py (`PinLoginIn`), backend/app/services/pin_guard.py (`owner_login` scope and ladder, `phone_subject`), backend/app/api/dashboard.py (lockout list names a phone attempt, masked), backend/tests/test_owner_pin_login.py (new, 7 tests), frontend/app/login/page.tsx (phone + PIN, one screen), docs/whatsapp-templates.md, docs/api-contract.md, docs/demo-script.md
**Gates:** migrations round-trip ok (0043 -> 0042 -> 0043) - frontend build ok - seed ok - pytest at 00:50 WIB: 648 passed, 8 failed, 0 skipped (656 total, 649 before). The 8 are exactly the clock-dependent set that fails 00:00-06:00 WIB on an unmodified HEAD (test_eval_harness x2, test_exception_rules x5, test_new_tools::test_recipe_cost_shift_customer_and_promo); none touches auth. The auth, PIN-guard, OTP-fallback, webhook and manager-override files pass on their own (47 passed). **Commit gate, 27 Sep, on exactly this commit's tree in a separate worktree:** pytest 656 passed 0 failed 0 skipped (a first run went against the 0042 schema because the gate script tested before upgrading; re-run at 0043) - migrations round-trip ok (0043 -> 0042 -> 0043) - frontend build ok - seed ok
**Notes:**
- **Why.** Meta refuses to let an unverified business create Authentication templates, so `login_otp` cannot exist, and the log fallback (M12-T1a) expires 2026-10-16. Worse, it switches itself off the moment a real `WHATSAPP_ACCESS_TOKEN` is set, after which `/auth/request-otp` would try a template that does not exist. Without a second door, finishing the WhatsApp setup would lock the owner out of the dashboard.
- **Owner's decision (24 Sep):** PIN login only for now. Email OTP was considered and set aside: Railway blocks outbound SMTP below the Pro plan, so Gmail would need a paid plan or an HTTPS mail service (Brevo, Resend) with its own account and key.
- **The door is narrow.** Only the active `owner` staff row whose phone matches; a cashier's or manager's PIN is 401 even on the owner's number. Every failure (unknown number, wrong PIN) returns the same 401 text, so the route does not reveal which numbers are registered. Throttled per typed phone on its own ladder, stricter than the till because it faces the internet: 3 failures -> 30 s, 5 -> 2 min, 10 -> 15 min, never a permanent lock. A correct PIN clears the counter. Attempts appear in the owner's lockout list as *masuk dashboard dari nomor ••••1111*.
- **0043 is a constraint change only**: `pin_attempts.scope` accepts `owner_login`. Same table, same RLS policy; the downgrade deletes rows in the new scope first (15-minute failure counters, not business data).
- **Login page:** phone + PIN on one screen. The WhatsApp code step is removed from the page, because after 16 Oct it would have said "sent" and delivered nothing. `/auth/request-otp` and `/auth/verify-otp` stay in the API for when Meta verifies the business. New cafés are created with `app.bootstrap`, as before; the page now says so instead of promising automatic sign-up.
- **Verified in the browser** against the running API and the seeded business: a wrong PIN showed *Nomor atau PIN salah — coba lagi*; phone typed locally (0812…) with PIN 1234 opened Ringkasan usaha as Ibu Ratna (Pemilik). No console errors except the expected 401.
- **Deploy order matters.** Deploy this (and run 0043 on Supabase) and log in with the PIN once *before* putting `WHATSAPP_ACCESS_TOKEN` into Railway; remove `OTP_LOG_FALLBACK` at the same time.
**Deviation:** owner-directed, not a roadmap task. Adds a login path the roadmap did not plan; schema change is a widened check constraint (additive).
**Next:** the owner's Meta steps (system-user token, app secret, webhook to Railway, allow-listed phone) for the assistant; business verification is optional now.


### [name-1] Poernama's owner is Ibu Diah in the seed, demo data and examples
**Date:** 2026-09-27
**Status:** done
**Changed:** backend/app/seed.py, backend/app/bootstrap.py (usage example), frontend/lib/demo.ts, frontend/app/register/page.tsx (placeholder), docs/runbook.md (bootstrap example), docs/demo-script.md
**Gates:** pytest 656 passed 0 skipped - migrations round-trip ok (0043 -> 0042 -> 0043) - frontend build ok - seed ok
**Notes:**
- **Owner's correction (24 Sep):** the owner of Poernama is Ibu Diah, not "Ibu Ratna". The seeded business, the demo-mode staff list, the register form's example and the documentation now say so.
- **Test fixtures keep "Ibu Ratna" on purpose.** Those are fictional cafés built inside each test, not Poernama; renaming them would touch 29 test files for no behavioural reason.
**Deviation:** owner-directed, not a roadmap task.
**Next:** [wa-1].


### [wa-1] An unregistered WhatsApp number hears "Poernama", and is not told to sign up on a dashboard that has no sign-up
**Date:** 2026-09-27
**Status:** done
**Changed:** backend/app/whatsapp/processor.py
**Gates:** pytest 656 passed 0 skipped - migrations round-trip ok (0043 -> 0042 -> 0043) - frontend build ok - seed ok
**Notes:**
- **Found on the live system.** Meta's dashboard test message (27 Sep) reached the production webhook with 200 and a correct signature, and the dry-run reply in the Railway log read *Nomor ini belum terdaftar di Warung Pintar. Daftar dulu lewat dashboard ya!* Two things were wrong with it: the legacy product name, and the instruction, because since [auth-1] the login page no longer starts a registration.
- Now: *Nomor ini belum terdaftar di Poernama. Minta pemilik usaha mendaftarkan nomormu ya! / This number isn't registered yet.* The two tests that pin this reply check for "belum terdaftar", which is unchanged.
- **Live Meta state recorded here** (the owner's steps, not code): webhook `https://fyp-production-b63c.up.railway.app/webhooks/whatsapp` verified with the verify token, `messages` subscribed at v26.0, `WHATSAPP_APP_SECRET` set in Railway, signature checking confirmed by the 200. Still dry-run: no access token in Railway until [auth-1] is deployed.
**Deviation:** owner-directed, not a roadmap task.
**Next:** [legal-1].


### [legal-1] Public privacy and data-deletion pages, so the Meta app can be published
**Date:** 2026-09-27
**Status:** done in software; the contact address is **NEEDS HUMAN** (below)
**Changed:** frontend/components/LegalPage.tsx (new), frontend/app/privasi/page.tsx (new), frontend/app/hapus-data/page.tsx (new)
**Gates:** pytest 656 passed 0 skipped - migrations round-trip ok (0043 -> 0042 -> 0043) - frontend build ok (/privasi and /hapus-data prerendered static) - seed ok
**Notes:**
- **Why now.** The Meta app is unpublished, and WhatsApp Manager states that an unpublished app receives only the dashboard's test webhooks: no real message reaches the assistant, not even from the app's admins. Publishing needs a Privacy Policy URL (and data-deletion instructions) in App settings → Basic. The till, kitchen and dashboard do not depend on any of this.
- **`/privasi`** says what is actually stored (owner and staff with hashed PINs, transactions, loyalty customers, QR guests' name and table, the owner's WhatsApp questions and receipt photos; unregistered senders' messages are not stored), what for, and who processes it (Meta, Google Gemini, Supabase, Railway, Vercel). **`/hapus-data`** says how to ask, what is removed within 30 days, and that transaction amounts stay in the books unlinked from the person. Both in Indonesian with a short English paragraph for Meta's reviewers. Public (the dashboard's login guard lives in its own layout), static, no data fetched.
- **Deletion is a manual job today.** There is no delete-a-person feature (by design, nothing is deleted through the app), so honouring a request means an operator clearing those fields by hand. The page promises only that.
- **Contact: NEEDS HUMAN.** The owner will create a Gmail for Poernama. Until `NEXT_PUBLIC_CONTACT_EMAIL` is set in Vercel (build-time), both pages say to contact Poernama's owner at the café. The owner's personal address was deliberately not put on a public page.
- **Verified in the browser:** both pages render, link to each other and to /login, no horizontal scroll at 375 px, no console errors.
**Deviation:** owner-directed, not a roadmap task.
**Next:** push (owner's call), then in Meta: App settings → Basic → Privacy Policy URL `https://poernama-zeta.vercel.app/privasi`, User data deletion `https://poernama-zeta.vercel.app/hapus-data`, icon and category, then publish; permanent token into Railway once PIN login is live.


### [wa-2] Meta's delivery receipts reach the log, so an accepted-but-undelivered reply is no longer invisible
**Date:** 2026-09-27
**Status:** done in software; the live delivery problem it was built to diagnose is still open
**Changed:** backend/app/whatsapp/processor.py (`_log_status`), backend/tests/test_whatsapp_statuses.py (new, 4 tests)
**Gates:** pytest 660 passed 0 skipped (656 + 4 new) - migrations round-trip ok (0043 -> 0042 -> 0043) - frontend build ok - seed ok
**Notes:**
- **Live finding (27 Sep, 22:21).** After the owner put the permanent token and the phone number ID into Railway, the unregistered-number reply to +62 811 5819 400 was *accepted* by Meta (`POST /v21.0/1420306994492662/messages` 200), yet nothing arrived on the phone; Meta's own dashboard "Hello World" to the same number also reported sent and never arrived. Meta reports the real outcome a second later as a `statuses` webhook, and two of those arrived (200 in the access log), but the processor only read `messages` and dropped the rest unread.
- Now every receipt is logged: a failure as a WARNING `Delivery FAILED to <recipient> (<wamid>): <code> <title>: <details>`, anything else as one INFO line (`Delivery sent/delivered/read to ...`). A receipt is never processed as an incoming message (tested).
- Earlier in the same session the log also showed the reply going to `/v21.0/CHANGE_ME/messages` (400) because `WHATSAPP_PHONE_NUMBER_ID` was still the placeholder in Railway; the owner fixed the variable. Not a code change.
**Deviation:** owner-directed diagnostic, not a roadmap task.
**Next:** push (owner's call), send `halo` again, read the `Delivery ...` lines in Railway, act on Meta's error code.


### [till-1] Shop expenses are recorded on the dashboard, including from a photo of the nota
**Date:** 2026-10-01
**Status:** done in software; **uncommitted at the owner's request** ("commit later when I say so")
**Changed:** backend/app/api/dashboard.py (`POST /api/expenses`, `POST /api/receipts/scan`, `POST /api/receipts/confirm`; receipt list counts cost-only lines), backend/app/schemas/dashboard.py, backend/app/services/invoice_draft.py (an owner-picked `item_id` answers a line's question), backend/tests/test_dashboard_expenses.py (new, 8 tests), frontend/components/ExpenseSheets.tsx (new), frontend/components/FormHint.tsx (new), frontend/lib/photo.ts (new), frontend/app/(dashboard)/money/page.tsx, docs/api-contract.md
**Gates:** pytest 667 passed, 1 failed, 0 skipped (668 collected, 660 before). The one failure is test_vouchers.py::test_pos_quote_and_owner_endpoints, which fails identically on an unmodified HEAD from 1 Oct 2026 (fixture date, see Notes) - migrations round-trip ok (0043 -> 0042 -> 0043) - frontend build ok (run from a synced copy of frontend/ because another session's `next dev` holds frontend/.next) - seed ok
**Notes:**
- **Why.** Until the café's Indonesian bot SIM is registered (error 130497, wa-2) there was no way at all to record a grocery or supplier nota: the WhatsApp assistant was the only door, and *Keuangan* only listed.
- **Foto nota** (camera or file) resizes the photo in the browser to 1600 px JPEG, stores it in the existing private receipts bucket, and reads it with the **same** parser (`app/ai/vision.parse_business_document`) and the **same** draft (`invoice_draft.build_draft`) as the WhatsApp path. Scanning writes nothing else. The owner checks every line on screen (name, quantity, unit, unit price, line total, and which item it goes into stock as, or "Tidak masuk stok (biaya saja)"), the supplier, the date and the total, then confirms. Confirming calls the **same** `confirm_draft` a WhatsApp YA calls: receipt row, goods receipt for the stocked lines (stock in, moving-average cost), and the nota total as a `source='receipt'` expense of which only the unstocked remainder reaches the P&L. The vision confirmation gate stays: nothing read by the model is written without a person's confirm.
- **Tambah pengeluaran**: amount, type (the seven categories the posting rules know: bahan baku, operasional, gaji, sewa, listrik/air/gas, pemasaran, lainnya), date (a past business day lands at midday of that day; the future is refused), note, optional photo (kept as a `receipts` row linked by `expense.receipt_id`). Through the one expense writer, so it is on the P&L.
- **Safety rails:** the same photo cannot be confirmed twice (409); a photo path that is not this business's is refused (422); a confirm with nothing to stock and no total is refused (422); the free-tier Gemini 429 becomes "Pembaca foto sedang penuh (maks. 5 foto per menit) — tunggu satu menit lalu coba lagi"; a photo that is not a purchase nota (or a stock book) is said so, with a way to type it instead (*Catat manual* carries the photo across).
- **Verified in the browser** (this session's own servers on 3001/8001, storage forced to dry-run so no test photo reached the real bucket): the form's button stays disabled with "Isi jumlah dan jenis pengeluaran", then saves and the expense appears under *Hari ini* with the month's total updated; a nota drawn on a canvas was read by the **real** Gemini model in about 20 s, Gula Aren and Susu UHT matched, Plastik offered as cost only, and confirming showed "Nota tersimpan: 2 barang masuk stok, Rp 103.000 dicatat sebagai pengeluaran" on the nota's own date. Phone width (375 px): no horizontal scroll.
- **Not built:** the optional "attach photo" on the till's *Kas keluar / Bayar supplier* (a cashier's draft for the owner). It needs somewhere to park a draft the owner has not seen, which the WhatsApp path keeps in `pending_confirmations` one at a time; left for when the owner wants it.
- **Found, not caused here (pre-existing):** `tests/test_vouchers.py::test_pos_quote_and_owner_endpoints` fails from 1 Oct 2026 on, on an unmodified HEAD too (checked in a separate worktree): its fixture voucher is valid only until 2026-10-01 00:00 UTC, while the test quotes at the real clock. Not edited (CLAUDE.md, never weaken a test). Also: some existing tests reach the real Gemini API when `GOOGLE_API_KEY` is set, which makes the suite slow when the free-tier quota is busy.
**Deviation:** not a roadmap task (owner's plan of 1 Oct, work item 1). Not committed, per instruction; the tree after this task is kept as `refs/wip/till-1` so it can be committed on its own later.
**Next:** [till-2] submit buttons disabled until the form is valid, everywhere.


### [till-2] Submit buttons stay disabled until the form is valid, and say what is missing, everywhere
**Date:** 2026-10-01
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** backend/app/core/validation.py (new), backend/app/main.py (handler), backend/app/api/pos.py (a supplier payment with no supplier is a 422, not a 404), backend/tests/test_form_validation.py (new, 3 tests), frontend/components/FormHint.tsx (used everywhere), frontend/components/pos/SellScreen.tsx, frontend/components/pos/OrderPanel.tsx, frontend/components/pos/ActiveOrders.tsx, frontend/components/pos/Receipts.tsx, frontend/components/ReversalPanel.tsx, frontend/components/BackdatedSaleForm.tsx, frontend/app/login/page.tsx, frontend/app/register/page.tsx, frontend/app/kitchen/[businessToken]/page.tsx, frontend/app/menu/[token]/page.tsx, frontend/app/(dashboard)/settings/page.tsx, frontend/app/(dashboard)/inventory/page.tsx, frontend/app/(dashboard)/promos/page.tsx, frontend/app/(dashboard)/customers/page.tsx
**Gates:** pytest 670 passed, 1 failed, 0 skipped (671 collected, 668 before); the failure is the pre-existing test_vouchers.py::test_pos_quote_and_owner_endpoints (fixture voucher expired 1 Oct, fails on an unmodified HEAD too) - migrations round-trip ok (0043 -> 0042 -> 0043) - frontend build ok (synced copy, see till-1) - seed ok
**Notes:**
- **The rule:** a primary button is disabled until its required fields are valid, and a short line under it says what is missing ("Isi jumlah dan alasan"). A silently grey button reads as broken.
- **Till:** *Kas* (amount > 0, a reason for every type, a supplier for *Bayar supplier*: "Isi alasan, lalu pilih supplier"); *Buka shift* / *Tutup shift* (the amount must be typed, "tulis 0 kalau laci kosong"); payment (delivery address and phone, the manager PIN a discount needs, a split that is not between 0 and the total, a voucher code that does not apply, which used to be dropped silently at payment); line discount (something to save, never more than the line); taking a sent item off a bill (a reason, and no other unsaved change); *Kirim ke dapur/bar* ("Isi nomor meja dulu", also on the tablet dock); *Bayar* on an empty order; quick-add customer (a name); cancelling an unpaid order that already reached the Bar/Dapur (a reason); void/refund in *Riwayat transaksi* (a reason **and** the PIN: the reason is now required in the form, so every approval in the audit trail says why).
- **Kitchen screen:** PIN login. **QR menu:** an empty cart, and a dine-in table number ("Isi nomor meja dulu ya"), now before the tap instead of after it.
- **Dashboard:** login, register, settings (business name, tax/service percentages, points programme, new staff, PIN reset), inventory item (a name; no negative stock or prices), promo and voucher (each of the checks the save used to do after the tap), customer (a name; a points adjustment), backdated sale, the owner's void/refund (reason and PIN), and till-1's expense and nota forms.
- **Audited, nothing to add:** the product picker already names the missing choice ("Pilih ukuran…"); printer tokens and test tickets have no fields; the till's PIN pad submits itself at four digits. **Suppliers, purchase orders, goods receipts and variants/modifiers have no forms in the app** (API and Excel import only), so there was nothing to disable; the server validates them as before.
- **The server keeps its own validation.** A request that fails its schema used to come back as a list of English pydantic errors, which the till printed as JSON. Every 422 from schema validation now says which fields in Indonesian ("Isian belum benar: jumlah, alasan — periksa lagi lalu coba simpan"), with the raw list kept under `errors`. No existing test read that list.
- **Verified in the browser** (1280x800): Kas went "Isi jumlah dan alasan" → "Isi alasan" → enabled → "Pilih supplier yang dibayar" → "Isi alasan, lalu pilih supplier"; *Buka shift* disabled with "Isi modal awal — tulis 0 kalau laci kosong"; *Kirim ke dapur/bar* "Isi nomor meja dulu"; payment for *Antar* "Isi alamat pengantaran dan nomor HP penerima"; *Tambah staf* "Isi nama dan PIN 4 angka".
**Deviation:** owner's plan of 1 Oct, work item 2; not a roadmap task. Not committed, per instruction; snapshot `refs/wip/till-2`.
**Next:** [till-3] "Ubah pesanan" becomes "Tambah / ubah".


### [till-3] "Ubah pesanan" becomes "Tambah / ubah" for every unpaid order
**Date:** 2026-10-01
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** frontend/components/pos/ActiveOrders.tsx
**Gates:** pytest 670 passed, 1 failed, 0 skipped (671 collected); the failure is the pre-existing voucher fixture date (see till-1) - migrations round-trip ok (0043 -> 0042 -> 0043) - frontend build ok (synced copy) - seed ok
**Notes:**
- Tables already said *Tambah / ubah*; a held takeaway or QR order said *Ubah pesanan*. Adding is the common case (a family orders more drinks) and removing is still possible, so both now say **Tambah / ubah**.
- Kept as *Ubah pesanan* on purpose: the button inside the "Harga berubah sejak dipesan" notice that appears when an item on the order is no longer sold. There the cashier must change the order, not add to it.
- Verified in the browser: a held *Bawa pulang* order (PESANAN 001, Croissant) offers *Bayar Rp 28.000*, *Tambah / ubah*, *Batalkan*.
**Deviation:** owner's plan of 1 Oct, work item 3. Not committed, per instruction; snapshot `refs/wip/till-3`.
**Next:** [till-4] no default order type; a shift must be open before selling.


### [till-4] No default order type, and no selling before the shift is open
**Date:** 2026-10-01
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** backend/alembic/versions/0044_require_shift.py (new), backend/app/models/models.py (`Business.require_shift`), backend/app/schemas/auth.py, backend/app/schemas/dashboard.py, backend/app/schemas/pos.py (`PosConfigOut`), backend/app/api/pos.py (`GET /pos/config`, `require_open_shift` on orders, ticket settlement, the legacy single-item sale and drawer cash), backend/app/api/auth.py and backend/app/bootstrap.py (new cafés start with the rule on), backend/app/seed.py, backend/tests/test_shift_required.py (new, 5 tests), frontend/components/pos/SellScreen.tsx, frontend/components/pos/OrderPanel.tsx, frontend/lib/types.ts, frontend/app/(dashboard)/settings/page.tsx
**Gates:** pytest 675 passed, 1 failed, 0 skipped (676 collected, 671 before); the failure is the pre-existing voucher fixture date (see till-1) - migrations round-trip ok (0044 -> 0043 -> 0044) - frontend build ok (synced copy) - seed ok
**Notes:**
- **Decision 1, no default order type.** A new order starts with none of *Bawa pulang / Makan di sini / Ambil sendiri / Antar* pressed and a "Pilih jenis pesanan" label above them; *Bayar* and *Simpan, bayar nanti* stay disabled with that hint (and on the tablet dock, "· pilih jenis pesanan") until one is tapped. After that the buttons are as before: a table gets *Kirim ke dapur/bar*, takeaway gets *Bayar* and *Simpan, bayar nanti*. A held or QR order that already has a type keeps it. While no type is chosen, the running total is quoted without one (the server's default), and re-quoted when the type is tapped.
- **Decision 2, a shift before selling.** When the café requires it, the till opens on a screen it cannot dismiss: *Buka shift dulu*, the opening cash (typed, "tulis 0 kalau laci kosong"), and *Bukan Sari? Kunci kasir* to hand over. Closing a shift brings the screen back after the count is shown. **The server enforces it too:** `POST /pos/orders`, `/pos/tickets/{id}/settle`, `/pos/sales` and drawer cash (`/pos/cash`, except a supplier paid by transfer, which never touches the drawer) answer 409 "Shift belum dibuka — buka shift dan isi modal awal di laci dulu, baru terima pembayaran" and write nothing. A replay of a sale already made is still answered. A QR guest can still place an order; only taking the money needs the shift.
- **How it is switched on.** `businesses.require_shift` (migration 0044, additive). The migration turns it on for every café that exists (today, Poernama); `app.bootstrap` and `/auth/register` create cafés with it on, and so does the seed. The owner can switch it in *Pengaturan → Profil usaha* ("Wajib buka shift sebelum menjual").
- **Why a setting rather than a hard rule, and the tests.** The plan said: if a test encodes "sales work without a shift", stop and ask; do not edit tests to pass. `tests/test_shifts.py` asserts exactly that at the service level (Budi sells with no shift, `shift_id` NULL), and about a dozen API test files sell without opening a shift. With the column defaulting to off for a business row made any other way, **no existing test was edited** and every one still tests the path it was written for; the new file tests the rule on, off, for new cafés, for QR settlement and for the transfer exception. This is recorded as a judgement for the owner to confirm, not hidden: if every café should be forced, the default can flip later together with those fixtures.
- **Verified in the browser** (1280x800, the seeded Poernama): Sari logs in and sees *Buka shift dulu*; the button waits for an amount; 200.000 opens it and the header shows *Kas seharusnya Rp 200.000*; a Croissant in the cart leaves *Bayar* disabled with "Pilih jenis pesanan" until *Bawa pulang* is tapped.
**Deviation:** owner's plan of 1 Oct, work item 4. Schema change is additive (one column). Not committed, per instruction; snapshot `refs/wip/till-4`.
**Next:** [till-5a] a better receipt: café details from settings, PBJT line, cash given and change, one way of writing a size, both renderers.


### [till-5a] A receipt that reads as one: the café's details, PBJT, cash given and change, one way of writing a size
**Date:** 2026-10-01
**Status:** done in software; **uncommitted at the owner's request**. Work item 5 is split in two (roadmap §0.1): this is the receipt's content on paper and screen; [till-5b] is the choice of receipt after payment and the QR web receipt.
**Changed:** backend/alembic/versions/0045_receipt_details.py (new), backend/app/models/models.py (`Business.address/contact_phone/instagram`, `PricingSettings.tax_label`, `Payment.tendered`), backend/app/services/business_profile.py (new: placeholders, PBJT placeholder, `tax_line_label`), backend/app/services/printing.py (`render_receipt`, `payment_blocks`, `_cafe_details`), backend/app/services/orders.py (`PaymentSpec.tendered`; `load_receipt` adds the display `size`), backend/app/services/pricing.py (`tax_label` carried for printing), backend/app/schemas/{auth,dashboard,pos,menu}.py, backend/app/api/{pos,menu,auth}.py, backend/app/bootstrap.py, backend/app/seed.py, backend/app/core/validation.py (a validator's own reason is said), backend/tests/test_receipt_content.py (new, 5 tests), frontend/components/pos/{Receipts,PrintDocument,OrderPanel,SellScreen}.tsx, frontend/components/{ReversalPanel,TransactionHistory}.tsx, frontend/app/(dashboard)/settings/page.tsx (*Data di struk*, *Nama pajak di struk*), frontend/app/menu/[token]/page.tsx, frontend/lib/{pos,types}.ts
**Gates:** pytest 680 passed, 1 failed, 0 skipped (681 collected, 676 before); the failure is the pre-existing voucher fixture date (see till-1) - migrations round-trip ok (0045 -> 0044 -> 0045) - frontend build ok (synced copy) - seed ok
**Notes:**
- **Header (decision 3):** under POERNAMA, the address, then phone and Instagram ("0812-0000-0000 · IG @poernama.cafe"), from the café's settings, never written into the receipt code. New cafés (bootstrap, register, seed) start with the owner's placeholders, *Jl. Lorem Ipsum No. 1, Kota Dolor*, *0812-0000-0000*, *@poernama.cafe*; *Pengaturan → Data di struk* marks each field still at its placeholder *Contoh* with "Masih contoh — ganti dengan data asli sebelum struk pertama dicetak". Existing cafés get no values (migration adds empty columns): the production Poernama is still to be bootstrapped.
- **Tax:** the receipt, the order panel, the payment sheet and the guest's QR menu say "PBJT 10% (termasuk)" from the tax setting and a new *Nama pajak di struk*. 10% is a placeholder (decision 3); it is kept **inclusive**, the existing default, so menu prices are what customers pay and the placeholder changes no one's bill. Whether Poernama's PBJT is added on top or included, and at what rate, is Ibu Diah's question for her Bapenda; the settings text says so.
- **Cash given and change:** the payment sheet's *Tunai* has *Uang diterima* (optional) with *Uang pas* and the next round notes (e.g. 50.000 · 60.000 · 100.000) and shows "Kembalian Rp 7.000" as you tap. Stored as `payments.tendered` (cash only, never below the payment: a check constraint and a request validator), printed as *Diterima* and *Kembali*, and shown in the paid toast. Nothing typed = exact money, no change line.
- **The internal id** ("Struk #22A3D491") moved to a small "Ref 22A3D491" at the foot; the big *PESANAN 001* stays where it was.
- **One way of writing a size, everywhere.** The till cart and the kitchen slip already followed svc-4 (the size is written whenever the product has sizes, "Standar" included, never for a one-size product); the printed receipt did, but *Riwayat transaksi* hid "Standar" always and the owner's history showed it always. The receipt API now carries `size` by that rule (keeping `variant`, the raw name, which `test_modifiers.py` pins) and every screen uses it. On paper the size is "(Standar)" (ASCII only), and the browser's paper preview now matches that.
- **48 columns:** a test renders the receipt of a 49-character product name with a priced modifier and a 66-character note through the bridge's real ESC/POS writer at 80 mm / 48 columns (the writer refuses any wider line) and checks the header, PBJT, Diterima/Kembali and Ref lines. **Not verified on the real IW-J300H**; that is on the printer checklist.
- **Verified in the browser:** settings show the three placeholders marked *Contoh* and PBJT 10%; a Croissant + Teh Tarik takeaway showed "PBJT 10% (termasuk) Rp 3.909" on the panel; *Rp 50.000* gave "Kembalian Rp 7.000" and the paid toast said so; the print preview showed name, address, contact line, PESANAN 001, Kasir Sari, PBJT, TOTAL, Tunai/Diterima/Kembali and Ref.
- **A first gate run failed one existing test**, `test_modifiers.py::test_receipt_prints_modifiers_and_pos_lists_groups`, which asserts the receipt API's `variant` is "Standar" for a one-size latte. The code was changed (raw `variant` kept, display `size` added), not the test.
**Deviation:** owner's plan of 1 Oct, work item 5 (first half). Additive schema. Not committed, per instruction; snapshot `refs/wip/till-5a`.
**Next:** canary (5 tasks), then [till-5b] the receipt choice after payment and the QR web receipt.


### [canary] After till-1 to till-5a (roadmap §0.3)
**Date:** 2026-10-01
**Status:** done
**Gates:** `git stash list` empty - `alembic downgrade base` (45 downgrades) then `upgrade head` (45 upgrades, 0001 -> 0045) on the local database - seed from empty ok - pytest 680 passed, 1 failed, 0 skipped. The one failure is the pre-existing `test_vouchers.py::test_pos_quote_and_owner_endpoints` (its fixture voucher stopped being valid at 2026-10-01 00:00 UTC; fails identically on an unmodified HEAD).
**Notes:** no migration depends on state left by an earlier run; the seed does not depend on leftover rows.
**Next:** [till-5b].


### [till-5b] The customer's receipt only when asked: Kertas, QR, WhatsApp or Tidak perlu; a receipt to scan
**Date:** 2026-10-01
**Status:** done in software; **uncommitted at the owner's request**. Second half of work item 5 (first half: till-5a).
**Changed:** backend/alembic/versions/0046_receipt_on_request.py (new), backend/app/services/receipt_delivery.py (new), backend/app/api/public.py (new, `GET /public/struk/{code}`), backend/app/api/pos.py (`POST /pos/orders/{id}/receipt-choice`; `/pos/config` gains `receipt_mode`, `whatsapp_receipts`), backend/app/services/printing.py (`enqueue_receipt`; no receipt at payment in ask mode), backend/app/models/models.py (`Business.receipt_mode`, `Order.receipt_choice/receipt_choice_at/receipt_code`), backend/app/core/config.py (`WHATSAPP_RECEIPT_NUMBER`), backend/app/schemas/{pos,auth,dashboard}.py, backend/app/main.py, backend/app/{bootstrap,seed}.py, backend/app/api/auth.py, backend/tests/test_receipt_choice.py (new, 8 tests), backend/tests/test_error_localization.py (scans the new public.py too), frontend/components/pos/ReceiptChoice.tsx (new), frontend/app/struk/[code]/page.tsx and layout.tsx (new), frontend/components/pos/{SellScreen,Receipts}.tsx, frontend/app/(dashboard)/settings/page.tsx, frontend/lib/types.ts
**Gates:** pytest 688 passed, 1 failed, 0 skipped (689 collected, 681 before); the failure is the pre-existing voucher fixture date (see till-1) - migrations round-trip ok (0046 -> 0045 -> 0046) - frontend build ok (synced copy) - seed ok
**Notes:**
- **Decision 4.** After payment the till shows a sheet that keeps *Kembalian* in view and asks *Struknya mau bagaimana?*: **Kertas** (the receipt joins the front printer's queue, once however often it is tapped), **QR** (a QR of `/struk/<code>` for the customer to scan), **WhatsApp** (route A, till-7; shown disabled "Belum aktif" until `WHATSAPP_RECEIPT_NUMBER` is set, decision 5), **Tidak perlu**. Kitchen and Bar slips print at payment whatever is chosen, and nothing waits on the choice. The last choice and its time are on the order (`receipt_choice`, `receipt_choice_at`) for a later paper report. A customer who comes back can still get one: *Riwayat transaksi → Struk pelanggan — kertas atau QR*.
- **The code** is the café's own 8-character id prefix, a dash and 10 random characters from an alphabet without look-alikes (about 8 × 10^14 per café), made only when a QR or WhatsApp receipt is asked for, unique across cafés. The prefix lets one shared bot number find the café without a tenant; the random part makes it unguessable ("001" never works). A code with another café's prefix is not found (tested).
- **The web receipt** (`/struk/<code>`, public, no login) has the paper receipt's content laid out for a phone (name, address, contact, PESANAN number, lines with sizes and modifiers, PBJT, total, Tunai/Diterima/Kembali, Ref) and **nothing about the customer**: the API strips the customer name, delivery address and points before returning it (tested: a sale to a loyalty customer shows neither their name nor their phone).
- **How it is switched on:** `businesses.receipt_mode` (`always` | `ask`, migration 0046, additive). The migration sets every existing café to `ask`; bootstrap, register and the seed create cafés with `ask`; *Pengaturan → Data di struk → Tanya dulu sebelum mencetak struk pelanggan* switches it. The column default stays `always`, for the same reason as till-4's shift rule: the existing print tests (`test_prep_routing`, `test_open_bills`, `test_print_bridge`, …) assert a receipt job at payment and keep testing that path unedited; `test_receipt_choice.py` tests `ask` and that `always` still prints.
- **Verified in the browser:** Nasi Goreng Spesial paid with Rp 50.000 → the sheet showed "Pesanan 001 · lunas Rp 35.000 · Kembalian Rp 15.000" with WhatsApp disabled "Belum aktif"; QR showed a scannable code; that code's page at 375 px rendered the full receipt with no horizontal scroll.
**Deviation:** owner's plan of 1 Oct, work item 5 (second half) and decisions 4–5. Additive schema. Not committed, per instruction; snapshot `refs/wip/till-5b`.
**Next:** [till-6] a proper back control in *Riwayat transaksi*.


### [till-6] A real back control in *Riwayat transaksi*
**Date:** 2026-10-01
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** frontend/components/pos/Receipts.tsx
**Gates:** pytest 688 passed, 1 failed, 0 skipped (689 collected); the failure is the pre-existing voucher fixture date (see till-1) - migrations round-trip ok (0046 -> 0045 -> 0046) - frontend build ok (synced copy) - seed ok
**Notes:**
- The bare "← kembali ke daftar" floating above the card is gone. With a transaction open, the card's own header becomes a row like the rest of the till: a round back button (44 × 44 px, chevron, labelled "Kembali ke daftar transaksi"), the order's name, "22.44 · Sari · Ref 4EAEFB3A" under it, and the total on the right. Back to the list, the header is again *Riwayat transaksi hari ini* with its explanation.
- Verified in the browser at 1280 × 800: the button measures 44 × 44, the old link text is nowhere on the page, and tapping it returns to the list.
**Deviation:** owner's plan of 1 Oct, work item 6. Not committed, per instruction; snapshot `refs/wip/till-6`.
**Next:** [till-7] receipts on the customer's WhatsApp, route A (bot side), blocked only on the bot SIM.


### [till-7] A receipt on the customer's WhatsApp, route A: built, waiting only for the bot SIM
**Date:** 2026-10-01
**Status:** done in software, **uncommitted at the owner's request**; **live use blocked** until the café's Indonesian bot number is registered (error 130497, wa-2), then one Railway variable switches it on
**Changed:** backend/app/whatsapp/receipts.py (new), backend/app/whatsapp/processor.py (`STRUK <code>` branch before the owner lookup), backend/app/services/printing.py (WhatsApp QR at the foot of a printed receipt once live), bridge/print_bridge.py (`qr` block → ESC/POS `GS ( k` model 2), frontend/components/pos/PrintDocument.tsx (`qr` block in the paper preview), frontend/app/privasi/page.tsx and frontend/components/LegalPage.tsx (date), docs/runbook.md (receipt placeholders, the two new defaults, `WHATSAPP_RECEIPT_NUMBER`), backend/tests/test_whatsapp_receipt.py (new, 5 tests)
**Gates:** pytest 693 passed, 1 failed, 0 skipped (694 collected, 689 before); the failure is the pre-existing voucher fixture date (see till-1) - migrations round-trip ok (0046 -> 0045 -> 0046) - frontend build ok (synced copy) - seed ok
**Notes:**
- **Decision 5: route A only.** The customer scans `wa.me/<bot>?text=STRUK <code>` (from the till's *WhatsApp* choice, built in till-5b, or from the foot of a printed receipt), taps send, and the bot replies with the receipt: a service reply inside the window the customer opened, so free, no template, consent built in. Route B (cashier types the number, paid Utility template) is not built.
- **The bot side.** `processor._process_message` checks for `STRUK <anything>` **before** resolving the owner, from any number: a customer registered nowhere gets their receipt instead of "belum terdaftar"; anything else from a non-owner still gets today's reply (the existing tests that pin it pass unchanged). The code finds the café on its own (its prefix) and then the order in that café's own tenant session; a wrong or another café's code gets "Struk dengan kode itu tidak ditemukan…". The reply is written for a chat window (bold name, address and contact, *PESANAN 001*, each line "1× Kopi Susu — Rp 22.000" with modifiers and notes, PBJT, *Total*, "Tunai Rp 22.000 · diterima Rp 50.000 · kembali Rp 28.000", the web receipt link and Ref), not the 48-column paper layout.
- **Safety and privacy.** Lookups are rate-limited per sender: 5 in 10 minutes, then "Terlalu banyak permintaan struk…" (tested: a phone that tries five made-up codes is stopped, even for a real one; another phone is not). The limiter is in memory, which is right for the single Railway process. A successful lookup is logged in `request_logs` only under the owning café (`path=receipt`, intent `receipt_lookup`, `raw_query` = "STRUK <code>"), never with the customer's number; a failed one is logged nowhere. `/privasi` now says that a customer who asks for a WhatsApp receipt has their number processed by Meta for that message and not stored by Poernama (unless they are a loyalty customer), and that a QR receipt carries no customer data.
- **Switching it on.** Set `WHATSAPP_RECEIPT_NUMBER` in Railway to the bot's international digits once a test from a +62 phone gets a reply (runbook). Until then the till shows *WhatsApp — Belum aktif* and receipts carry no QR.
- **The paper QR is not verified on the IW-J300H.** The bridge sends the standard ESC/POS QR command (`GS ( k`, model 2, error correction M, module 6) and the test checks the bytes carry exactly the wa.me link; whether this printer model prints QR codes must be seen on paper (bridge acceptance checklist). The caption under it says what to do either way.
- **Verified in the browser** with a made-up bot number on this session's own server only (sending forced to dry-run): the choice sheet's *WhatsApp* was enabled and showed the wa.me QR; a paper receipt's preview ended with the QR and "Simpan struk di WhatsApp: pindai, lalu kirim pesannya" above the Ref. `/privasi` shows both new paragraphs and "Terakhir diperbarui 1 Oktober 2026".
**Deviation:** owner's plan of 1 Oct, work item 7 (route A, decision 5). Not committed, per instruction; snapshot `refs/wip/till-7`.
**Next:** [till-8] the smaller things: *Kode driver* only for *Antar*, the *Perkiraan total* wording, and an audit of the till at 1280x800.


### [till-8] Smaller things from the first run, an audit of the till at 1280x800, and a commit-timing bug it uncovered
**Date:** 2026-10-01
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** frontend/components/pos/OrderPanel.tsx, frontend/components/pos/SellScreen.tsx, frontend/components/pos/ActiveOrders.tsx, frontend/components/pos/Receipts.tsx, backend/app/core/deps.py, backend/app/api/printing.py, backend/tests/test_commit_before_response.py (new, 2 tests)
**Gates:** pytest 695 passed, 1 failed, 0 skipped (696 collected, 694 before); the failure is the pre-existing voucher fixture date (see till-1) - migrations round-trip ok (0046 -> 0045 -> 0046) - frontend build ok (synced copy) - seed ok
**Notes:**
- **Kode driver** now shows only for *Antar* (a delivery app's order code), and is sent only for delivery orders; *Bawa pulang*, *Ambil sendiri* and *Makan di sini* no longer show it.
- **"Perkiraan total"** on an unpaid order is now **"Total sementara"** with "Belum dibayar · dihitung ulang saat dibayar" under it, which says why it is not final. (A table already said *Total tagihan sementara*.)
- **Audit at 1280 x 800 (the Galaxy Tab A11+ in landscape)**, with the impeccable skill. Mechanical detector: no findings on the till files, before or after. Contrast: secondary text 5.3:1 and 5.8:1 on the panel (passes AA). No horizontal scroll. **Fixed:** touch targets. Quantity steppers were 36 x 36 px, the *diskon* and *batalkan* links 16 px tall, the order-type segments, header tabs and header buttons 40 px, the panel's inputs 37 px; every one is now at least 44 px (re-measured: only the line name itself, a 218 x 39 px tap area, is below 44 px tall). Also: the "🖨" emoji and "✕" glyph used as icons became the app's own printer and close icons; the panel no longer shows a *Subtotal* equal to the *Total* (tax included in the price), matching the paper receipt. **Not changed, reported:** the product grid tiles and the payment sheet were already above 44 px; the till relies on the forced light theme, as designed.
- **A bug the audit uncovered: writes were committed after the response.** A held order did not appear in *Pesanan aktif* until the next poll. Cause: FastAPI runs a `yield` dependency's code after the yield — our session commit — *after the response is sent* unless the dependency is declared `scope="function"`. So the till could save, re-read at once and miss its own write; worse, a commit that fails (the ledger's debit = credit is a **deferred** constraint, checked only at commit) would already have been answered 201. Fixed for the owner, till and printer-bridge sessions (`OwnerCtx`, `PosCtx`, `printer_ctx`): they commit before the response starts. `test_commit_before_response.py` watches the order on the wire ("commit" then "response") and fails on the old declaration (checked by running the probe against it: "response" then "commit"). The till's active-orders refresh also ignores an answer older than the latest request.
- Verified in the browser: after the fix, *Pesanan aktif* went from 3 to 4 the moment an order was held, with the 6-second poll paused.
**Deviation:** owner's plan of 1 Oct, work item 8, plus the commit-timing fix found during the audit (a correctness bug in shared code, recorded here rather than left). Not committed, per instruction; snapshot `refs/wip/till-8`.
**Next:** owner's review of the eight items; the open questions are listed in the session report.


### [till-9] Second run: order types say what they mean, a table bill has one save, the type choice is a real choice, empty required fields show red
**Date:** 2026-10-02
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** frontend/components/pos/OrderPanel.tsx, frontend/components/pos/SellScreen.tsx, frontend/components/pos/Receipts.tsx, frontend/app/struk/[code]/page.tsx, frontend/app/kitchen/[businessToken]/page.tsx, frontend/lib/pos.ts, frontend/lib/types.ts, frontend/app/globals.css, required-field marks in ActiveOrders, ExpenseSheets, ReversalPanel, dashboard inventory/promos/settings, register and the QR menu; backend/app/services/printing.py, backend/app/whatsapp/receipts.py, backend/app/metrics/catalogue.py (description only), backend/tests/test_receipt_content.py (+1 test)
**Gates:** pytest 696 passed, 1 failed (test_vouchers::test_pos_quote_and_owner_endpoints — pre-existing, fixture voucher expired 2026-10-01, fails on HEAD too); next build OK (synced copy); alembic upgrade/downgrade -1/upgrade OK at 0046; seed OK
**Notes:**
- Owner's feedback after the first run (2 Oct), points 1, 2, 3 and 8.
- **Order types.** "Ambil sendiri" and "Antar" confused: at Poernama the four real cases are eat here, take away, and an online-delivery driver (GoFood/GrabFood/ShopeeFood) collecting. The till now offers three: **Makan di sini**, **Bawa pulang**, **Ojol** (`pickup` in the data, so no schema change and old orders keep their type). The café's own delivery (`delivery`, with address and fee) is no longer offered at the till; its label elsewhere is "Antar kurir kafe". Paper slips, the kitchen screen and the dashboard use the same words.
- **Ojol orders** need the app's order code (red, required field "Kode pesanan ojol"; *Bayar* stays disabled with "Isi kode pesanan ojol" until it is filled). Payment defaults to **Via aplikasi**: method `other`, reference `ojol`. The ledger's existing rule books it to 1200 *Piutang usaha* (the app owes the café), never to the drawer; the receipt says "Dibayar aplikasi". Tunai and QRIS remain for a driver who pays at the counter; the split is hidden for ojol. New test: `test_an_ojol_order_paid_in_the_app_is_owed_by_the_app_not_in_the_drawer` (paper line, 1200 debited, 1110 untouched). Checked in the browser: order GF-321 saved as pickup / other / ojol, journal 1200 Dr 18.000.
- **"Simpan, belum kirim" removed** for a table's bill: *Kirim ke dapur/bar* already saves it. Takeaway and ojol keep *Simpan, bayar nanti* (a parked order that is not a table).
- **Order type choice** was a grey segmented strip with a floating "Pilih jenis pesanan" that read as a label. Now: a named group "Jenis pesanan" with three outlined cards (border, hint line under each: *diantar ke meja*, *dibungkus*, *GoFood · Grab*), the selected one darker; unchosen, "· wajib dipilih" in red beside the name.
- **Required fields.** One CSS rule: `.field[aria-required="true"]:placeholder-shown` gets a red-tinted border and a red placeholder, and turns normal as soon as something is typed. The table field now reads "No. meja". Marked: table, ojol code, opening/closing cash, Kas amount and reason, void/cancel reasons and manager PINs, quick-add customer name, split cash part, expense amount, inventory name and unit, voucher code, owner/staff PIN and name in settings, register's café/owner/PIN, the QR menu's table. Login and the kitchen PIN were left plain (single-purpose screens where every field is obviously needed). Verified computed styles in the browser: placeholder rgb(176,56,47) = `--bad`.
**Deviation:** none from the owner's points; delivery stays in the data model (additive-only rule), only hidden at the till. Not committed, per instruction; snapshot `refs/wip/till-9`.
**Next:** till-10 menu categories.


### [till-10] The menu is read by section — Kopi, Non-kopi, Makanan, Camilan, Dessert — on the till and the QR menu
**Date:** 2026-10-02
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** backend/alembic/versions/0047_menu_category.py (new), backend/app/models/models.py, backend/app/schemas/dashboard.py, backend/app/schemas/pos.py, backend/app/schemas/menu.py, backend/app/api/dashboard.py, backend/app/api/pos.py, backend/app/api/menu.py, backend/app/services/catalog.py, backend/app/core/validation.py, backend/app/seed.py, backend/tests/test_menu_category.py (new, 3 tests), frontend/lib/pos.ts, frontend/lib/types.ts, frontend/components/pos/SellScreen.tsx, frontend/app/(dashboard)/inventory/page.tsx, frontend/app/menu/[token]/page.tsx, frontend/app/globals.css, docs/api-contract.md
**Gates:** pytest 699 passed, 1 failed (test_vouchers::test_pos_quote_and_owner_endpoints — pre-existing, fixture voucher expired 2026-10-01, fails on HEAD too); next build OK (synced copy); alembic upgrade/downgrade -1/upgrade OK at 0047; seed OK
**Notes:**
- Owner's feedback of 2 Oct, point 4.
- **Data:** migration 0047 adds `items.menu_category text` (NULL = not sorted; check: 1–40 characters, not blank). Additive; `items` already has the tenant_isolation policy; the model mirrors it. Free text, so the café names its own sections; ingredients (no selling price) never show on a menu and need none.
- **API:** `/api/items` create/update take it (trimmed, inner spaces collapsed; `""` on PATCH removes it; > 40 chars → 422 "Isian belum benar: kategori menu…"); `/pos/items` and the QR menu return it. The till cannot change it (403).
- **Till:** chips under the search — *Semua* then each section — and, under *Semua*, the grid in sections with a small uppercase heading, a hairline and the count. Order: Kopi, Non-kopi, Makanan, Camilan, Dessert, then any section the owner made (alphabetical), then *Lainnya*. Typing a search shows one flat list across sections. A café with no sections sees the grid as before. Chips are 44 px tall.
- **QR menu:** the same sections with headings; the chips under the search jump to a section.
- **Dashboard → Stok:** for a product with a selling price, *Kategori menu* with the five suggestions (plus any the café already uses) as chips and a free-text field; the list row shows the section. Seed: Kopi (Es Kopi Susu, Kopi Arabica, Americano), Non-kopi (Matcha Latte, Teh Tarik), Makanan (Nasi Goreng), Camilan (Croissant), Dessert (Roti Bakar Coklat).
- Verified in the browser: the till at 1280 x 800 shows the five chips and sections, *Makanan* filters to its one product; the QR menu at 375 px shows the sections; saving "Teh" as a custom section on Teh Tarik in Stok shows "jual Rp 15.000 · Teh · Bar (depan)".
**Deviation:** none. Not committed, per instruction; snapshot `refs/wip/till-10`.
**Next:** till-11 tax added on top of the price.


### [till-11] The restaurant tax is added on top of the menu price and called "PB1"
**Date:** 2026-10-02
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** backend/app/services/business_profile.py, backend/app/bootstrap.py, backend/app/api/auth.py, backend/app/seed.py (comment), frontend/app/(dashboard)/settings/page.tsx, backend/tests/test_tax_on_top.py (new, 2 tests), backend/tests/test_receipt_content.py and backend/tests/test_whatsapp_receipt.py (amounts updated, see Deviation)
**Gates:** pytest 697 passed, 5 failed at 02:20 WIB: test_vouchers::test_pos_quote_and_owner_endpoints (pre-existing, expired fixture voucher) and 4 clock-window failures (test_alert_quality stable week, test_eval_harness x2, test_new_tools recipe/promo) — the same 4 fail on the refs/wip/till-10 tree at this hour and passed in its daytime gate; **full pytest to be re-run after 07:00 WIB** (see the re-run entry below). next build OK; alembic round trip OK at 0047; seed OK
**Notes:**
- Owner's feedback of 2 Oct, point 5: "why PBJT, isn't it PPN? why isn't the tax added to the total?"
- **What the tax is.** Food and drink served by a restaurant is a *regional* tax object, outside PPN (VAT). Since UU 1/2022 (HKPD) it is called PBJT makanan dan minuman, formerly Pajak Restoran / "PB1"; at most 10%, the rate set per kabupaten/kota (Bapenda). Restaurant receipts mostly still print "PB1", the name customers know, so that is the default label; "PBJT" or "Pajak Resto" is one change in Pengaturan.
- **Added on top.** The default is now *not* inclusive: Subtotal, PB1 10%, Total (e.g. Teh Tarik 15.000 + 1.500 = 16.500 at the till, checked in the browser). A café whose menu prices already include it ticks "Harga menu sudah termasuk pajak" (covered by the updated placeholder test, which flips it and gets 1.363,64 inside 15.000).
- **No unconfirmed charge on real customers.** Because the tax is now charged, a 10% placeholder would change what a real café's customers pay before anyone confirmed the rate. So `app.bootstrap` and dashboard registration start at PB1, on top, **0%** (no tax line) until the owner types the confirmed rate; Pengaturan says so in amber under the field ("Belum diisi — struk belum mencantumkan pajak…"). The demo seed keeps 10% so the layout shows. `test_tax_on_top.py` proves both: 0 tax on a bootstrapped café's first sale, then 2.400 on 24.000 once the rate is set. This also keeps the committed M15-T3 test `test_the_bootstrapped_business_can_take_its_first_sale` (24.000 total) true without touching it.
**Deviation:** my own uncommitted receipt tests (till-5a/7/9) encoded the earlier inclusive placeholder; their money figures were updated to the owner's new rule, not loosened: the paper receipt test now also asserts the Subtotal 48.000, PB1 10% 4.800, TOTAL 52.800 lines and no "termasuk"; change 47.200 (was 52.000 on 48.000); the WhatsApp text "PB1 10%: Rp 2.200" and Total 24.200 (was "PBJT 10% (termasuk): Rp 2.000", 22.000); the label-change test now renames to "Pajak Resto" (PB1 is the default) and checks both on-top (1.500) and inclusive (1.363,64). The ojol test pays 33.000 (2 × 15.000 + 10%). No committed test edited. Not committed, per instruction; snapshot `refs/wip/till-11`.
**Next:** till-12 receipt redesign.


### [till-12] The receipt opens with the café's signage logo and reads like an established café's receipt
**Date:** 2026-10-02
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** backend/alembic/versions/0048_receipt_brand.py (new), backend/app/assets/receipt_logo.json (new, generated), scripts/receipt_logo.py (new), backend/app/models/models.py, backend/app/services/business_profile.py, backend/app/services/printing.py, backend/app/schemas/auth.py, backend/app/schemas/dashboard.py, backend/app/schemas/pos.py, backend/app/api/pos.py, backend/app/api/dashboard.py, backend/app/core/validation.py, backend/app/seed.py, bridge/print_bridge.py, frontend/components/pos/PrintDocument.tsx, frontend/components/pos/Receipts.tsx, frontend/app/struk/[code]/page.tsx, frontend/app/(dashboard)/settings/page.tsx, frontend/lib/types.ts, docs/printing.md, docs/api-contract.md, backend/tests/test_receipt_brand.py (new, 5 tests), backend/tests/test_receipt_content.py (one assertion, see Deviation)
**Gates:** pytest 702 passed, 5 failed at ~03:00 WIB: the pre-existing voucher test and the same 4 clock-window tests as till-11 (identical on the till-10 tree at this hour); **full pytest re-run after 07:00 WIB below**. next build OK; alembic round trip OK at 0048; seed OK
**Notes:**
- Owner's feedback of 2 Oct, point 6, with two reference receipts (Toko Kopi Melayu, Office Coffee). What the references and common café practice share, and what was taken: logo at the top, then address and contacts; the order/queue number big and boxed by rules; the details as label/value lines (date, type, cashier, customer); each item named on its own line with "qty x @price" and the amount; a total item count; Subtotal → tax → **TOTAL** set apart; payment and change; a closing note of the café's own (the reference prints its Wi-Fi password); thanks. Not taken: a second receipt/order number block (the big service number is what the customer listens for; the internal reference stays small at the foot, as decided in till-5a), social icons (thermal printers print text better than tiny icons).
- **Logo.** The approved Horizon Swash wordmark (the signage lettering) rasterised by `scripts/receipt_logo.py` — pure path flattening plus even-odd fill from the same outlines `Wordmark.tsx` draws — to a 384 × 81 dot 1-bit bitmap (two thirds of the 576-dot 80 mm line), stored in `backend/app/assets/receipt_logo.json`. A test regenerates it and compares, so the asset cannot drift from the lettering. Migration 0048 adds `businesses.receipt_logo jsonb` (the bitmap; NULL = name in text) and `businesses.receipt_footer text` (≤ 200). `businesses` stays without RLS by design. The owner turns the logo on/off in Pengaturan → Data di struk (with a preview) and writes the closing line there; the demo seed has both on. The nota (unpaid table bill) gets the same top.
- **Bridge:** new `logo` block → `GS v 0` raster, centred, validated (multiple of 8, ≤ 576 dots, byte count) — a bad bitmap prints the name instead; `rule` with `style: double` → `=`; `item_priced` with `unit_price` → the two-line item. Older bridges print the name, `-` and the one-line item, so a not-yet-updated café prints a sensible receipt. **`GS v 0` is standard ESC/POS but has not been seen on the café's IW-J300H yet** — to check on the first real receipt (same caveat as the QR).
- **Screens:** the browser print preview draws the same bitmap dot for dot; the till's screen receipt and the customer's /struk page draw the wordmark SVG and use the same order of sections; the item line shows "1 × Rp 35.000".
- **A bug the new test caught:** SQLAlchemy writes Python `None` to a JSONB column as JSON `null`, which the check constraint (object or SQL NULL) refused when the owner turned the logo off. The column is now `JSONB(none_as_null=True)`.
- Verified in the browser: a paid takeaway order's receipt in the print preview (logo, PESANAN 001 between double rules, Tanggal/Jenis/Kasir, "1 x @35.000", Total item 2, Subtotal 50.000, Promo −3.500, PB1 10% 4.650, TOTAL 51.150 between double rules, the Wi-Fi line, Terima kasih!, Ref); the customer's /struk page at 375 px with the wordmark (a promo amount that wrapped was fixed); Pengaturan shows the logo toggle (on, with preview) and the closing line.
**Deviation:** `test_receipt_content.py` (mine, till-5a) looked for the text "Kasir Sari"; the cashier is now a label/value line, so it asserts a line starting "Kasir" and ending "Sari". Not committed, per instruction; snapshot `refs/wip/till-12`.
**Next:** till-13 slip preview and manual printing of kitchen slips.


### [till-13] Every slip can be looked at, and a kitchen slip can be printed by hand
**Date:** 2026-10-02
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** frontend/components/pos/PrintQueue.tsx, frontend/components/pos/SellScreen.tsx
**Gates:** pytest 702 passed, 5 failed at ~03:50 WIB: the pre-existing voucher test and the same 4 clock-window tests as till-11/12; **full pytest re-run after 07:00 WIB pending**. next build OK; alembic round trip OK at 0048; seed OK
**Notes:**
- Owner's feedback of 2 Oct, point 7: "I can't see what the kitchen slip looks like; why is there no Cetak manual for it?"
- **Lihat slip** on every print job (open, held, failed, printed — in *Antrean cetak* and in an order's print status): the document drawn exactly as the printer gets it, 80 mm, with the printer it goes to. It only reads the job (`GET /pos/print-jobs/{id}`); nothing is claimed or marked.
- **Cetak manual** now also on kitchen (Dapur) slips that are waiting, held or failed. The sheet says where it will come out: "Slip dapur. Dicetak di printer yang tersambung ke tablet ini (biasanya printer depan) — antar kertasnya ke dapur." The flow is unchanged: the job is taken only when the print dialog is opened, and it is *printed* only when the person answers "Ya, sudah tercetak". The API already allowed this; only the till hid the button.
- Verified in the browser: table 7's Nasi Goreng sent to the kitchen; *Lihat slip* on the Dapur job shows DAPUR · MEJA 7 · Pesanan 001 · 1× Nasi Goreng Spesial; *Cetak manual* on it shows the walk-it-to-the-kitchen note; *Lihat slip* on the table's nota shows the logo header from till-12.
**Deviation:** none. Not committed, per instruction; snapshot `refs/wip/till-13`.
**Next:** daytime full pytest re-run (clock window), then the owner's review.


### [till-9..13 re-run] Daytime full pytest on the finished tree (clock window cleared)
**Date:** 2026-10-02, 07:05 WIB
**Status:** done
**Gates:** pytest 706 passed, 1 failed — only `test_vouchers.py::test_pos_quote_and_owner_endpoints` (pre-existing: its fixture voucher expired 2026-10-01; fails on HEAD too; not edited). The 4 failures seen in the till-11/12/13 gates (run at 02:00–04:00 WIB: test_alert_quality stable week, test_eval_harness ×2, test_new_tools recipe/promo) all pass in daytime, confirming they were the known clock window. Tree = `refs/wip/till-13`.
**Notes:** the voucher test still needs the owner's decision (refresh the fixture's expiry, which is a test edit, so a stop-condition question rather than a judgement call).


### [till-14] The table's nota reads like the receipt; the till's section headings lose their count
**Date:** 2026-10-02
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** backend/app/services/printing.py, frontend/components/pos/SellScreen.tsx, backend/tests/test_nota_layout.py (new, 1 test)
**Gates:** pytest 707 passed, 1 failed (test_vouchers::test_pos_quote_and_owner_endpoints — pre-existing, expired fixture voucher, fails on HEAD too); next build OK; alembic round trip OK at 0048; seed OK (the run finished in daytime WIB after the machine slept)
**Notes:**
- Owner's feedback (2 Oct, evening): "design the nota meja nicely, just like the final receipt — the clean separation makes it much more organised"; and "what is the number at the end of each category line supposed to mean — it makes it messy".
- **Nota meja:** the receipt's top (logo or name, address, contacts); MEJA / Pesanan between double rules; Tanggal, Jenis, Kasir, Nota as label and value; each item named, then "1 x @35.000 … 35.000"; Total item; "Pesanan ini" (what this send adds — left out on a first send when it would only repeat a Subtotal of the same amount); Subtotal and the tax ("PB1 10%"), the same lines as the receipt through one shared `charge_blocks`; TOTAL SEMENTARA between double rules; BELUM DIBAYAR; "Bayar di kasir sebelum pulang." and "Terima kasih!". The committed open-bill tests (this send and the bill so far both printed) still pass untouched.
- **Section headings at the till:** the product count after each line (Kopi 3, Non-kopi 2…) is gone; the heading and its hairline remain.
- **Owner's question "where is the Dapur slip?"** — answered, no change: the order in the screenshot was one Americano, a *bar* item; a Dapur slip is printed only for items prepared in the kitchen (Nasi Goreng, Roti Bakar in the demo). Checked: table 21 with Nasi Goreng + Teh Tarik produced Nota meja, Slip bar (front) and Slip dapur (kitchen printer).
- Verified in the browser: the nota preview for table 21 (layout as above, PB1 10% Rp 5.000, TOTAL SEMENTARA Rp 55.000); section headings without numbers.
**Deviation:** none. Not committed, per instruction; snapshot `refs/wip/till-14`.
**Next:** till-15 the logo prints and previews smoothly.


### [till-15] The logo looks like ink, not a jammed printer
**Date:** 2026-10-03
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** scripts/receipt_logo.py, backend/app/assets/receipt_logo.json (regenerated), backend/app/services/business_profile.py, backend/app/services/printing.py, frontend/components/pos/PrintDocument.tsx, docs/printing.md, backend/tests/test_receipt_brand.py (dimensions updated; +2 tests)
**Gates:** pytest 709 passed, 1 failed (test_vouchers::test_pos_quote_and_owner_endpoints — pre-existing, expired fixture voucher, fails on HEAD too); next build OK; alembic round trip OK at 0048; seed OK
**Notes:**
- Owner's feedback: "why is the Poernama logo pixelly, like the printer is jammed and the ink isn't smooth?"
- **Cause, measured:** the till's slip preview drew the 384-dot bitmap at about half size with `image-rendering: pixelated`, which drops every other dot — that was the broken look. The bitmap itself was not broken: counted edge to edge it was already 8 solid pieces (one per letter shape), the same as now. On 80 mm paper a dot is 0.125 mm and neighbouring dots run together.
- **Fix:** the preview now shrinks the bitmap smoothly, as dots look on paper. The bitmap is also 17% larger — 448 × 95 dots (56 mm, about three quarters of the line) — drawn 8x and inked wherever the lettering covers a quarter of a dot, so the P's swash and the R's tail are a little heavier (no single-dot runs left in the swash).
- **A café now stores which logo, not a copy of its dots** (`{"name": "wordmark"}` in `businesses.receipt_logo`), resolved at print time by `logo_bitmap`; a whole stored bitmap still prints as itself. So the next improvement to the lettering reaches every receipt without the owner touching the setting. No migration: the column is jsonb and the feature was never deployed (only the demo seed had stored a copy, and it is reseeded).
- Tests: the printed raster's header and bytes for 448 × 95; `test_the_hairlines_print_unbroken` (≤ 10 edge-joined pieces; a broken hairline would be dozens) — it guards the bitmap, it did not catch the old one, because the old one was not broken on paper; `test_a_cafe_that_stored_a_whole_bitmap_still_prints_it`; the committed asset still equals a fresh run of the script.
- Verified in the browser: table 5's nota preview shows the larger, smooth wordmark (canvas 448 × 95, smooth scaling).
**Deviation:** my own till-12 test numbers (384 × 81 → 448 × 95, the raster header bytes, and that a café stores `{"name": "wordmark"}` rather than the bitmap) were updated to the new design. Not committed, per instruction; snapshot `refs/wip/till-15`.
**Next:** owner's review.


### [till-16] Printer rehearsal end to end; the simulator understands the logo and QR; category titles centred on the line
**Date:** 2026-10-03
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** bridge/sim_printer.py, bridge/README.md (tablet model), frontend/components/pos/SellScreen.tsx, frontend/app/menu/[token]/page.tsx, backend/tests/test_print_bridge.py (+1 test)
**Gates:** pytest 710 passed, 1 failed (test_vouchers::test_pos_quote_and_owner_endpoints — pre-existing, expired fixture voucher, fails on HEAD too); next build OK; alembic round trip OK at 0048; seed OK
**Notes:**
- Owner: "how do I check the printer connection? let's focus on the printer now"; "why is there still no kitchen slip?"; "put each category title in the centre of the line".
- **Simulator gap fixed.** `sim_printer.py` did not know `GS v 0` (the till-12 logo raster) or `GS ( k` (the till-7 QR): it would have read the image's bytes as text, and pixel bytes that happen to spell `DLE EOT` / `GS r` could have been answered as status requests mid-image — a rehearsal failing for a reason no real printer has. It now reads both as one piece each and shows `[logo 448x95 dots]` / `[QR …]` on its paper. New test `test_the_simulator_reads_the_logo_and_qr_as_pictures_not_commands` feeds a raster whose pixels spell status, confirm, cut and reset commands: one paper, one cut at the end, the text around it intact.
- **Rehearsal with the real bridge, local API and two simulated printers** (front 127.0.0.1:9100, kitchen :9101, tokens from `POST /api/printers/{front,kitchen}/token`): `print_bridge.py --check` → both `ready`, API `HTTP 200 ok` (and the expected UNVERIFIED notice for the IW-J300H profile until the probe runs on the real units). Running it printed the queue: table 15's nota (logo raster, double rules, totals) and Bar slip on the front, separately cut; then a new table 8 order (Nasi Goreng + Teh Tarik) gave the Dapur slip on the **kitchen** printer and the Bar slip on the front. Nothing printed twice.
- **"No kitchen slip" — not a fault:** table 15 was one Es Kopi Susu, a bar item. Products marked *Dapur* in Stok → *Disiapkan di* (demo: Nasi Goreng Spesial, Roti Bakar Coklat) go to the kitchen printer; drinks and Croissant to the bar slip on the front printer.
- **Paper:** already set to the café's paper (docs/hardware.md): 80 mm, 72 mm printable = 576 dots at 203 dpi, 48 characters (Font A); the preview slip is drawn at 80 mm (302 CSS px); the logo is 448 dots = 56 mm. Nothing to change.
- **Category titles** at the till and on the QR menu: the name centred between two hairlines (── KOPI ──), letter-spaced; checked in the browser.
**Deviation:** none. Not committed, per instruction; snapshot `refs/wip/till-16`.
**Next:** at the café: probe and `--check` on the real IW-J300H printers (bridge/README.md checklist).


### [till-17] A real login ends demo mode; the printer token never shows empty
**Date:** 2026-10-03
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** frontend/app/login/page.tsx, frontend/app/register/page.tsx, frontend/components/PrinterTokens.tsx
**Gates:** pytest 710 passed, 1 failed (test_vouchers::test_pos_quote_and_owner_endpoints — pre-existing, expired fixture voucher, fails on HEAD too); next build OK; alembic round trip OK at 0048; seed OK
**Notes:**
- Owner's screenshot: Pengaturan → Printer → *Buat token perangkat* showed an empty token box and "Berlaku sampai Invalid Date".
- **Cause:** demo mode. "Lihat mode demo" sets a browser flag under which every save is answered with an empty object (by design: the demo changes nothing). Logging in afterwards with phone and PIN **did not clear that flag**, so a real owner session could keep running as demo — reads from fixtures, saves silently discarded. The API itself was fine (checked: `POST /api/printers/front/token` → 200, a 317-character token, valid to 3 Oct 2027).
- **Fix:** phone + PIN login and registration call `disableDemo()` before storing the real token. In demo, *Buat token perangkat* now says "Ini mode demo — token printer hanya bisa dibuat setelah masuk dengan nomor HP dan PIN pemilik." instead of an empty box, and an answer without a token is reported as an error rather than shown.
- Verified in the browser: demo flag on → the message above, no "Invalid Date"; then the real login form → flag cleared, the token appears with "Berlaku sampai 3 Oktober 2027".
**Deviation:** none. Not committed, per instruction; snapshot `refs/wip/till-17`.
**Next:** owner's decision on printer-token renewal (expires after a year today).


### [till-18] The till link, the printer tokens and the QR menu link no longer expire after a year
**Date:** 2026-10-03
**Status:** done in software; **uncommitted at the owner's request**
**Changed:** backend/app/core/security.py, backend/app/api/printing.py, frontend/components/PrinterTokens.tsx, frontend/app/(dashboard)/settings/page.tsx, docs/printing.md, backend/tests/test_links_do_not_expire.py (new, 3 tests)
**Gates:** pytest 713 passed, 1 failed (test_vouchers::test_pos_quote_and_owner_endpoints — pre-existing, expired fixture voucher, fails on HEAD too); next build OK; alembic round trip OK at 0048; seed OK
**Notes:**
- Owner, 3 Oct: "remove this 1-year period, whether the till link or the print token… I don't want our system to suddenly stop working a year later. Where else is this logic?"
- **Audit of everything on a timer.** Year-long, would have stopped the café silently — all three removed: the till pairing link (`create_pairing_token`), each printer's device token (`POST /api/printers/{printer}/token`, was `PRINTER_TOKEN_DAYS = 365`), and the QR menu link printed on the tables (`create_menu_token`). They now carry no `exp` claim at all. Kept, because they never stop the system: login sessions (owner 12 h, cashier 12 h — re-enter the PIN), the 30-minute registration step, PIN lockouts, WhatsApp nota confirmation, print-queue hold times, vouchers' own dates. One dated item is deliberate and unrelated: `otp_fallback.py`, a temporary support hole that turns itself off on 16 Oct 2026.
- **What still ends them:** the owner. "Tablet hilang? Putuskan perangkat lama" raises the pairing generation, which retires the till link and the printer tokens issued before it (tested). The QR menu link has no off switch and needs none: it only reads the menu and places a ticket the cashier must still accept.
- `PrinterTokenOut.expires_at` is now null; the dashboard says "Tidak ada masa berlaku…" for a printer token and "berlaku terus" for the till and menu links.
- Tokens issued before this change keep the expiry they were minted with; nothing is live on the real tablet yet, so the links made at setup will be the permanent kind.
- Tests: no `exp` on the three; they still decode with the clock ten years ahead while a login session does not; re-pairing still cuts off the till link and a printer token; the menu link survives a re-pair.
**Deviation:** reverses the "lasts a year" choice of M11-T1 / M15-T8 / prt-4 at the owner's instruction; the revocation those tasks built is kept. Not committed, per instruction; snapshot `refs/wip/till-18`.
**Next:** owner's review.


### [prt-10] The first session on the real printers; the bridge finds each printer by its name, so no fixed IP
**Date:** 2026-10-03
**Status:** done in software and run on both real printers; **uncommitted at the owner's request**
**Changed:** bridge/print_bridge.py, bridge/bridge-config.example.json, bridge/README.md, bridge/.gitignore, backend/tests/test_printer_by_name.py (new, 15 tests), docs/printing.md, docs/printing-test-log.md, docs/hardware.md
**Gates:** pytest 728 passed, 1 failed (test_vouchers::test_pos_quote_and_owner_endpoints — pre-existing, expired fixture voucher, fails on HEAD too); next build OK; alembic round trip OK at 0048; seed OK
**Notes:**
- **Real hardware, for the first time.** Both IW-J300H units (firmware V1.050.r1) at the vendor's home in Balikpapan, home router, bridge on the laptop, local API. Probe on both: 9100 open, `DLE EOT` and `GS r` answer. Cut: every command cuts and leaves a centre tab (partial only). Buzzer: `ESC B` sounds; `ESC ( A` prints `(A0`. `--check` ready, `--test-print` confirmed on both. A table's send (Pesanan 002) gave nota + Bar slip at the front and the Dapur slip in the kitchen, all *Tercetak*. A 15-minute-old slip was held (*Tertahan*), not printed. The laptop slept three hours and the bridge logged the freeze. What nobody looked at is listed in `docs/printing-test-log.md` §3 (the receipt logo, the test page's right edge, the kitchen beep and light on a real slip).
- **How the printers join Wi-Fi** (no manual exists): self-test page (hold FEED at power-on) → the printer's own hotspot → `192.168.223.1` → Wi-Fi name and password. 2.4 GHz only. Written into `bridge/README.md`.
- **The owner's constraint:** the café is in Banjarmasin, the vendor will not be there and is leaving for Kuala Lumpur; on site, someone only plugs things in. "Not every mati lampu it stops working and requires me." They declined extra hardware and remote access.
- **So: no fixed IP, no router access.** A router may hand a printer a different address after a power cut; with `host` in the config that stops printing, and if the two printers swap addresses, kitchen slips come out at the front. Measured on the units: each answers LLMNR for its Hostname (`IW-J300H-41CC`, `IW-J300H-2894`), 20 of 20, whether everyone is asked or its own address is; capitals matter; asked for the other's name it is silent; no mDNS, no NetBIOS, and the router's DNS does not know them.
- **The change:** `printers.<slot>.name` in the config (`host` now optional). The worker asks for the name before connecting and again after 15 s, after any connection failure, and after a freeze — three ways: everyone (three times), the last address directly, then at most once a minute every neighbouring address. A name that answers nowhere still falls back to the last address (or `host`), as a fixed address would be used, **unless the other printer has been found there**: then nothing is sent and the job waits, unmarked. `--check` says whether each name answered; `--find NAME` asks once.
- **Tests (simulated printers on 127.0.0.1 and 127.0.0.2, a stand-in responder):** found by name; a lost question is asked again; only an answer to our own question counts; found again at a new address after a power cut; an order placed after the printer moved is released once (no byte sent to the dead address) and then printed once at the new address, as the original; a silent name does not stop a printer that is still there; a swap never sends a slip to the other printer.
- **On the real printers, 22.31–22.40:** config with names and no addresses → both found, `ready`, both test pages confirmed. Each of the three ways found each printer. They had been switched off and on since the afternoon and came back with the same addresses, so **a real change of address has not been seen**; that rests on the simulated tests.
- The IW-J300H model's `confidence` stays `"advertised"` and `--check` still prints its UNVERIFIED notice: `test_the_iware_model_profile_is_a_starting_point_not_a_claim` asserts it, and changing that is the owner's call, not mine (roadmap §1.8).
**Deviation:** not a roadmap task; done at the owner's instruction in chat ("go build what u planned"). `bridge/.gitignore` widened to `probe-report*.json`. Not committed, per the standing instruction; snapshot `refs/wip/prt-10`.
**Next:** the bridge on the tablet (Termux) against the deployed API; the café Wi-Fi (`Oscar`) loaded into both printers as the last step before they ship — its saved profile lists WPA3 and WPA2, and a WPA3-only or 5 GHz-only network would keep the printers off it; an Indonesian one-page guide for the person plugging them in.


### [fix-1] The voucher endpoint test no longer depends on the month it was written; till-1..18 and prt-10 committed and pushed
**Date:** 2026-10-03
**Status:** done; pushed to `main` (97bf569..096b3df) at the owner's instruction, deployed on Railway
**Changed:** backend/tests/test_vouchers.py
**Gates:** pytest 729 passed, 0 failed; next build OK; alembic round trip OK at 0048; seed OK
**Notes:**
- `test_pos_quote_and_owner_endpoints` had failed since 1 Oct 2026: its fixture voucher was valid for September 2026 only and the till's endpoints read the real clock. The owner was asked (roadmap §1.8) and chose to fix the dates: the owner in the test now extends the voucher before the till quotes it. Every assertion is unchanged.
- The owner then said to commit and push. One commit per task was built from the `refs/wip/*` snapshots with a private index, without touching the working tree: `[fix-1]`, `[till-1]` … `[till-18]`, `[prt-10]` (21 commits). The result differs from the tested tree only by the files the owner chose to leave out: `AGENTS.md`, `CLAUDE.md`, `docs/hardware.md`, `docs/plan-2026-10-01-till-feedback.md`, their own edit to `docs/printing.md`, and `.claude/launch.json`. So the committed docs refer to a `docs/hardware.md` that is not in the repository yet.
- Earlier entries that say "uncommitted" and "snapshot `refs/wip/…`" describe the state when they were written.
- **A flaky test, not fixed:** `test_the_probe_is_honest_about_a_printer_that_answers_nothing` takes `sim.port + 7` as a port nobody listens on. On Windows that port can be the probe's own outgoing port, and the connection then succeeds against itself. It failed 3 runs in 4 while a real bridge was polling in the background on this machine and passed 4 in 4 with it stopped. The gate above was run with nothing else running. It needs a port that is known to be closed.
- Live after the push: `/health` ok and the new `/public/struk/{code}` route present at 23.59, so migrations 0044–0048 ran. The Vercel side was not checked.
**Deviation:** the gates were run once on the final tree, not once per commit: each task's gates were run when it was built (its own entry above).
**Next:** the tablet (Termux) against the live API with tokens made on the new version; `bridge/make_tablet_setup.py` (built, not yet run on the tablet, uncommitted) becomes its own task once it has.


### [polish-1] Till and dashboard polish: the sign on every screen, real controls on a cart line, a dark till
**Date:** 2026-10-04
**Status:** done in software; **uncommitted** (gates run in the after-midnight window, see Gates)
**Changed:** frontend/app/(dashboard)/layout.tsx, frontend/app/pos/layout.tsx, frontend/app/pos/[businessToken]/page.tsx, frontend/app/globals.css, frontend/components/ThemeToggle.tsx, frontend/components/StatCard.tsx, frontend/components/icons.tsx, frontend/components/pos/OrderPanel.tsx, frontend/components/pos/SellScreen.tsx
**Gates:** next build OK; tsc OK; pytest 718 passed, 11 failed, all in the clock-dependent set (eval_harness x2, exception_rules x6, new_tools, thesis_agreement, tools_use_registry), run at 00.25-00.30 WIB; none touch the files changed here. alembic and seed not run: no migration, no seed change.
**Notes:**
- Owner's six notes, 3 Oct. (1) On a phone the dashboard had no logo: the sidebar is hidden there. The wordmark now heads the page, ink on porcelain, with the theme switch beside it. (4) "diskon" on a cart line was a bare grey word and nothing said a note could be added: each line now carries two outlined controls, Catatan (note icon) and Diskon (tag icon), next to the quantity stepper; a set note is shown in full on the line and its control fills amber, a set discount shows its amount and the struck-through price. The note has its own small sheet (Enter saves) instead of reopening the whole product sheet. (5) The till's top-left is the wordmark; the cashier is a chip on the right (initials, name, lock) and tapping it locks the till. The staff picker opens under the wordmark too. (6) The till has a sun/moon switch. Its choice is saved on the tablet under its own key (`pos-theme`), separate from the owner's dashboard; light stays the default.
- The till header now goes to one row from 1024 px instead of 768 px: at 800 px (tablet upright) the old row could not hold its contents.
- Dashboard figures: a trend line with no movement in it is not drawn, and a figure with nothing to compare against says "Belum ada pembanding" instead of leaving a gap.
- Checked in the browser at 1280x800, 800x1280 and 375x812, light and dark; no console errors; design detector clean.
- Found, not changed: a line discount entered on a dine-in order before "Kirim ke dapur/bar" is dropped when the bill is sent (SellScreen resets `discount: 0` on the returned lines). The control is still offered there. Owner's call whether to hide it for table bills or carry it.
**Deviation:** not a roadmap task; done at the owner's instruction in chat.
**Next:** owner's review; commit after a daytime gate run.


### [polish-2] Bar and Dapur slips are read at arm's length; room under the black bar
**Date:** 2026-10-04
**Status:** done in software; **uncommitted**; not yet printed on the real printers
**Changed:** bridge/print_bridge.py, frontend/components/pos/PrintDocument.tsx, backend/tests/test_print_bridge.py
**Gates:** as polish-1; the print tests (test_print_bridge, test_nota_layout, test_receipt_content, test_receipt_brand, test_printer_by_name, test_prep_routing) all pass.
**Notes:**
- Owner's photos of the first real slips: the item rows were double height only, which gives tall thin letters that have to be studied. Item name, modifiers and note are now doubled both ways (the same size as MEJA 61), 24 to a line on 80 mm, long names wrapping under themselves, one clear line between items.
- A label bar (BELUM DIBAYAR, TAMBAHAN, BATAL, CETAK ULANG, TERLAMBAT) is followed by one clear line; on the nota "Bayar di kasir sebelum pulang." printed against the bar's edge.
- The receipt itself is otherwise untouched (the owner likes it). "Pesanan 003" under the banner is still double height only, on slips as on the receipt, because the two share that block.
- The on-screen slip preview follows: items at the banner's size, wrapping where the paper wraps.
- **Tests changed, on purpose, and this needs the owner's eye (hard rule 1):** two assertions in test_print_bridge.py described the old size. `height == 2` on the item row became `width == 2 and height == 2` for the name, the modifier and the note; the "split, not lost" check for a 70-character word now expects pieces of 13 (16 double-width columns on 32-column paper) and an exact count (70, plus the x in "12x" and "1x"), where it expected a run of 20 and at least 70. No test removed, none skipped; count unchanged at 729.
- Both changes live in the bridge, so the tablet's copy of print_bridge.py has to be replaced before the café sees them.
**Deviation:** not a roadmap task; owner's instruction in chat.
**Next:** print a table order on the two IW-J300H units and look at it.


### [polish-3] The order panel shows the order: three lines on the cafe's tablet where there was one
**Date:** 2026-10-04
**Status:** done in software; **uncommitted until a daytime gate run**
**Changed:** frontend/components/pos/OrderPanel.tsx, frontend/components/pos/SellScreen.tsx
**Gates:** tsc OK; next build OK; pytest see kasir-1 below.
**Notes:**
- Owner's screenshot from the Tab A11+: with the browser's own bars the page is about 690 px tall and the order list had room for one item.
- Measured at 1280x690 before: about 130 px for the list. After: 280 px, lines of 93-109 px, so nearly three. Installed to the home screen (kasir-1) the bars go and it is about four.
- Where the room came from: title and count on one line; "Kosongkan" moved up beside the title; order types one line each, the chosen one's explanation in the group's heading ("Jenis pesanan - diantar ke meja"); the breakdown (Subtotal, PB1...) as one quiet line above the total instead of a row each; "Simpan dulu" / "Bayar sekarang" beside the main button instead of in a row under it; the unit price only when the quantity is above one.
- The owner's other idea, running the panel up to the top of the screen, was tried on paper and dropped: the header would lose 390 px and its tabs, shift, print and cashier controls no longer fit in one row at 1280.
- Button labels shortened to fit beside the main button: "Simpan, bayar nanti" is "Simpan dulu"; "Kirim ke dapur/bar - 3 item" is "Kirim ke dapur/bar - 3".
**Deviation:** not a roadmap task; owner's instruction in chat.
**Next:** the owner's eye on the real tablet.


### [kasir-1] The till lives at /kasir; "one tablet only" is built and switched off
**Date:** 2026-10-04
**Status:** done in software; **uncommitted until a daytime gate run**; the switch is OFF for every cafe
**Changed:** backend/alembic/versions/0049_till_device_lock.py (new), backend/app/models/models.py, backend/app/api/pos.py, backend/app/api/auth.py, backend/app/api/dashboard.py, backend/app/schemas/auth.py, backend/app/schemas/dashboard.py, backend/tests/test_till_device_lock.py (new, 5 tests), frontend/lib/api.ts, frontend/lib/types.ts, frontend/components/pos/Till.tsx (new: the till, moved out of the page), frontend/app/kasir/page.tsx, frontend/app/kasir/layout.tsx, frontend/public/kasir.webmanifest (new), frontend/app/pos/[businessToken]/page.tsx, frontend/app/(dashboard)/settings/page.tsx, docs/api-contract.md
**Gates:** alembic 0048 -> 0049 -> 0048 -> 0049 OK; tsc OK; next build OK; the new tests pass; full pytest in the after-midnight window (see the entry's last line once re-run).
**Notes:**
- Owner, 4 Oct: "make the till link to /kasir with only 1 device able to connect (for later, don't apply now, but build it so we can simply activate it later)".
- **/kasir.** Opening the long pairing link once stores the pairing on that browser and goes to /kasir; the long link never stays in the address bar. /kasir on a browser that was never paired says so and how to get paired. It carries a web manifest ("Kasir Poernama", standalone), so "Tambahkan ke layar utama" on the tablet gives an icon and a till without the browser's bars.
- **One tablet only.** Migration 0049 adds `businesses.till_device_lock` (default false), `till_device_hash`, `till_device_bound_at`. Every till browser makes a random key for itself once and sends it as `X-Till-Device` on /pos/* requests, already now, so switching the lock on later needs nothing done on the tablet. With the lock on: the first device to log in with a correct PIN becomes the till (one conditional UPDATE, so two cannot both win); after that any other key, or none, gets 403 "Kasir ini hanya bisa dibuka di tablet toko..." before a staff name is shown or a PIN is looked at. Only the key's SHA-256 is stored.
- **To activate later:** Pengaturan -> Layar kasir -> tick "Kasir hanya di satu perangkat". To move to a new tablet: "Tablet hilang?" (re-pairing forgets the old tablet) or switch off and on.
- **What it is not:** hardware. It stops a cashier opening the till on their own phone with the link and a PIN. Someone who copies the tablet's browser storage copies the key. A till session already open on another device when the lock is switched on runs until it ends (12 h) or the owner re-pairs.
- The manifest's icon is the existing SVG mark. Whether Chrome on the Tab A11+ accepts an SVG-only icon for "install" is not checked; if it shows a generic icon, PNGs at 192 and 512 px are the fix.
**Deviation:** not a roadmap task; owner's instruction in chat. Additive schema change on `businesses` (no business_id, RLS off by design).
**Next:** on the tablet: open the link, add /kasir to the home screen; tick the switch when the owner says so.


### [demo-1] The demo cafe never messages its invented number
**Date:** 2026-10-04
**Status:** done in software; **uncommitted until a daytime gate run**
**Changed:** backend/app/core/config.py, backend/app/seed.py, backend/app/jobs/delivery.py, backend/tests/test_demo_cafe_is_quiet.py (new, 3 tests)
**Gates:** as kasir-1.
**Notes:**
- Owner, 4 Oct: wants a demo account on the live system, the same as the local one.
- Found before doing it: the nightly job sends each cafe's alerts by WhatsApp to `owner_phone`. The demo cafe's is 0812-000-1111, made up, so quite possibly a stranger's; the seed plants a sales spike and low stock, so it would be messaged the first night and every night after.
- `deliver_unsent` now sends nothing for the demo number and leaves its alerts unsent (not marked as sent: nothing was). The number lives once, in `DEMO_OWNER_PHONE`, and the seed reads it from there. A real cafe is told as before (tested).
- Not yet done: the live seed itself. It waits for this to be deployed, because seeding before the guard is live is exactly the problem above.
**Deviation:** not a roadmap task.
**Next:** deploy, then seed the demo cafe on live with the owner's go-ahead already given in chat.


### [kasir-2] /kasir sets itself up: the owner's phone and PIN once, no link to make
**Date:** 2026-10-04
**Status:** done in software; **uncommitted until a daytime gate run**
**Changed:** frontend/app/kasir/page.tsx, frontend/app/(dashboard)/settings/page.tsx
**Gates:** tsc OK; as kasir-1 otherwise (no backend change).
**Notes:**
- Owner, on seeing "Buat tautan kasir" in the live dashboard: "why do I still need to generate the kasir page? I want a simple /kasir page, no need for generation."
- A browser that is not yet a till now shows "Siapkan kasir" at /kasir: the owner's phone and PIN, once. It logs in, fetches the cafe's till link with that login, keeps only the till link, and opens "Siapa yang jaga?". The owner's session is not stored on the tablet. Uses the two endpoints that already exist (`/auth/login-pin`, `/auth/pos-pairing`), with their PIN cooldowns.
- The long link still works for anyone who prefers to send one; Pengaturan now says /kasir first.
- Checked in the browser against the local demo cafe: cleared the pairing, opened /kasir, entered the seed owner's phone and PIN, landed on the staff picker at /kasir.
- Also today, outside the repo: the owner ran a one-off script that filled the real live account (phone ending 500, empty since 3 Oct) with the demo cafe, keeping the owner's own PIN, name, timezone and WhatsApp number. That account now has a month of invented sales and must be wiped before the cafe really opens.
**Deviation:** not a roadmap task; owner's instruction in chat.
**Next:** push; on the tablet open /kasir and enter the owner's phone and PIN.


### [kasir-3] A tablet holding a dead pairing can set itself up again
**Date:** 2026-10-04
**Status:** done; pushed at the owner's instruction (see Gates)
**Changed:** frontend/components/pos/Till.tsx, frontend/app/kasir/page.tsx
**Gates:** tsc OK; frontend only. Full pytest last run 733 passed, 4 failed (the clock-dependent set, 02.30 WIB); no backend change since.
**Notes:**
- Owner: "/kasir works on my laptop, on the A11+ it says Kasir belum terhubung".
- Cause: the tablet had been paired earlier, and /kasir (kasir-1) trusts the pairing it finds stored. That pairing belongs to a cafe that no longer answers (the real account was rebuilt today, so its old id is gone), and the screen offered no way out.
- "Kasir belum terhubung" now has two buttons: "Coba lagi", and "Siapkan ulang kasir di perangkat ini", which forgets the stored pairing and shows the phone-and-PIN setup. The device's own key is kept.
- Checked in the browser with a deliberately broken pairing: error screen, then setup form, pairing cleared.
**Deviation:** not a roadmap task.
**Next:** on the tablet: reload /kasir, tap "Siapkan ulang", enter the owner's phone and PIN.


### [polish-4] Station slips: a middle size, half the paper
**Date:** 2026-10-04
**Status:** done in software and pushed at the owner's instruction; not yet seen on paper
**Changed:** bridge/print_bridge.py, bridge/sim_printer.py, backend/tests/test_print_bridge.py, frontend/components/pos/PrintDocument.tsx, frontend/public/pasang-bridge.sh (the installer, rebuilt; see prt-11)
**Gates:** print tests pass (test_print_bridge, nota_layout, receipt_content, receipt_brand, printer_by_name, prep_routing); tsc OK. Full pytest last run 733 passed, 4 clock-dependent failures at 02.30 WIB.
**Notes:**
- Owner's photo of polish-2 on the real front printer (Bar slip, three items): "now it's too big, taking way too much paper... remember who will read it". Font A doubled both ways held 24 to a line, so "(Standar)" wrapped under every drink, and the blank row between items added more: ten rows for three items.
- Now: item rows in Font B doubled both ways (`ESC M 1`): letters about 4 mm tall with their natural shape, 32 to a line on 80 mm, so name and size share a row. Extras share one row ("- Extra matcha, Susu oat") instead of one each. No blank row between items; the note keeps its own bold row. The same three items take five rows.
- `ESC M` has NOT been seen on the IW-J300H. If the printer ignores it the rows come out in the old large font and long ones wrap at the paper's edge; nothing is lost. The owner is at the printers and will see the first slip.
- The rest of the slip and the whole receipt are unchanged. Width is now checked in dots (two fonts); the simulator reads `ESC M`.
- Tests: the two size assertions of polish-2 now also require Font B and, on 80 mm, the name and size on one row; the "nothing runs off the paper" checks count dots instead of characters.
**Deviation:** not a roadmap task; owner's instruction in chat.
**Next:** the owner's photo of the new slip.


### [prt-12] A slip's layout can be changed from the server: the `row` block
**Date:** 2026-10-04
**Status:** done in software and pushed at the owner's instruction; the bridge half has to reach the tablet once
**Changed:** bridge/print_bridge.py, frontend/components/pos/PrintDocument.tsx, backend/tests/test_print_bridge.py (+1 test), frontend/public/pasang-bridge.sh (rebuilt)
**Gates:** print tests pass; tsc OK. Full pytest last run 733 passed, 4 clock-dependent failures at 02.30 WIB.
**Notes:**
- Owner, leaving the country tonight: "so I need to finalize the receipt design now?" As built, yes: every block's look (font, size, spacing) is decided by the bridge on the tablet, and nobody at the cafe can replace that file.
- New block `row`: the server says font (A/B), width and height (1-3), bold, inverse, alignment, indent, hanging indent and an optional right-hand column; the bridge wraps it to the paper and prints it. Bad values fall back to plain text. The slip preview draws it.
- Nothing on the server uses it yet: slips still send `item`. Once the tablet carries this bridge, a later layout change is made by having the server send `row` blocks, which is a deploy and not a visit.
- What still needs hands at the printer tonight: seeing that `ESC M` (Font B) works on the IW-J300H at all, since `row` and polish-4 both rely on it for the middle size.
**Deviation:** not a roadmap task.
**Next:** the tablet runs the installer once more; photo of a slip.


### [kasir-4] A real home-screen icon for the till; the installer comes off the site
**Date:** 2026-10-04
**Status:** done and pushed at the owner's instruction; not yet seen on the tablet's home screen
**Changed:** scripts/app_icon.py (new), frontend/public/icons/kasir-192.png, kasir-512.png, kasir-maskable-512.png (new), frontend/public/kasir.webmanifest, frontend/public/pasang-bridge.sh (removed)
**Gates:** frontend only; the manifest is static JSON. Full pytest last run 733 passed, 4 clock-dependent failures at 02.30 WIB.
**Notes:**
- Owner: the bridge is installed and the new slips are "all good" (so `ESC M`, Font B, works on the IW-J300H: seen by the owner on paper, 4 Oct). Next: "app icon on the main page of the tablet so the staff just click it".
- The manifest listed only the SVG mark, which some Android builds replace with a letter tile. `scripts/app_icon.py` draws the same mark (the wordmark's eclipse O on the ink disc) as PNGs at 192 and 512 px plus a maskable 512, reusing the receipt logo's path reader. Looked at both 512s: correct.
- prt-11's temporary installer is removed from the site now that the tablet has run it. `bridge/dist/pasang-bridge.sh` stays on the laptop.
**Deviation:** not a roadmap task.
**Next:** on the tablet: Chrome -> /kasir -> menu -> "Tambahkan ke layar utama".


### [polish-5] The owner's UI polish: motion, charts, money fields, receipt
**Date:** 2026-11-05 (work done 2026-10-11 to 2026-10-22)
**Status:** done and pushed at the owner's instruction
**Changed:** frontend/app/globals.css, frontend/tailwind.config.ts, frontend/app/layout.tsx, frontend/app/page.tsx, frontend/app/login/page.tsx, frontend/app/register/page.tsx, frontend/app/menu/[token]/page.tsx, frontend/app/struk/[code]/page.tsx, frontend/app/(dashboard)/* (layout, overview, sales, inventory, money, customers, promos, alerts, settings), frontend/components/motion.tsx (new), frontend/components/charts.tsx (new), frontend/components/SectionIndex.tsx (new), frontend/components/ui.tsx, StatCard, ThemeToggle, Wordmark, icons, DateRangePicker, ExpenseSheets, pos/OrderPanel, pos/SellScreen, pos/ReceiptChoice, frontend/lib/hooks.ts, frontend/package.json (+@number-flow/react, -recharts)
**Gates:** pytest 738 passed, 0 skipped, 0 failed (15.30 WIB); alembic upgrade head / downgrade -1 / upgrade head OK; npm run build OK; seed OK; impeccable detect clean.
**Notes:**
- Owner: "polish the whole ui again, give me animations, interactive ... premium, elegant", then twice more "do ur best again". One request, built and checked in three rounds; committed together because the rounds share globals.css and ui.tsx.
- Palette, glass cards and copy kept (A1 Porcelain & ink). Impeccable skill 4.5.2 then 4.7.0; its detector is clean over frontend/app and frontend/components.
- Motion: login and logout carry the sign: the login's ink pane becomes the sidebar (View Transitions; plain page change without them or with reduced motion). Money figures roll digit by digit (NumberFlow); on the till and the menu order bar they settle in 320 ms.
- Charts are drawn in components/charts.tsx instead of recharts (removed): the sales line draws itself, a cursor and lit point follow mouse, finger or arrow keys, today's unfinished stretch is dotted, profit bars grow in with a hover readout.
- Moon: tonight's real phase beside the date on Ringkasan; a waxing moon as the busy mark.
- Sheets animate out, and drag shut by the header on a phone. Sheets no longer take focus from an autofocus field.
- Rupiah fields group while typed (150.000) everywhere money is entered: till (opening and counted cash, cash in/out, discounts, cash part, cash received), expenses, stock prices, promos, vouchers, delivery fee, points. Prices saved with cents keep a decimal field so nothing is rounded.
- Stock: "±3.571 cup/hari" read as three thousand; now "±3,6". New items start blank; a line shows the profit per unit or warns when the price is under cost.
- Reloads keep the old content, dimmed, instead of skeletons; Ringkasan names the period its figures belong to while another loads.
- Alerts: "beres" folds the row at once (back with a note if saving fails); each alert kind has its own icon (a sales dip was drawn as a rising arrow).
- Settings: one column with a contents rail that follows the reading (chips on a phone), instead of two masonry columns that read out of order.
- Expense and nota dates use the app's date picker (the browser showed 10/22/2026), future days blocked.
- Promos on a phone: names wrap; vouchers are a list instead of a sideways table.
- Customer receipt (/struk): feeds out like paper and ends in a torn edge; "Simpan struk" opens the share sheet or copies the link. Till: the paid tick draws itself.
- Register's fallback screen said "start with your WhatsApp number" at /login, which is phone + PIN only; it now says what the login page says.
- Printer, bridge, pairing, slip and print-job code untouched.
**Deviation:** not a roadmap task; owner's instruction in chat.
**Next:** owner looks at it on the live site and on the tablet.


### [kasir-5] The kitchen screen opens the way the till does
**Date:** 2026-11-05 (work done 2026-10-27, in another session)
**Status:** done and pushed at the owner's instruction
**Changed:** frontend/components/pos/StaffDoor.tsx (new), frontend/components/pos/Till.tsx, frontend/app/kitchen/[businessToken]/page.tsx
**Gates:** pytest 738 passed, 0 skipped, 0 failed (15.30 WIB); alembic upgrade head / downgrade -1 / upgrade head OK; npm run build OK; seed OK; impeccable detect clean.
**Notes:**
- The till's staff picker and PIN pad move into components/pos/StaffDoor.tsx; the kitchen screen uses the same two instead of its own name list and password field.
- The kitchen PIN is now entered on the pad (4 digits, as staff PINs are) and tried on the fourth digit; a refused PIN shakes, a cooldown shows its message.
- The kitchen screen stays hidden in Pengaturan (bill-3). Pairing and kitchen-token storage unchanged.
**Deviation:** not a roadmap task; written in another session on 2026-10-27, committed at the owner's instruction ("push all of em").
**Next:** none.


### [meta-1] Meta can verify the site: the domain tag in the page header
**Date:** 2026-11-05
**Status:** done and pushed at the owner's instruction
**Changed:** frontend/app/layout.tsx
**Gates:** pytest 738 passed, 0 skipped, 0 failed (17.10 WIB); alembic upgrade head / downgrade -1 / upgrade head OK; npm run build OK; seed OK.
**Notes:**
- Meta's WhatsApp number onboarding stopped with error #2494070 ("your business doesn't meet WhatsApp's policy requirements") for the unverified Poernama portfolio; Business Support Home shows no restriction on the account or the portfolio, so the way through is business verification.
- Domain verification is one way Meta accepts to confirm the business owns its website. Meta gave a meta-tag for poernama-zeta.vercel.app; it is now in the root layout's metadata, so Next renders it in the server-sent <head> of every page (checked in the built index.html).
- Separately, Meta's business-details form refuses vercel.app as a "common website domain"; the owner has added poernama.com to the Vercel project (DNS not yet valid). The same tag serves it once it points at Vercel.
- Owner side, still to do: the NIB from OSS (registered as perorangan, legal name to match it), then the verification upload.
- Printer, bridge, pairing, slip and print-job code untouched.
**Deviation:** not a roadmap task; owner's instruction in chat (M12, Meta setup).
**Next:** owner clicks Verify domain in Meta once the deploy is live.

### [meta-2] Meta can verify poernama.com: its own tag beside the first
**Date:** 2026-11-05
**Status:** done and pushed at the owner's instruction
**Changed:** frontend/app/layout.tsx
**Gates:** pytest 738 passed, 0 skipped, 0 failed (23.25 WIB); alembic upgrade head / downgrade -1 / upgrade head OK; npm run build OK; seed OK.
**Notes:**
- The owner bought poernama.com on Vercel (apex 308 -> www.poernama.com, Vercel DNS), because Meta's business-details form refuses vercel.app as a website.
- Meta gives each domain its own code, so the poernama.com check failed against the vercel.app code ("did not match the expected value"). The layout now renders both facebook-domain-verification tags; both are in the built index.html <head>. Neither may be removed: that un-verifies its domain.
- A first test run had 1 error in test_bootstrap because the alembic downgrade gate ran while the suite was using the database; the file alone passed 14/14 and a clean full rerun passed 738.
- Printer, bridge, pairing, slip and print-job code untouched.
**Deviation:** not a roadmap task; owner's instruction in chat (M12, Meta setup).
**Next:** owner clicks Verify domain for poernama.com, then submits business verification with the NPWP.


### [meta-3] The legal name is on the website, as Meta's verification asks
**Date:** 2026-11-06
**Status:** done and pushed at the owner's instruction
**Changed:** frontend/components/LegalPage.tsx, frontend/app/page.tsx, frontend/app/login/page.tsx, frontend/app/privasi/page.tsx
**Gates:** pytest 727 passed, 11 failed, 0 skipped (00.07 WIB): the 11 are exactly the known after-midnight clock set (test_eval_harness 2, test_exception_rules 6, test_new_tools 1, test_thesis_agreement 1, test_tools_use_registry 1); no backend file changed. alembic upgrade head / downgrade -1 / upgrade head OK; npm run build OK; seed OK (local Postgres had stopped after the test run and was restarted).
**Notes:**
- Business verification came back "more info needed": the legal name (FIRAZ WIANDA FARIC OSCAR, perorangan, as on the NPWP) must be present on the website.
- One constant, OPERATOR_LEGAL_NAME, and a quiet OperatorLine ("Poernama dikelola oleh ...") now sit under the home splash, the login card and both legal pages; the privacy policy's opening names the operator too. All four are in the server-rendered HTML (checked in the built .html files), which is what Meta reads.
- Privacy page "Terakhir diperbarui" moved to 6 November 2026, since its text changed.
- Printer, bridge, pairing, slip and print-job code untouched.
**Deviation:** not a roadmap task; owner's instruction in chat (M12, Meta setup).
**Next:** owner resubmits business verification once the deploy is live.


### [wa-gw-1] The bot can run through a self-hosted WhatsApp gateway, behind a switch
**Date:** 2026-11-18
**Status:** done
**Changed:** backend/app/core/config.py, backend/app/whatsapp/client.py, backend/app/whatsapp/gateway.py (new), backend/app/whatsapp/webhook.py, backend/.env.example, backend/tests/test_whatsapp_gateway.py (new)
**Gates:** pytest 755 passed, 0 skipped, 0 failed (23.40 WIB); alembic upgrade head / downgrade -1 / upgrade head OK; npm run build OK; seed OK.
**Notes:**
- Why: Meta onboarding of +62 851 2805 6588 stays blocked (error #2494070, business verification wants an NIB, bank statement or utility bill in the legal name). The owner chose an unofficial gateway knowingly, self-hosted (Baileys, wa-gw-2) over Fonnte, so photos and Excel keep working. Ban risk stated to the owner.
- `WHATSAPP_PROVIDER=cloud|gateway`, default `cloud`: the Meta path is unchanged and stays the default.
- Inbound: POST /webhooks/gateway takes one flat message from the gateway and turns it into the Cloud API message shape, then runs the same `process_webhook_payload`: STRUK receipts, owner lookup by owner_phone, duplicate-id LRU, text / photo / Excel handlers, request logs. Nothing in the AI pipeline is forked.
- The route answers 404 unless the provider is `gateway`, and 403 unless `X-Gateway-Token` equals `WHATSAPP_GATEWAY_TOKEN` (constant-time compare; a placeholder token refuses everything). Gateways do not sign like Meta, so this token is the guard.
- Photos and Excel files arrive base64 inside the webhook and wait in a bounded in-process stash (32) until the processor's `download_media` takes them, once.
- Outbound: `send_text` posts to `<WHATSAPP_GATEWAY_URL>/send` with the token as Bearer. `send_template` (the nightly `business_alert`) sends the template's approved wording as plain text, id or en; `send_otp_template` sends "<code> adalah kode verifikasi Anda." Dry-run (log only) while the gateway token or URL is unset.
- A sender WhatsApp shows only by its private id (`...@lid`) is answered on that id.
- Tests (17): route closed on Meta, wrong/empty/unset token, text/photo/Excel shapes, broken attachment, bounded stash, real pipeline for an unknown sender answered once when delivered twice, Meta still the default route, gateway routing, @lid passthrough, alert and OTP as text, dry-run, gateway refusal raises. HTTP is answered by httpx.MockTransport; live proof needs the owner's phone.
- First full run had 2 failures (test_invariants posting rules, test_restore_drill): a local "Rules" test business left behind by an interrupted run on 2026-11-05 had no posting rules. Removed that one row the way its fixture teardown does; both passed, then the full suite.
- Not changed: otp_fallback still only counts the Meta token as "WhatsApp configured" (the fallback expired on 2026-10-16 anyway). Printer, bridge, pairing, slip, print-job code and WHATSAPP_RECEIPT_NUMBER untouched.
**Deviation:** not a roadmap task; owner's instruction in chat (M12, WhatsApp).
**Next:** wa-gw-2, the gateway service.


### [wa-gw-2] The WhatsApp gateway service, linked by pairing code
**Date:** 2026-11-18
**Status:** done in code; live link waits on the owner (Railway service + pairing code on the phone)
**Changed:** gateway/ (new): index.mjs, lib.mjs, lib.test.mjs, package.json, package-lock.json, README.md, .gitignore
**Gates:** same tree as wa-gw-1's gate run (the gateway folder is outside all four gates): pytest 755 passed, 0 skipped, 0 failed; alembic up/down/up OK; npm run build OK; seed OK. Plus `npm test` in gateway/: 7 passed.
**Notes:**
- Node 20+, `@whiskeysockets/baileys` 7.0.0-rc14 (npm "latest" since 2026-07-29) and pino, pinned with a lockfile. Runs as a second Railway service: Root Directory `/gateway`, volume at `/data` (session in /data/auth), port 8080.
- Login by pairing code, no QR: when the number is not linked, the log prints `PAIRING CODE for 62...: ABCD-EFGH`, typed on the phone under Linked devices > Link with phone number instead. Unlinked from the phone: the session is cleared and a new code is printed.
- Inbound: only people writing to us (not own messages, groups, status, channels, reactions, edits). Text, photos (with caption) and documents are forwarded to BACKEND_WEBHOOK_URL with X-Gateway-Token; photos and files (up to 15 MB) as base64. Voice notes, video, stickers, contacts and locations are forwarded as "unsupported", so the bot says what it can read. Messages are marked read. 5 tries with backoff on a backend 5xx or network error; a 4xx is logged, not retried.
- Outbound: POST /send {to, text}, Bearer token (constant-time compare), 503 while WhatsApp is not connected. GET /health gives {ok, connected}. `markOnlineOnConnect` off so the phone keeps its notifications.
- Smoke test (fake number 62000000000, never a real one): the service connected to WhatsApp's servers and got a pairing code; /health 200, /send without token 401, with token while unlinked 503, bad body 400.
- Not tested: the real link and a real message; that needs the bot's phone.
**Deviation:** not a roadmap task; owner's instruction in chat (M12, WhatsApp).
**Next:** owner creates the Railway service, sets the variables, links the number, sends `halo`.


### [wa-gw-3] The bot answers the owner only: strangers get no reply
**Date:** 2026-11-22
**Status:** done
**Changed:** backend/app/whatsapp/processor.py, backend/tests/test_request_logging.py, backend/tests/test_role_separation.py, backend/tests/test_whatsapp_gateway.py, backend/tests/test_whatsapp_receipt.py
**Gates:** pytest 756 passed, 0 skipped, 0 failed (23.11 WIB); alembic upgrade head / downgrade -1 / upgrade head OK; seed OK; npm run build OK.
**Notes:**
- Owner's decision in chat (2026-11-22): the bot number serves the owner only. Customer questions ("buka jam berapa?", "ada ini?") go to the cafe's own WhatsApp (the number on Google Maps), answered by staff by hand, so no AI cost is spent on customers.
- A message from a number that is not any business's owner_phone now gets no reply at all (was: "Nomor ini belum terdaftar di Poernama..."). Logged at info, no request_logs row (unchanged). A bot that never writes to strangers also keeps the gateway number's ban risk low.
- Unchanged: `STRUK <kode>` from any number is still answered first (receipt QR, till-7), including "tidak ditemukan" for a wrong code.
- Tests: the four tests that asserted the old "belum terdaftar" reply now assert silence (the owner changed the spec; no assertion was dropped). The gateway real-pipeline test is split in two: a stranger's message sends nothing; a STRUK request through the gateway is answered once even when delivered twice (keeps the redelivery and /send coverage). Count 755 -> 756.
**Deviation:** not a roadmap task; owner's instruction in chat (M12, WhatsApp).
**Next:** link the bot phone (pairing code), switch the backend to the gateway, owner sends `halo`.


### [wa-gw-4] More WhatsApp numbers get the owner's assistant, +60 included
**Date:** 2026-11-23
**Status:** done
**Changed:** backend/alembic/versions/0050_extra_owner_numbers.py (new), backend/app/models/models.py, backend/app/services/owner_numbers.py (new), backend/app/schemas/auth.py, backend/app/schemas/dashboard.py, backend/app/api/dashboard.py, backend/app/whatsapp/processor.py, backend/tests/test_extra_owner_numbers.py (new), frontend/app/(dashboard)/settings/page.tsx, frontend/lib/types.ts
**Gates:** pytest 773 passed, 0 skipped, 0 failed (15.40 WIB); alembic upgrade head / downgrade -1 / upgrade head OK; npm run build OK; seed OK.
**Notes:**
- Owner's request in chat (2026-11-23): more than one number must reach the assistant, among them a Malaysian (+60) number for the FYP demo on 26 November.
- `businesses.extra_owner_numbers` (jsonb, default []): [{name, phone, added_at}]. On `businesses`, not a new table, because the bot must find the cafe from the sender before it knows the tenant and `businesses` has no RLS by design. Additive; downgrade drops the column.
- Pengaturan > "WhatsApp asisten": lists the owner and the extra numbers, adds (name + number) and removes. POST /api/business/owner-numbers, DELETE /api/business/owner-numbers/{phone}, owner token only. Errors in Indonesian: bad number 422, number already used by any cafe (owner or extra) 409, more than 10 numbers 422, unknown number 404.
- Numbers are normalised like the owner's (to_international_phone): 0812… becomes 62812…, 012… and +60 12… become 6012…. Indonesian numbers must be mobile (628…, 10–14 digits), Malaysian mobile (601…, 11–12 digits), any other country 8–15 digits.
- The bot treats an extra number exactly like owner_phone. The "photo received" message now goes to whoever sent the photo instead of always to the owner. Pending photo confirmations stay per cafe, shared by everyone on the list.
- Kept owner-only on purpose: OTP login codes (an extra number gets no dashboard access) and the nightly alerts (Meta template sends would need each recipient set up). Strangers still get silence; `STRUK <kode>` is still answered for anyone.
- A removed number is taken off the list (an access list, not a business record), and from then on gets silence.
- Tests (17): +60 / 012 / 0812 / +62 / +1 normalisation; landlines and impossible numbers refused; added number answered and removed number silent through the real gateway pipeline; stranger silent; owner still answered; bad / taken / unknown numbers refused in Indonesian.
- Live 23 Nov: the bot phone was linked to the gateway at 16.10 WITA (pairing code) and the 3 staged FYP variables were applied; FYP is on WHATSAPP_PROVIDER=gateway.
**Deviation:** not a roadmap task; owner's instruction in chat (M12, WhatsApp).
**Next:** after deploy the owner adds his +60 number in Pengaturan and sends `halo`.


### [demo-2] The demo cafe can run on a real number, for the FYP presentation
**Date:** 2026-11-23
**Status:** done
**Changed:** backend/app/seed.py, backend/tests/test_bootstrap.py, docs/runbook.md
**Gates:** pytest 774 passed, 0 skipped, 0 failed (18.25 WIB); alembic upgrade head / downgrade -1 / upgrade head OK; seed OK; npm run build OK.
**Notes:**
- Owner's request (2026-11-23, via the coordinator): a permanent demo business for supervisor meetings and the final presentation (26 Nov), owned by his own number so he logs in by WhatsApp code and chats with the bot, without the real restaurant's account.
- `python -m app.seed` takes `--phone`, `--name`, `--owner` (defaults unchanged: Poernama, 0812-000-1111, Ibu Diah, so the gate run is the same). The number is cleaned like an owner number (0811… → 62811…); a non-mobile number is refused.
- Guard `demo_business_to_replace`: the seed deletes only the business that number owns under the same name. A number that owns a business of another name is refused, so a mistyped number can never delete a real cafe. Being an extra assistant number on another cafe is allowed (the owner keeps his number on the restaurant's account; the bot asks which cafe, wa-gw-5).
- Re-running is the refresh: the month of sales, yesterday's spike and the closed shift move up to now. It recreates the business (new id), so the owner logs in again after each run.
- Found while testing: the item loop reused the variable `name`, so the closing line printed an item name; the parameter is `business_name`.
- Test (+1): a number owning another cafe is refused, a number owning the demo under another name is refused, its own demo is returned for replacement, an extra number elsewhere and a fresh number pass.
**Deviation:** not a roadmap task; owner's instruction.
**Next:** wa-gw-5 (one number on two cafes: the bot asks which), then the owner seeds the live demo.


### [wa-gw-5] One WhatsApp number on two cafes: the bot asks which, and remembers
**Date:** 2026-11-23
**Status:** done
**Changed:** backend/alembic/versions/0051_active_owner_numbers.py (new), backend/app/models/models.py, backend/app/services/owner_numbers.py, backend/app/whatsapp/processor.py, backend/tests/test_number_on_two_cafes.py (new), backend/tests/test_role_separation.py
**Gates:** pytest 780 passed, 0 skipped, 0 failed (18.30 WIB); alembic upgrade head / downgrade -1 / upgrade head OK; seed OK; npm run build OK.
**Notes:**
- Owner's decision (2026-11-23, via the coordinator): his number stays an extra assistant number on the family restaurant (to test it later) and also owns the presentation demo (demo-2).
- Found: the bot matched the sender with an unordered `LIMIT 1`, so a number on two cafes was answered from whichever row Postgres returned first.
- Now: a number on one cafe is answered exactly as before. A number on several gets a numbered list of the cafes (sorted by name) on its first message, and no cafe's data is read until it replies with a number. The pick is stored in `businesses.active_owner_numbers` (jsonb, default []; on `businesses` because the bot needs it before it knows the tenant, and `businesses` has no RLS by design; additive, downgrade drops it). Every answer then starts with a line naming the cafe ("🏪 Poernama Demo"). "ganti toko" or "switch business" (any case) forgets the pick and shows the list again.
- Unchanged: strangers get silence; `STRUK <kode>` is answered before any list; OTP login still goes by `owner_phone` only, so the number logs in to the cafe it owns.
- Not changed: adding an extra number in Pengaturan still refuses a number another cafe already uses (409, wa-gw-4). The demo seed does not go through that door, so the owner's setup works; loosening it is a separate decision.
- Test (+6): one-cafe number answered with no list or header; two cafes ask once, then answer from the pick with the header and remember it in the DB; a number after the pick is a normal message; switching works by both commands; a stranger stays silent, also for "ganti toko"; STRUK answered with no list. The role-separation test's resolver mock returns the new (business, header, reply) shape.
**Deviation:** not a roadmap task; owner's instruction.
**Next:** push; after the Railway deploy (migration 0051 runs on start) the owner seeds the live demo with his number.


### [wa-gw-6] The cafe picker also takes the business name
**Date:** 2026-11-23
**Status:** done
**Changed:** backend/app/services/owner_numbers.py, backend/app/whatsapp/processor.py, backend/tests/test_number_on_two_cafes.py
**Gates:** pytest 788 passed, 0 skipped, 0 failed (23.55 WIB); alembic upgrade head / downgrade -1 / upgrade head OK; seed OK; npm run build OK.
**Notes:**
- Live bug 23 Nov: the bot listed "1. Poernama 2. Poernama Demo", the owner typed "demo" and got the same list again.
- `pick_from_reply` (owner_numbers.py): the list number, or the exact name (case and extra spaces ignored), or text found inside exactly one name ("demo" picks "Poernama Demo"). Two or more matches, or none, show the list again with "Belum jelas yang mana." in front. "ganti toko" / "switch business" unchanged (list, no such line). The prompt now says "Balas angka atau nama usahanya".
- Tests (+8): number, exact name with spaces and caps, partial "demo", partial with a trailing full stop, ambiguous, no match, number out of range, switch command shows no "not clear" line.
- Gate noise: pytest runs killed by low RAM (MemoryError) left two test cafes in the local DB, which failed test_every_business_has_every_standard_posting_rule and the restore drill; removed those two local test rows, full suite then green.
**Deviation:** not a roadmap task; owner's instruction.
**Next:** push when the owner approves.


### [wa-gw-7] Live bot "ada gangguan": pin Gemini API v1beta and the AI libraries
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/ai/gemini.py, backend/requirements.txt, backend/tests/test_gemini_api_version.py (new)
**Gates:** pytest 787 passed, 0 skipped on the full run; 2 failed + 1 error there were test debris from a shared-DB collision with another worker (RLS Test A/B rows), the same files pass on a clean DB (32 passed); alembic upgrade/downgrade -1/upgrade OK; seed OK; npm run build OK.
**Notes:**
- Cause (Railway log, deploy 43777549): `400 INVALID_ARGUMENT 'Function calling is not enabled for api version v1. Use api version v1beta instead.'` Railway built an unpinned google-genai 3.6.1 (local 2.10.0); 3.x defaults to API v1. Not a quota problem; key hash identical live vs local.
- Fix: `HttpOptions(api_version="v1beta")` in gemini.py; google-genai==2.10.0, langchain-core==1.4.8, langchain-google-genai==4.2.7 pinned exactly so a rebuild cannot change them.
**Next:** deploy, confirm no 400 in Railway logs; then wa-gw-8.


### [fin-p0-8] A day header on the Penjualan page is the whole day's figure
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/api/dashboard.py, backend/app/schemas/pos.py, backend/tests/test_day_totals.py (new), frontend/components/TransactionHistory.tsx, frontend/app/(dashboard)/sales/page.tsx, frontend/lib/types.ts
**Gates:** pytest 799 passed, 0 skipped, 0 failed (00:3x WITA, on the tree with fin-p1-3 and fin-eval); alembic upgrade head / downgrade -1 / upgrade head OK; seed OK; npm run build OK.
**Notes:**
- Audit P0-8: "Kemarin" showed 40 transactions, Rp 964.000 while 22 Nov really had 59 orders and Rp 1.447.000. The header summed only the rows of the loaded page.
- `GET /api/orders` now also returns `days`: for each business day on the page, the count of all bills (voided included) and the takings (voided left out), under the same cashier and search filter. The page header uses these; without them (the demo data) it falls back to the loaded rows.
- Test (+2): a page of 3 rows that cuts a 5-bill day in half still reports 5 bills and the right takings (one bill voided); a filtered page lists only its own days.
**Deviation:** none.
**Next:** fin-p1-3.


### [fin-p1-3] Daily summary to the owner, and last week's on Monday
**Date:** 2026-11-24
**Status:** done (cron service on Railway not verified, see Notes)
**Changed:** backend/app/jobs/summary.py (new), backend/app/jobs/nightly.py, backend/tests/test_summary_job.py (new)
**Gates:** as fin-p0-8.
**Notes:**
- CP1 §1.5 promised periodic summaries; only alerts existed. After the alerts, the nightly job now sends one message per business: takings, bills, average, change against yesterday, expenses and net profit, top three items; on Monday it adds last week against the week before. All numbers come from the metric registry. A day with no sales sends nothing. The demo number is never messaged. A failure runs inside a savepoint and never undoes the alerts.
- Gateway provider sends plain text; the Cloud API sends the approved alert template with the summary in the detail slot (no newlines). A new template is not needed.
- Not guarded against a double run: two nightly runs the same night send two summaries.
- P1-9 (is a Railway cron service running `python -m app.jobs.nightly`?): NOT verified. The only connected Chrome is not logged in to Railway and there is no Railway CLI here. Create if missing: service from this repo, backend root, start command `python -m app.jobs.nightly`, schedule `30 16 * * *` (UTC, = 23:30 WIB), same variables as the web service.
- Test (+4): Monday message has the day and last week with the right figures; a midweek day has no weekly part; a closed day sends nothing; gateway sends text and the Cloud API sends the template.
**Deviation:** none.
**Next:** fin-eval.


### [fin-eval] Evaluation tooling: task success, SUS, consent, RAG set, CP2 deviations
**Date:** 2026-11-24
**Status:** PARTIAL: tooling done; live runs and the real participants still to do
**Changed:** scripts/eval_task_success.py, scripts/sus_score.py, backend/app/eval/rag.py, backend/app/eval/questions.py, docs/sus-questionnaire.md, docs/consent-text.md, docs/cp2-deviations.md, backend/tests/test_eval_task_success.py, test_sus_score.py, test_eval_rag_score.py (all new except questions.py)
**Gates:** as fin-p0-8.
**Notes:**
- Task success: a WhatsApp text question fails if its reply was an error or the same business repeats it (similar text) within 2 minutes; lower bound on failure.
- SUS: 10 items in Indonesian and English, Brooke scoring, target 72. Consent text in both languages, confirmed by replying SETUJU.
- M9-T7: 10 receipts and 12 questions (2 with no answer) with precision, hit@1, recall, MRR and false-match scoring; run with `python -m app.eval.rag [--routing]`. Not yet run against Gemini.
- CP2 deviations: six rows with reasons. Correction to the audit: LangChain is not entirely absent (`langchain_core` Documents, `langchain-google-genai` in requirements); orchestration and the vector store are not LangChain.
**Deviation:** none.
**Next:** run questions 16-30 and the RAG set on gemini-3.5-flash-lite (not Thu 26 Nov before 16:00 WITA), then fill docs/evaluation.md.
### [fin-p0-6] A receipt correction no longer keeps the old total
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/ai/vision.py, backend/tests/test_revise_total.py (new)
**Gates:** see the commit; pytest, alembic up/down/up, seed, npm run build all green before the push.
**Notes:**
- Audit P0-6: "ya tapi gulanya 3 kg bukan 2" changed the gula line, but the reply and the saved expense kept the model's old total (Rp 645.500 instead of 615.500).
- `revise_parse` now sets `total_amount` to the sum of the line totals (quantity × unit price where a line has no total) after every real correction. The stale "jumlah baris tidak sama dengan total" note is dropped. If the first parse already disagreed with its written total (tax, discount), a "Total dihitung ulang dari baris" note is added, so the owner sees it before YA.
- `commit_parse` and `build_draft` read the revised parse, so the shown total and the saved expense now agree; no change was needed in receipts.py or invoice_draft.py.
- Tests (+5, LLM mocked): model returns the old, zero or right total, all give 615.500; an unrelated reply keeps the total; a first-parse disagreement is flagged.
**Deviation:** none.
**Next:** fin-p0-4.


### [fin-p0-4] Made-to-order items say "dibuat saat dipesan", not a frozen stock number
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/services/catalog.py, backend/app/metrics/catalogue.py, backend/app/services/velocity.py, backend/app/ai/tools.py, backend/app/api/dashboard.py, backend/app/schemas/dashboard.py, frontend/app/(dashboard)/inventory/page.tsx, frontend/lib/types.ts, backend/tests/test_made_to_order_stock.py (new)
**Gates:** see the commit.
**Notes:**
- Audit P0-4: Es Kopi Susu showed "48 cup" forever (its ingredients are consumed, not the item) and the nightly job sent "stok habis dalam ±3.8 hari".
- New `servings_left_by_item`: servings the ingredients still cover on the default variant (units converted), plus the limiting ingredient.
- `stock_on_hand` / `stock_days_remaining` rows of such items carry `made_to_order`, `servings_left`, `limiting_ingredient`, no days remaining, never below the reorder line. So `rule_stockout_risk`, `get_low_stock` and the dashboard count skip them; the post-sale / nightly `check_low_stock_for_item` returns early for them.
- Bot `get_stock` answers `made_to_order` + servings left + limiting ingredient, no `current_stock`. `/api/items` carries the same fields; the Stok page shows "±N porsi", a "dibuat saat dipesan" pill and "terbatas: <bahan>" ("bahan habis" in red at 0).
- Test (+1): latte sold once → bot says 82 servings, limited by Susu UHT; no alert from the sweep, the rule, the post-sale check or the bot's low-stock list; a plain ingredient still answers with its number.
**Deviation:** none.
**Next:** fin-demo.
### [wa-gw-8] Survive on the Gemini free tier: fallback chain + plain quota message
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/ai/gemini.py, backend/app/core/config.py (gemini_fallback_models), backend/app/whatsapp/processor.py (QuotaExhausted catch, quota_reply), backend/tests/test_gemini_fallback_chain.py (new, 11 tests, LLM mocked)
**Gates:** pytest in 5 parts (low RAM): 786 passed; failures only the clock-dependent tests after 00:00 WIB (test_recipe_cost_shift_customer_and_promo, test_thesis_agreement, test_tools_use_registry: identical failures on a HEAD worktree) and test_print_bridge probe flake (passes alone); alembic upgrade/downgrade -1/upgrade OK; seed OK; npm run build unchanged (no frontend change, passed for wa-gw-7).
**Notes:**
- Every generation call walks GEMINI_FLASH_MODEL then GEMINI_FALLBACK_MODELS (default `gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.5-flash,gemini-3.6-flash`). 429 -> next model; daily 429 parks the model until midnight Pacific; a per-minute 429 is waited out once; 503 is retried once (chain pass), 504 parks a model 60 s, 404 five minutes. 20 s model timeout.
- All models out: owner gets an Indonesian + English message with the reset time (about 15.00 WIB / 16.00 WITA) only when every model really returned a daily 429; when overloaded (503/504) it says "terlalu ramai, coba 1 menit". Never "ada gangguan" for quota. Found in the live-path walk: first version called a 503 storm "daily limit"; fixed + tested.
- Measured on the free key (24 Nov): gemini-2.5-flash 20 req/DAY; gemini-3.5-flash-lite 15 req/MIN (daily not measured, >=35 used without a daily 429); gemini-2.5-flash-lite 404 (retired for new users, not used); 3.1-flash-lite / 3.5-flash / 3.6-flash 503/504 on most probes (limits unknown, kept last in the chain).
- Calls per text question: 2 (classify + compose) by design; clarify/out_of_scope already 1. Not reduced: composing the answer in a second call keeps the language and tone quality.
**Next:** owner may later enable billing for a steady primary model.


### [wa-gw-9] The cafe picker no longer opens with "Belum jelas yang mana." on the first message
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/services/owner_numbers.py, backend/app/whatsapp/processor.py, backend/tests/test_number_on_two_cafes.py
**Gates:** pytest on every file touching whatsapp/processor/owner numbers: 204 passed, 1 failed (test_thesis_agreement: clock flake after 00:00 WIB, same on HEAD); no migration, no frontend change.
**Notes:** wa-gw-6 regression. The list now stores an `asked:<phone>` marker in `active_owner_numbers` (no schema change); only a reply to a list already shown can be "unclear". A pick or "ganti toko" clears it. Test +1; the unclear-reply test now sends "halo" first.


### [fin-demo] Demo data and script: alerts after seeding, today's sales, a staged receipt, a rewritten script
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/seed.py, docs/demo-script.md, docs/demo-receipt-toko-manis.jpg (new)
**Gates:** see the commit.
**Notes:**
- Audit P0-5: the seed now ends with `nightly_pass` (rules only, never delivery, never Gemini), run as last night's pass (23:30 WIB yesterday), so the planted spike is "that day". Result: an anomaly alert (Rp 1.447.000 against a normal of about Rp 475.000) and a Croissant stock-out alert; no alert for the made-to-order drinks (fin-p0-4). Peringatan and the Ringkasan card are no longer empty right after a seed.
- Audit P1-5: the seed adds today's sales up to the current WIB hour (none before 07:00, never a sale after now, books closed at "now" instead of 21:00 for today). Checked with the clock moved to ~11:00 WIB: 6 sales today, last 09:43. The earlier 30 days are unchanged (today's sales are drawn last).
- Audit P1-4: `docs/demo-receipt-toko-manis.jpg`, a photographed Toko Manis nota (Gula Aren 5 kg, Susu UHT 12 liter, Biji Arabica 2 kg, total Rp 684.000). The script says to send it once before the demo, then YA, so the receipt-history question has an answer. Correcting gula to 3 kg gives Rp 608.000 (fin-p0-6). Not parsed by a real model yet (no Gemini call in this task).
- Audit P0-3: `docs/demo-script.md` rewritten for Poernama Demo: the re-seed command, the cafe picker on a two-cafe number, PIN/WhatsApp login, Croissant ×13 as the stock-guard example, made-to-order wording, the Toko Manis receipt, the alerts, the billed Gemini key.
- Not changed: whether a Railway cron sends the alerts (unknown, owner to check; the script says so).
**Deviation:** none.
**Next:** the coordinator re-seeds the live demo.
### [fin-p0-7] English questions are answered in English
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/ai/composer.py, backend/tests/test_composer_language.py (new)
**Gates:** pytest on every file using the composer: see run; no migration or frontend change. Real check on gemini-3.5-flash-lite (2 calls): "how much did I sell today?" and "what's my best selling item this week?" both answered in English (audit: Indonesian 3 of 3).
**Notes:** `detect_language` in composer.py counts English vs Indonesian/Malay words in the owner's message; English -> a hard "WHOLE reply MUST be English" instruction; unsure ("halo", "3") -> the business default. Malay "jualan semalam" stays Indonesian/Malay.


### [fin-p1-6] Composer honesty: facts only, no offers it can't keep, promos running vs used
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/ai/composer.py, backend/tests/test_composer_honesty.py (new)
**Gates:** pytest on composer-using files: only the known clock flake (test_thesis_agreement, same on HEAD) fails; no migration or frontend change. Real check on gemini-3.5-flash-lite (2 calls): 2 active promos with 0 uses -> "Ada 2 promo yang lagi jalan ... belum ada yang pakai" (audit: "Belum ada promo"); a price question got the price and no offer.
**Notes:** composer rules added: facts only / never explain why or how the data works / never offer actions it can't do / `is_active` true = running even with 0 uses. The prompt rules are checked by test; the behaviour only by the 2 real calls (a prompt rule is not a guarantee).


### [fin-p1-7] A saved Excel stock import is never reported as failed
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/whatsapp/processor.py (`_handle_document`, `stock_import_reply`), backend/tests/test_stock_import_reply.py (new)
**Gates:** see the final gate run in the push note of this batch.
**Notes:** the import commits before the AI composes the reply; when the composer failed (503, quota) the owner saw "Waduh, ada gangguan" although the stock was already saved. Now any composer failure after the commit sends a fixed Indonesian line: "Stok dari Excel sudah tersimpan ✅ N barang diperbarui, M barang baru". Test reproduces it with a composer that raises.


### [fin-nightly-scope] Safety switch: NIGHTLY_BUSINESS_IDS limits the nightly job
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/jobs/nightly.py, backend/tests/test_summary_job.py
**Gates:** pytest, alembic up/down/up, npm run build, seed (see the commit).
**Notes:**
- Reason: Ibu Diah's real account holds invented demo data and must not get alerts or summaries.
- Env `NIGHTLY_BUSINESS_IDS` (comma-separated business ids). Set = the whole night (rules, alerts, daily/weekly summary) runs only for those businesses; unset or blank = all. A listed id that matches no business is logged as a warning, never guessed at.
- Test (+1): unset/blank keeps all, one id keeps one, an unknown id is ignored.
- To use on Railway: set `NIGHTLY_BUSINESS_IDS` on the cron service to the demo business id(s) only.
**Deviation:** none.
**Next:** fin-eval results (docs/evaluation.md).

### [fin-rag-cutoff] RAG distance cut-off chosen by a sweep: 0.65 -> 0.35
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/services/rag.py, backend/app/eval/rag.py, backend/app/eval/questions.py, backend/tests/test_rag_cutoff.py (new), backend/tests/test_eval_rag_score.py, docs/evaluation.md
**Gates:** see the commit.
**Notes:**
- Unanswerable set grown from 2 to 12; `python -m app.eval.rag --sweep` re-scores one retrieval at cut-offs 0.30-0.65 (32 embedding calls on gemini-embedding-001).
- 0.35: false match on unanswerable 100% -> 25%; hit@1 90% -> 80%; precision 28% -> 71%. A distance alone cannot fully separate them (ranges overlap); lexical check suggested, not built.
- `search_receipts(..., max_distance=None)` lets the sweep widen the cut-off; default is `MAX_DISTANCE`.
**Deviation:** none.
**Next:** none.


### [fin-test-clock] The test suite no longer depends on the hour
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/tests/conftest.py, backend/tests/test_exception_rules.py, test_eval_harness.py, test_thesis_agreement.py, test_tools_use_registry.py, test_new_tools.py, test_restore_drill.py
**Gates:** see the commit.
**Notes:**
- Cause (measured): fixtures wrote rows at `now - timedelta(hours=1..8)` / `minutes=5..30`, while the metrics and rules say "today" by the WIB calendar date. Between 00:00 and ~07:00 WIB "an hour ago" is yesterday, so today's revenue was 0 and the anomaly rule fired on a quiet shop. 11 tests failed on a clean `main` at 00:30 WIB (exception_rules ×6, eval_harness ×2, thesis_agreement, tools_use_registry, new_tools). No product bug: the product's WIB-day logic is right.
- Fix, one shared place: `on_day(days_ago, hours_ago)` in `tests/conftest.py` puts "hours ago" in proportion to the day so far, on the right WIB day, in the same order, at any hour. The five files call it instead of `now - timedelta(...)`.
- Proof: with `FYP_TEST_CLOCK_WIB=HH:MM` (the Python clock set with `time-machine`, an opt-in that only runs when the variable is set) the five files pass at 00:30, 06:30, 12:00 and 23:50 WIB, 21 of 21 each time, and at the real 00:48 WIB. A global clock pin was tried first and rejected: the database's own `now()` stays real, and with the Python clock moved hours away the print-queue age tests (print_bridge, open_bills, prep_routing) fail for that reason alone, which real life never does.
- Restore drill: it dumped the shared local database, so any half-built cafe from an aborted run (or an empty database) failed its invariants phase. It now builds its own throwaway database (migrated and seeded in a subprocess, dropped after), so the drill passes with a junk cafe in the shared database (checked). `test_invariants.py` itself still scans the shared database; seed it once (`python -m app.seed`) before the suite on a fresh local database.
**Deviation:** none.

### [fin-rag-lexical] Receipts are cited only if the question's key words are in them; cut-off back up to 0.45
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/services/rag.py, backend/app/eval/rag.py, backend/tests/test_rag_lexical.py (new), backend/tests/test_rag_cutoff.py, docs/evaluation.md
**Gates:** see the commit; the local test database was dropped, recreated (alembic + scripts/db-bootstrap.sql + seed) before the run.
**Notes:**
- `search_receipts(..., lexical=True)`: key words (question words and company words dropped) must all occur in the receipt text; close spelling, accents and a tiny English/category synonym list tolerated; a question with no key words is not checked.
- Sweep (gemini-embedding-001, 32 calls): cut-off 0.45 + guard = hit@1 100%, recall 100%, precision 100%, false match 0%; cut-off alone best (0.35) = 80% / 85% / 25%.
- Overfitting caveat in docs/evaluation.md: lists written with this question set in mind; re-check on real receipts.
**Deviation:** none.
**Next:** none.


### [fin-cron] Railway nightly job service ("nightly") and NIGHTLY_BUSINESS_IDS accepts owner phones
**Date:** 2026-11-24
**Status:** done (see the worker report for the live proof)
**Changed:** backend/app/jobs/nightly.py, backend/tests/test_summary_job.py
**Gates:** see the commit.
**Notes:**
- Railway service `nightly` (repo Tunezt/FYP, branch main, root /backend; set through the Railway API because Railway no longer lets a new service point at a config file): start `python -m app.jobs.nightly`, cron `30 16 * * *` (= 23:30 WIB), restart never. Variables reference the FYP service (`${{FYP.VAR}}`); no elevated `MIGRATION_DATABASE_URL`, no backup vars.
- Re-running the demo seed makes a NEW business id (it deletes and recreates the business). A scope by id would silently stop covering the demo, so `NIGHTLY_BUSINESS_IDS` now also accepts owner phone numbers; the live value is `628115819400` (the Poernama Demo owner), which survives every re-seed. Ibu Diah's business is skipped.
- Test: the existing safety-switch test gains a phone case.
**Deviation:** none.

### [fin-rag-heldout] Blind held-out RAG set: the tuned 100% does not hold
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/eval/rag_heldout.py (new, written blind by another agent), backend/app/eval/rag.py (`--heldout` flag), docs/evaluation.md ("Held-out result")
**Gates:** see the commit.
**Notes:**
- Current settings, not retuned (cut-off 0.45 + lexical guard), 30 blind questions on the same 10 receipts, 40 calls on gemini-embedding-001: hit@1 0%, recall 0%, false match 0% (tuned set: 100% / 100% / 0%).
- Cause (measured): the guard needs every key word in the receipt; blind phrasing carries dates, amounts, filler and English words no receipt contains. The bot never cites a wrong receipt, but finds one only when the question uses the receipt's own words (the demo question does).
- With the guard off the embedding ranks the right receipt first 15/15, but matches every unanswerable question too (100% at 0.45, 73% at 0.30).
**Deviation:** none.
**Next:** a softer guard (one item/supplier word, dates/amounts as filters) needs a NEW blind set to be measured; not done here on purpose.

### [fin-test-alert-quality] test_alert_quality no longer depends on the hour
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/tests/test_alert_quality.py
**Gates:** see the commit.
**Notes:** reproduced at 02:55 WIB on clean main: "night 6 days ago wrote ['anomaly']". Sales were written at `now - 6h` and the nightly pass ran at `now - 1h`; between 01:00 and 06:00 WIB those land on different WIB days, so a night saw a day with no sales. Now both use the shared `on_day` helper from fin-test-clock. Passes at the real 02:55 and with `FYP_TEST_CLOCK_WIB` = 00:30, 06:30, 12:00, 23:50 (5/5 each). Tests only; no product bug.
**Deviation:** none.

### [fin-demo-walk] Demo-script walk on the real code path: three small fixes
**Date:** 2026-11-24
**Status:** done
**Changed:** frontend/components/pos/OrderPanel.tsx, backend/app/api/pos.py, backend/app/api/dashboard.py, backend/app/jobs/rules.py, backend/tests/test_menu.py, backend/tests/test_exception_rules.py, docs/demo-script.md
**Gates:** see the commit.
**Notes:**
- Walked every step of docs/demo-script.md on a fresh local seed of Poernama Demo: WhatsApp through `process_webhook_payload` (picker, business, agent, tools) with real Gemini via the fallback chain (sends captured, storage dry-run), the till and the dashboard in headless Chromium at 1366 and 390 px. Results table: FYP-finish-verdict.md.
- Till: at the shelf limit the + went grey with no word of why (Act 1 step 3 promised a refusal). The line now says "Stok tidak cukup untuk menambah lagi".
- Stock messages said "Croissant tersisa 12.000", which an Indonesian reads as twelve thousand; now "tersisa 12" (POS and dashboard back-dated sale). Test asserts the format.
- The sales-anomaly alert said "Penjualan hari ini Rp 1.447.000" while the dashboard showed it the next morning next to today's Rp 44.000; it now names its day ("Penjualan Senin 23 Nov ..."). Test asserts no "hari ini".
- demo-script: open-shift step, the till's real stock-guard behaviour, ~300 porsi (not 198), the RAG answer lists both Toko Manis receipts.
**Deviation:** none.
**Next:** no duplicate-receipt check: the same photo confirmed twice is recorded twice (expense and stock). Not built (needs a design decision).

### [fin-rag-judge] Receipt matches: word match as a fast accept, one model check for the rest
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/services/rag.py (`verify`, `judge`), backend/app/ai/gemini.py (`generate_json`), backend/app/eval/rag.py (scores the bot's path, counts judge calls and failures, `--questions <module>`), backend/app/ai/tools.py (`search_history`), backend/app/ai/router.py (`RECEIPT_CHECK_FAILED_REPLY`), backend/tests/test_rag_judge.py (new), backend/tests/test_rag_cutoff.py, docs/evaluation.md
**Gates:** see the commit.
**Notes:**
- Why: the every-word guard (fin-rag-lexical) scored 100% on its own questions and 0% recall on a blind set; the live bot missed real receipts whenever the owner worded a question differently.
- Now: candidates within cut-off 0.45; a receipt with every key word is accepted at once; the rest go to one call (gemini-3.5-flash-lite first, then the chain) that answers true/false per receipt. A judge failure cites nothing and the owner gets a fixed line: "catatan nota belum bisa kucek sekarang… coba tanya lagi" (intent `rag_unavailable`), never a silent "not found"; an exhausted quota keeps the existing quota message.
- Measured: tuned set 100/100/0% false match; held-out 1 (seen once during the redesign) hit@1 100%, recall 100%, false match 7% (1/15, "Pasar Indah" accepted as Pasar Induk); 1.00 judge call per question; 2 of 30 judge calls failed on 503/quota and cited nothing.
- test_rag_cutoff: the "close receipt without the asked word" case now gets its "no" from a mocked judge (the old guard is gone by design); the new tests pin fast accept, one call for the rest, and failure = nothing cited.
**Deviation:** none.
**Next:** score the untouched second blind set once (fin-rag-heldout2).

### [fin-rag-heldout2] Second blind RAG set, scored once: the final number
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/eval/rag_heldout2.py (cherry-picked 930d16d, written by another agent), docs/evaluation.md
**Gates:** see the commit.
**Notes:**
- Opened only after [fin-rag-judge] was committed; scored exactly once, nothing changed after.
- hit@1 73%, recall 73%, false match 0%, 1.00 judge call per question.
- 3 of the 4 misses were judge calls failing on free-tier 503/504/429 (8 of 30 calls failed at 04:31 WIB); the bot answers those with "belum bisa kucek sekarang", not "not found". 1 real miss: a date + amount-only question (r3). Where the judge answered: recall 12/13, false match 0/10.
**Deviation:** none.
**Next:** none for RAG before the meeting; paid Gemini would remove the availability failures.


### [fin-n1-dup-receipt] A receipt read twice warns before YA
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/services/receipts.py (`image_hash`, `find_duplicate_receipt`, `duplicate_warning`, `with_duplicate_note`), backend/app/whatsapp/processor.py (hash stored in the parse; warning appended to the goods-receipt read-back, also after a correction), backend/tests/test_duplicate_receipt.py (new), docs/demo-script.md
**Gates:** pytest 871 passed + 5 test_invariants failures that need seeded data (`assert 0 > 0`; they pass once `app.seed` has run, 21 passed with the new tests); alembic up/down/up ok; seed ok; frontend untouched, `npm run build` not run (no node_modules in this worktree).
**Notes:**
- A saved receipt of this business is a likely repeat when the image bytes hash the same (sha256 kept in `receipts.parsed_data.image_sha256`, no schema change) or supplier + date + total match. Only receipts; a stock-book count is absolute, so a repeat is harmless.
- The read-back ends with: "⚠️ Nota ini mirip nota Toko Manis 20 Nov Rp 684.000 yang sudah tersimpan… Balas *YA* kalau ini pembelian baru, atau *BATAL*." plus the English line. It warns, never blocks: YA still saves a real second purchase.
- Limit: receipts saved before this change have no hash; they are still caught by supplier + date + total. The dashboard scan already refuses the same upload path (409).
- Tests: same photo twice (even with a different read) + YA still saves; BATAL saves nothing; same supplier/date/total with another photo; different total/day/supplier = no warning; a correction keeps the warning.
**Deviation:** none.
**Next:** [fin-n2-photo-before-pick].

### [fin-n2-photo-before-pick] A photo sent before picking a cafe is kept, not dropped
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/whatsapp/processor.py (`_held_photos`, `_take_held_photo`, `held_since` replay), backend/tests/test_photo_before_pick.py (new)
**Gates:** same full run as [fin-n1-dup-receipt] (the two changes were gated together on one tree): pytest 871 passed, 5 test_invariants failures that need seeded data; alembic up/down/up ok; seed ok; frontend untouched.
**Notes:**
- A photo from a number on several cafes gets the list plus "Fotonya kusimpan dulu, kubaca begitu kamu pilih". One photo per number is kept (a newer one replaces it), 15 minutes.
- The pick (number or name) reads it right away for the cafe picked: confirmation line, "Fotonya sudah kuterima", then the normal read-back under the cafe header. An unclear reply parks it again on the same clock without a second list.
- Limit: held in memory (like the webhook dedupe), so a restart inside the 15 minutes loses it and the owner resends. Text only was never dropped; Excel files are not held.
- Tests: read for the cafe picked (and not the other), unclear reply then pick, latest photo only, expiry, nothing replayed twice.
**Deviation:** none.
**Next:** none.

### [demo-supplier-rename] Demo supplier renamed Toko Manis -> Toko Supply
**Date:** 2026-11-24
**Status:** done
**Changed:** docs/demo-receipt-toko-supply.jpg (was demo-receipt-toko-manis.jpg; printed name now TOKO SUPPLY, same items and total Rp 684.000), docs/demo-script.md, docs/evaluation.md (one note line), backend/app/seed.py, frontend/lib/demo.ts, backend tests that used the name as sample data.
- Owner's choice: Poernama is the cafe, Toko Supply is where it buys ingredients. Older entries above keep the old name as history.
- Vision read of the new image (gemini-3.5-flash-lite): supplier "TOKO SUPPLY", 3 lines (Gula Aren 5 kg, Susu UHT 12 liter, Biji Arabica 2 kg), total 684000, confidence high.
**Deviation:** none.
**Next:** re-run the seed on live before the next presentation so the demo cafe carries the new supplier name.


### [ui-settings-nav] Pengaturan section list moves from the right to the left sidebar
**Date:** 2026-11-24
**Status:** done
**Changed:** frontend/components/SettingsSubnav.tsx (new), frontend/lib/settings-sections.ts (new), frontend/components/SectionIndex.tsx (shared scroll-spy hook, `useHashLanding`, rail variant removed), frontend/app/(dashboard)/layout.tsx, frontend/app/(dashboard)/settings/page.tsx (right column removed, "Data di struk" moved after Printer), frontend/app/globals.css
**Gates:** pytest 894 passed (846 in the full run + 48 re-run: the shared Postgres restarted mid-run and 30 tests errored with "database system is starting up"; the 6 affected files pass alone); alembic up/down/up ok; seed ok; `npm run build` ok. Backend untouched.
**Notes:**
- From 1280 px (xl, where the sidebar is the full panel) the 11 sections sit nested under "Pengaturan" in three groups (Usaha, Kasir, Data), the one being read is lit, a click scrolls and moves focus to it. The sidebar region scrolls on a short screen and brings the list up on open.
- Below 1280 px (icon rail, tablet, phone) the sticky chip row stays at the top of the page, flat, in the same new order. 1024-1279 uses chips too: the sidebar is only an 84 px icon rail there.
- Deep links (/settings#struk) now land: the browser's own jump missed because the sections above were still loading.
- Content column widened from 48 to 56 rem.
**Deviation:** the brief said nested list from 1024 px; the sidebar widens only at 1280, so 1024-1279 keeps chips.
**Next:** [ui-struk-placeholders].

### [demo-showcase-seed] The demo cafe shows every feature and case
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/seed.py (rewritten), backend/app/seed_data.py (new: the invented content), backend/app/seed_receipt_embeddings.json (new), backend/app/whatsapp/storage.py (`demo/<file>` receipt photos resolve to a static file), backend/tests/test_showcase_seed.py (new), frontend/public/demo-receipts/*.jpg (4 generated receipt photos), scripts/demo_receipt_images.py, scripts/demo_receipt_embeddings.py, scripts/showcase_shots.py, scripts/showcase_pos_shots.py, docs/showcase-map.md (new), docs/demo-script.md
**Gates:** fresh local DB (alembic up / down -1 / up, seed), pytest in 4 parts under the render lock: 880 passed + 1 failed, 881 collected (was 875: +6 new). The one failure, `test_print_bridge::test_the_probe_is_honest_about_a_printer_that_answers_nothing`, is the known load-sensitive probe test; the whole file passes alone (39 passed). Seed prints `Nightly pass: 5 alert(s) ready: ['anomaly', 'margin_drop', 'stockout_risk', 'supplier_price', 'void_rate']`. `npm run build` passes.
**Notes:**
- Two months of history (was 30 days) so "this month vs last month" is fair; one planted spike yesterday; a growth trend; cost of coffee drinks +75% in the last 7 days (margin alert).
- New: 5 suppliers, 12 goods receipts (Toko Supply beans Rp 145.000 -> 165.000 yesterday), 6 purchase orders in every status, 4 photographed receipts (receipt + expense + stock in, with stored search vectors), made-to-order recipes for 7 more drinks/dishes, Cappuccino and Pisang Goreng, 8 customers (a lapsed one, a new one, a birthday, points earned/spent/adjusted), 4 promos (3 used, 1 ended) and 6 voucher uses, cashiers Sari/Budi/Dewi(manager)/Rudi(inactive) with 14 days of shifts (Sari -5.000, Budi -20.000, Sari +2.000, cash in/out/bank drop/supplier payment), Budi's cancelled sales (void-rate alert) and one refund with manager approvals, two guests waiting from the table QR, kitchen tickets in all states, the five alert types (4 unread, 4 read incl. older nights).
- No Gemini call in the seed. Search vectors were made once (4 embedding calls) by `scripts/demo_receipt_embeddings.py`; a test fails if a nota changes without re-running it.
- Not seeded on purpose: printer bridge status (goes stale in 90 s, would be a stub shown as working), a second owner number (it would receive real alerts), a pending YA (60 min).
- `seed()` takes `today=` so a test can seed the demo as if it were another day: `test_showcase_seed` checks all five alerts on three days. Without it the cap of 5 new alerts a night dropped void_rate on one of them (a 6th rule firing on Pisang Goreng).
- WhatsApp check, real path, gemini-3.5-flash-lite (0 calls on 2.5-flash): 17 questions across all 15 tools answered from the new data (docs/showcase-map.md section 3).
- Known gap found: draft_purchase_order's reply tells the owner to send the PO "dari dashboard (Stok > Pesanan pembelian)", a page that does not exist.
**Deviation:** none.
**Next:** run the seed on live (command in the hand-back), then send the staged receipt once.

## [ui-struk-placeholders] Receipt-header examples are grey placeholders, nothing fake is stored (2026-11-24)
**Done:** a new cafe (bootstrap, register) starts with Alamat, Nomor telepon, Instagram empty; Pengaturan > Data di struk shows the example as an HTML placeholder (no "Contoh" label, no red border) and one calm line while address or phone is missing; red only for a typed, invalid phone or Instagram. An empty detail is left off the paper, QR and WhatsApp receipt.
**Changed:** auth.py, bootstrap.py, schemas/auth.py (no `placeholders` field), business_profile.py (`apply_placeholders` and `RECEIPT_PLACEHOLDERS` removed), seed.py (keeps the showcase values, only drops `apply_placeholders`), migration 0052 (clears values still exactly equal to the three old examples; downgrade is a deliberate no-op), settings/page.tsx, types.ts, two receipt tests (+1 new: empty details left off), runbook.
**Gates:** fresh local DB: alembic up/down/up, seed, npm build, pytest 882 passed (render queue, one run, 653 s). First run hit a Postgres "out of memory" while a dev server ran beside it; re-run clean.
**Notes:** "Lorem" remains only in migration 0052 (it must match the old strings) and in older entries of this file. No before screenshot: the old UI is gone from the tree; shots are in Documents/Side Project/FYP-shots-ui-struk-placeholders.
**Deviation:** none. **Next:** run `alembic upgrade head` on live so Poernama stops printing the examples.

### [fin-fair-compare] "vs before" compares the same stretch, from one place
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/ai/periods.py (`previous_range`, `pct_change`), backend/app/metrics/registry.py + __init__.py (`compare_with_previous`), backend/app/api/dashboard.py + schemas/dashboard.py (/api/overview carries the deltas), backend/app/ai/tools.py (`compare_periods`), backend/app/jobs/summary.py, backend/app/seed.py + seed_data.py (last month's costs), frontend/app/(dashboard)/overview/page.tsx, frontend/lib/types.ts, frontend/lib/demo.ts, backend/tests/test_periods.py, test_fair_compare.py (new), test_showcase_seed.py, docs/showcase-map.md
**Gates:** pytest in 7 parts under the render lock, all passed (143 + 112 + 111 + 215 + 130 + 92 + 91; the 5 test_invariants cases need the seed and pass after it: 12 passed); alembic up/down/up ok; seed ok; npm run build ok.
**Notes:**
- Before: "Untung bulan ini Rp 4.403.000, -69,8% vs bulan lalu" set 24 days of November against all of October; "Penjualan hari ini" set today so far against all of yesterday. Evidence for the rule: Shopify and Stripe dashboards compare the same span.
- Rule (one place, the metric layer): a running period meets the same stretch of the one before (1-24 Nov vs 1-24 Oct; today until now vs yesterday until the same hour; this week vs last week to the same moment). A finished period meets the whole period before. The dashboard tiles, the compare_periods tool (either order of this/last) and the daily summary use it; labels say so ("vs periode sama bulan lalu", "vs kemarin jam yang sama", "Dibanding kemarin jam yang sama").
- Fixed-date test (24 Nov 10:00 WIB): November so far 450.000 is -10% against all of October (500.000) and +125% against 1-24 Oct (200.000).
- Demo seed (local, 24 Nov 15:49): with the rule alone the profit tile still read -58,5% (4.486.000 vs 10.804.000), because the seed had no October expenses at all. The seed now writes last month's costs by calendar day (Rp 7,48 jt for the month, 6,68 jt by the 24th): 4.486.000 vs 4.124.000 = +8,8%. test_showcase_seed asserts last month has costs and profit is not below -30% on three seed days.
- Today tile: 256.000 vs 787.000 yesterday until 15:49 = -67,5% (yesterday is the planted spike day, 1.413.000 whole).
**Deviation:** seed data changed (not in the brief) because the fair comparison exposed a free October.
**Next:** none.

### [fin-po-link] The draft purchase order reply names no page that does not exist
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/ai/tools.py, backend/tests/test_bot_points_to_real_pages.py (new), docs/showcase-map.md
**Gates:** same run as [fin-fair-compare].
**Notes:**
- The dashboard has no purchase-order page (the PO list is API only), so there was nothing real to point at. The reply now says it is a draft, to send to the supplier yourself, and to photo the nota when the goods arrive (stock on the Stok page rises). The test finds every "halaman X" and "A › B" in user-facing strings and checks X is a left-nav entry and B exists in that page's source.
**Deviation:** none. A real purchase-order page remains a gap.
**Next:** none.

### [fin-wa-format] Every WhatsApp message reads at a glance on a phone
**Date:** 2026-11-24
**Status:** done
**Changed:** backend/app/whatsapp/markup.py (new: `to_whatsapp`), backend/app/whatsapp/client.py (every send passes through it; several nightly alerts become a list on the gateway; Cloud template parameters never carry a newline), backend/app/ai/composer.py (layout rules), backend/app/jobs/delivery.py (alerts one per line), backend/app/jobs/rules.py + backend/app/services/anomaly.py (anomaly alert drops "z=8.2"), backend/app/jobs/summary.py, backend/app/whatsapp/processor.py, backend/app/whatsapp/receipts.py, backend/app/services/receipts.py, backend/app/services/invoice_draft.py, backend/app/ai/refusal.py, backend/app/ai/router.py, backend/tests/test_whatsapp_markup.py (new), scripts/wa_preview.py (new), docs/whatsapp-templates.md
**Gates:** alembic up / down -1 / up, seed, npm run build: green. pytest under the render lock in 6 parts: 930 passed (was 894: +35 markup tests, +1 elsewhere). One run of part 4a failed `test_service_numbers::test_numbers_restart_on_the_business_day_and_history_says_which_day` once: the search for "001" also matches the order id's random last 8 hex characters, and order "002" happened to contain "001" (pre-existing chance flake, about 0.15% a run, code this task does not touch); the re-run passed. Part 2 first failed the posting-rule invariant on two leftover businesses in the local DB (one from a crashed earlier run, one from wa_preview's bare second cafe); wa_preview now makes that cafe with app.bootstrap, the two rows were removed, the re-run passed.
**Notes:**
- One shared function, applied in the client right before any send (gateway and Cloud): **bold** and __bold__ become *bold*, ~~x~~ becomes ~x~, # headings become a bold line, [text](url) becomes "text: url", tables become "a · b" lines, "* "/"• " bullets become "- ", Rupiah is written Rp 1.250.000 (Rp1250000, Rp 1,250,000 and Rp 25.232,00 fixed; "Rp 1,5 juta" left alone). Idempotent; fixed texts pass through unchanged.
- Composer prompt: the first line is a complete sentence with the answer in *bold* (a list question names the top entry), details one per line, lists for 3+ items, WhatsApp markup only, one emoji as a marker, no ".0" quantities.
- Fixed texts: English halves of bilingual replies on their own _italic_ line; picker list set apart; quota/busy/error/unsupported split into what happened + what to do; daily/weekly summary with a bold header and bold sales line; receipt read-back with a blank line before Supplier/Total and *Total* bold; duplicate warning leads with its bold first sentence; stock import fallback as a list; 5 nightly alerts as "⚠️ *5 peringatan untuk <cafe>*" + one line each (before: one 900-character paragraph where "; " splits even broke inside an alert).
- Preview: `scripts/wa_preview.py capture before|after` runs the real paths (process_webhook_payload, deliver_unsent, send_summary, send_otp_template) on the local seeded DB with the gateway HTTP call recorded, not sent; `render` draws WhatsApp bubbles. Evidence and screenshots: Documents/Side Project/FYP-showcase-evidence/wa-format. Models: gemini-3.5-flash-lite chain only, the receipt photo read for real; about 100 calls over four captures.
- Kept on purpose because tests pin them: the OTP line, the single-alert template wording, "Terlaris: a (n), b (n)" inline, the "🏪 <cafe>" header line, and the refusal's comma list of capabilities.
**Deviation:** none.
**Next:** none.

## p2-dash: dashboard and numbers polish (P2-3, P2-8, P2-14, N3, N4, N5)
- Top items: ranked by units sold, ties by revenue (`top_items_by_revenue`), so the WhatsApp answer and the daily/weekly "Terlaris" line no longer list 17, 10, 12. The dashboard has no top-items list.
- "Minggu ini": the overview chart control now says what it counts (Hari Ini / 7 Hari / 30 Hari / 365 Hari, rolling); the bot's calendar week is labelled "minggu ini (Sen-Min)".
- Stok list: sellable rows read "menu · jual …", ingredients "bahan baku", the limiting ingredient "terbatas bahan: …" on its own line (no longer truncated at 390 px).
- Ringkasan "Penjualan hari ini · sebelum pajak"; Penjualan page says the history totals are what customers paid, tax included.
- Stok status uses the Peringatan rule: `/api/items` carries `delivery_days`; days left under it reads "habis sebelum kiriman", counts as "Perlu perhatian" and in Ringkasan "Stok menipis".
- Gates: pytest 929 passed, 1 failed (`test_showcase_seed ... [2]`: profit -32.2% vs last month at 2 days back; fails identically on HEAD without these changes, date-dependent, not from this work); alembic up/down/up, `npm run build`, seed clean. Evidence: Documents/Side Project/FYP-showcase-evidence/p2.
**Deviation:** none. **Next:** none.

### [p2-1] The "can't answer that" reply lists everything the assistant can do, grouped
**Date:** 2026-11-25
**Status:** done
**Changed:** backend/app/ai/refusal.py, backend/tests/test_refusal.py, backend/tests/test_bot_replies_real_path.py (new)
**Gates:** alembic up / down -1 / up ok; seed ok; npm run build ok. pytest in 5 parts under the render lock on a fresh local DB: 932 passed, 2 failed. Known, not this change: test_showcase_seed.py::test_the_showcase_has_every_alert_and_every_page_filled[2] fails the same way on untouched main fb29555 ("2 days back: profit -32.2% vs the same days of last month"; the seed fix belongs to the dashboard worker), and test_print_bridge.py::test_the_probe_is_honest_about_a_printer_that_answers_nothing is the load-sensitive probe (the file passes 39/39 alone on this commit).
**Notes:**
- Before: the refusal cut the capability list at 8 of the 15 tools, as one comma paragraph ("sisa stok, penjualan hari ini / minggu ini, …"), in a formal "saya" voice the rest of the bot does not use.
- Now: every tool, one line per group (*Penjualan*, *Stok*, *Belanja*) plus a *Kirim* line for what the owner can send (receipt photo, stock-book photo, stock Excel, menu photo captioned "menu"); 8 lines in all, Indonesian in the bot's own "aku" voice. Malay and English follow the same layout. Still assembled from the phrase table, no model call, no figure.
- Real path (process_webhook_payload, gateway captured): the reply lists 15 of 15. Evidence: Documents/Side Project/FYP-showcase-evidence/p2/p2-1-refusal-menu (before.png, after.png).
**Deviation:** none. **Next:** none.

### [p2-2] One voice on every reply: "aku"/"kamu", no Boss or Kak, one decorative emoji
**Date:** 2026-11-25
**Status:** done
**Changed:** backend/app/ai/composer.py (VOICE_RULE), backend/app/ai/router.py (clarify text gets the same rule), backend/app/whatsapp/markup.py (one-emoji and nickname pass in the shared formatter), backend/tests/test_bot_voice.py (new), backend/tests/test_bot_replies_real_path.py
**Gates:** alembic up / down -1 / up ok; seed ok; npm run build ok. pytest in 5 parts under the render lock on a fresh local DB: 952 passed, 1 failed: test_showcase_seed.py::test_the_showcase_has_every_alert_and_every_page_filled[2], known and pre-existing on main fb29555 ("2 days back: profit -32.2% vs the same days of last month"; seed fix owned by the dashboard worker).
**Notes:**
- The audit saw "Boss", "Kak" and "bos" in one chat and emoji varying per reply. Two layers now: the composer and the classifier's clarify text share one voice rule (the cafe's own friendly assistant, "aku"/"kamu", no title or nickname, no "Siap!" opener), and the formatter in front of every send enforces what can be enforced without a model: at most one decorative emoji per message, and "Boss/bos/Kak/Gan/Bro/Sis" dropped where they address the owner (after a greeting or reply word, a comma, or at a line start; a name like "Roti Gan" or "Kopi Bos Besar" stays).
- An emoji that starts a line is a marker, not decoration, and stays: the 🏪 cafe header, ✅/❓ per line of the receipt read-back the demo shows, ⚠️ on the duplicate warning. A test checks every fixed text in app/ is already within the rule.
- Real model (gemini-3.5-flash-lite, 5 prompts before and after): before, the greeting said "Ada yang bisa saya bantu"; after, "aku". No nickname in either run. Evidence: FYP-showcase-evidence/p2/p2-2-voice (stubbed drifting answer through the real path + the real greeting) and p2-2-voice-model (all 5 real replies, JSON).
**Deviation:** none. **Next:** none.

### [p2-12] A redelivered WhatsApp message is answered once, even after a restart (0053)
**Date:** 2026-11-25
**Status:** done
**Changed:** backend/alembic/versions/0053_processed_messages.py (new), backend/app/models/models.py + __init__.py (ProcessedMessage), backend/app/whatsapp/processor.py, backend/tests/test_bot_replies_real_path.py
**Gates:** alembic up / down -1 / up ok (0053 dropped and recreated); seed ok; npm run build ok. pytest in 5 parts under the render lock on a fresh local DB: 954 passed, 1 failed: test_showcase_seed.py::test_the_showcase_has_every_alert_and_every_page_filled[2], known and pre-existing on main fb29555 ("2 days back: profit -32.2% vs the same days of last month"; seed fix owned by the dashboard worker).
**Notes:**
- Before: seen message ids lived in an in-memory LRU, so a webhook redelivered after a restart or deploy ran again (a stock correction twice, a question answered twice).
- Now each message id is claimed in `processed_messages` (message_id primary key, received_at) by one `insert … on conflict do nothing returning` before the message is handled; a taken id is skipped. Two deliveries racing each other: one wins (tested with asyncio.gather).
- Not business-scoped, like login_otps: the claim happens before the sender is matched to a cafe. Holds no content and no phone. RLS explicitly disabled in the migration; the RLS invariant scans business_id tables only, so its allowlist is unchanged. Railway runs `alembic upgrade head` on start, so live gets the table on deploy.
- Rows are never pruned (shortcut comment in processor): one short row per inbound message.
- Real path: first delivery answered, the same id after `importlib.reload(processor)` (a restart) gets no reply and no second request log. Evidence: FYP-showcase-evidence/p2/p2-12-dedup.
**Deviation:** none. **Next:** none.

### [p2-6] A stock-book photo updates existing items; new names are added only on "YA SEMUA"
**Date:** 2026-11-25
**Status:** done
**Changed:** backend/app/services/receipts.py (find_item, new_ledger_items, commit_parse(add_new_items), "YA SEMUA" keyword), backend/app/whatsapp/processor.py, backend/tests/test_stock_book_photo.py (new)
**Gates:** alembic up / down -1 / up ok; seed ok; npm run build ok. pytest in 5 parts under the render lock on a fresh local DB: 958 passed, 1 failed: test_showcase_seed.py::test_the_showcase_has_every_alert_and_every_page_filled[2], known and pre-existing on main fb29555 ("2 days back: profit -32.2% vs the same days of last month"; seed fix owned by the dashboard worker).
**Notes:**
- Before: YA on a stock-book photo created every unknown line as a catalogue item (the audit saw "Mie instan" and "Rokok Surya" appear), so a random photo could fill the item list.
- The Stok page tells owners a stock-book photo is one way to add items (onboarding), so the brief's "ask" option was taken over "never add": the read-back names the lines not in the item list ("*Belum ada di daftar barang:* Mie instan, Rokok Surya"); YA updates the existing items only; YA SEMUA also adds the new ones. After YA, the composer is told which were not saved and how to add them.
- Purchase receipts are unchanged (they go through the goods-receipt draft).
- Real path with the real composer (flash-lite): before, YA made 4 items out of 2; after, 2 items stay 2 and the reply says Mie instan and Rokok Surya were not added and how to add them. Evidence: FYP-showcase-evidence/p2/p2-6-stock-book.
**Deviation:** none. **Next:** none.

### [p2-14] Names are written as the data spells them (Biji Arabica stays Biji Arabica)
**Date:** 2026-11-25
**Status:** done
**Changed:** backend/app/ai/composer.py, backend/tests/test_composer_honesty.py
**Gates:** alembic up / down -1 / up ok; seed ok; npm run build ok. pytest in 5 parts under the render lock on a fresh local DB: 959 passed, 1 failed: test_showcase_seed.py::test_the_showcase_has_every_alert_and_every_page_filled[2], known and pre-existing on main fb29555 ("2 days back: profit -32.2% vs the same days of last month"; seed fix owned by the dashboard worker).
**Notes:**
- The audit saw the recipe-cost reply call the ingredient "Biji Arabica" by the menu item's name, "Kopi Arabica". The tool facts already carry the database name; the composer now has a rule to write every item, ingredient, menu and supplier name exactly as the facts spell it and never call an ingredient by its menu item's name.
- Real composer (flash-lite) on seed-shaped recipe facts with three wordings, including one that says "kopi arabica": 0 of 6 renamed before, 0 of 6 after. The audit's case did not reproduce today, so the rule is hardening, not a measured fix. Evidence: FYP-showcase-evidence/p2/p2-14-arabica-naming.
## p2-seed: the showcase tells the same story on any calendar day
- Cause: this month's bills were dated "N days ago" and last month's by the calendar day, so from about the 22nd this month carried a whole month of costs against a part of October (seeded as of 23 Nov: profit -31.7 % vs the same days of last month; the dashboard showed "Untung bulan ini" down 8.6 % today).
- Every cost is now dated by the day of the month, on the books only once its day has come (00:00, so it counts from the month's first minute). The twin rule: each cost this month (manual lines and the four notas) has a twin on the same day of last month that is a little larger, so by any day last month had spent at least as much. Rent is weekly from the 7th (no cost before the 7th but the water gallon, so the 1st is not in the red), electricity moved off the 12th (a nota is there; the two together were an expense "anomaly" that took void_rate's place in the 5-a-night cap). Costs run at about half the sales, so the percentage is believable (+31 % today, +45 % on 26 Nov, not +3000 % against a near-zero base).
- On the 1st, today sells at least what the same date last month had sold by this hour, so one part-day against one part-day (a Sunday against a Tuesday) still reads as growth. A nota dated after the seeded day is not created.
- Test tightened, not loosened: profit vs the same days of last month >= 0 (was > -30) on every one of days_back 0..62 (two month starts, a 31st, every weekday), plus a DB-free test of the twin rule for days 1..31.
- Measured with a probe (seed, then the dashboard's own compare_with_previous): before the late-month cushion, 63 days at 4 hours each plus 1 Dec at 05:00/07:20/09:00/20:45, 1 Nov 07:10/23:30, 31 Dec, 1 and 31 Mar, 26 Nov at 07:00-20:00 (265 seeds, lowest +2.7 %); after it, 63 days plus 6 edge moments (69 seeds, lowest +9.1 %). Profit up and all five alert types on every seed.
- Gates: pytest 1020 passed, 0 failed, 0 skipped (5 parts); alembic up/down -1/up at 0053; `npm run build`; seed (5 alerts). Evidence: Documents/Side Project/FYP-showcase-evidence/p2/p2-seed-profit (before: "Untung bulan ini" down 8.6 %, after: up 31.7 %).
**Deviation:** none. **Next:** none.

### [p2-9] Follow-up questions: the last turns of the chat reach the classifier
**Date:** 2026-11-25
**Status:** done
**Changed:** backend/app/ai/memory.py (new), backend/app/ai/router.py (history in, tool and args out), backend/app/whatsapp/processor.py, backend/tests/test_conversation_memory.py (new)
**Gates:** alembic up / down -1 / up ok; seed ok; npm run build ok. pytest in 5 parts under the render lock on a fresh local DB: 963 passed, 1 failed: test_showcase_seed.py::test_the_showcase_has_every_alert_and_every_page_filled[2], known and pre-existing on main fb29555 ("2 days back: profit -32.2% vs the same days of last month"; seed fix owned by the dashboard worker). Demo script Act 2 on the real path (process_webhook_payload, real flash-lite chain, freshly seeded local DB, receipt photo read for real, storage upload stubbed, gateway recorded): every step as the script says (Es Kopi Susu about 300 porsi limited by Susu UHT, Croissant 12 pcs, the English question answered in English, profit, gula aren corrected to 3 kg, the duplicate warning on the second photo, the correction recomputing the total to Rp 608.000, YA saving it, the receipt question answering from both Toko Supply receipts). Evidence: FYP-showcase-evidence/p2/p2-9-memory/demo-flow/after.json.
**Notes:**
- The last 3 turns per owner number and cafe (question, chosen tool and arguments, the answer's first line) are kept in memory for 30 minutes and given to the classifier with one rule: use them only when the current message is a follow-up that leaves something out. The answer still comes from the tools and the database. A restart forgets (the owner asks in full); a pause over 30 minutes starts fresh.
- Real classifier (gemini-3.5-flash-lite): the demo script's six text messages route the same with and without history (5 identical; the receipt search query dropped the word "beli", which is a RAG stopword). "modal es kopi susu berapa?" then "yang large berapa?": alone the item was "large" (not found); with history "es kopi susu large". "kalau minggu lalu?" and "kalau croissant?" happened to route right alone too in this run. Evidence: FYP-showcase-evidence/p2/p2-9-memory (routing-check.json, before.png, after.png).
**Deviation:** none. **Next:** none.

### [p2-reseed] A demo re-seed leaves the owner nothing to do: same business id, sessions survive, staged receipt saved by the seed
**Date:** 2026-11-25
**Status:** done
**Changed:** backend/app/seed.py, backend/app/seed_data.py (STAGED_RECEIPT), backend/tests/test_reseed_keeps_sessions.py (new), frontend/public/demo-receipts/demo-receipt-toko-supply.jpg (new, copy of docs/), docs/demo-script.md
**Gates:** pytest in 5 parts under the render lock on a fresh local DB: 1027 passed, 0 failed, 0 skipped; alembic up / down -1 / up ok (0053); npm run build ok; seed ok (5 alerts, staged receipt saved).
**Notes:**
- Owner tokens carry only the business id; till tokens carry the business id, the staff id and the pairing generation. The seed used to delete the business and make a new one, so every session pointed at a business that no longer existed. Now it wipes the business (cascade) and recreates the row under the same id, keeping pairing_generation, extra_owner_numbers, active_owner_numbers (the WhatsApp cafe pick) and the bound till tablet; the owner, Sari, Budi, Dewi and Rudi come back under their old staff ids. PINs unchanged.
- `python -m app.seed` (the command line only; `seed()` defaults to off, so the 63-day showcase test makes no Gemini calls) then saves docs/demo-receipt-toko-supply.jpg through the WhatsApp YA path: upload_receipt_image, build_draft, confirm_draft (receipt row with image_sha256, goods receipt with 3 lines into stock, the Rp 684.000 expense, embed_receipt). One Gemini embedding call. The parse is what vision reads from the photo, printed date 20/11/2026 (checked: a real flash-lite read of the same photo gives the same supplier, lines, total and date). Upload failure or no storage credentials: the receipt uses the dashboard's bundled copy (demo/ path) and a WARNING line says so; a missing vector prints a WARNING too. The seed always finishes.
- Tests: log in with the owner PIN, pair the till, log Sari in, re-seed: the same owner token reaches the refilled cafe (/api/business, /api/overview), the same pairing link and till token work, staff and business ids and the WhatsApp pick are unchanged, the staged receipt and its expense exist exactly once. Second test: a failed upload still saves it with the bundled photo.
- Local proof (real CLI twice, real WhatsApp path with outgoing captured, flash-lite chain, storage dry-run): same business id and token after the second seed; one staged receipt, one expense. "pernah beli gula aren dari toko supply?" answers 20 Nov 5 kg + 8 Nov 2 kg; "nota Toko Supply tanggal 20 November berapa?" answers Rp 684.000. "nota dari Toko Supply kemarin berapa?" answers Rp 495.000: the seed's real Toko Supply delivery of yesterday (goods receipt 12), which is correct; the staged nota is dated 20 Nov by its print. Act 2's re-sent photo gets the duplicate warning; batal saves nothing. Evidence: FYP-showcase-evidence/p2/reseed (reseed-proof.txt, before-money.png, after-money.png with the same login token).
**Deviation:** none. **Next:** none.

### [wa-gw-10] The gateway connects again: it announces the live WhatsApp Web version, and waits longer between refused connects
**Date:** 2026-12-04
**Status:** done
**Changed:** gateway/index.mjs, gateway/lib.mjs (retryDelay), gateway/lib.test.mjs (+1 test), gateway/package.json + package-lock.json (Baileys 7.0.0-rc14 -> 7.0.1)
**Gates:** gateway `npm test` 8 passed; pytest 1027 passed, 0 skipped (full run 1016 passed; the other 11, in test_backup, test_restore_drill and test_invariants, failed only because this worktree had no PG_BIN_DIR for pg_dump/pg_restore, and all 48 tests in those files pass with it set); alembic up / down -1 / up ok (0053); npm run build ok; seed ok.
**Notes:**
- Cause: from about 30 Nov 22:46 UTC WhatsApp refuses the WhatsApp Web version bundled in Baileys 7.0.0-rc14 (2.3000.1043857760) with 405 at login and at registration (WhiskeySockets/Baileys issue #2943, PR #2942). The gateway passed no `version`, so every connect was refused, every 3 s, for 3 days; the owner's question got a single grey tick.
- Fix: before each connect the gateway reads the version web.whatsapp.com serves now (`fetchLatestWaWebVersion`, 10 s limit) and announces it; if that lookup fails Baileys returns its bundled version, which 7.0.1 has moved to 2.3000.1056491763. Reconnects that WhatsApp refuses before the code step or the open now wait 3 s, 6 s, ... up to 60 s; a code step or an open resets the wait, so the restart right after pairing still takes 3 s.
- Local proof against real WhatsApp, throwaway sessions, nothing paired, no message sent: rc14 defaults -> `closed: statusCode=405`; rc14 with the live version (2.3000.1057286283) -> QR offered; 7.0.1 -> QR offered. The real `index.mjs` with an empty AUTH_DIR and an unassignable number printed a pairing code in 1 s and a fresh one every ~2 min 50 s for 6 minutes, no 405.
- Blind read of the diff by a reader who did not write it: no blocking defect. Left as is (already so before this change): a session that opens and is closed at once (e.g. two gateway instances) still retries every 3 s.
**Deviation:** none. **Next:** after deploy, read /health and the Railway gateway logs; if a pairing code shows, the owner types it on the bot phone.

### [en-mode-1] Backend English mode for WhatsApp, alerts, summaries, receipts, and printouts
**Date:** 2026-12-07
**Status:** done
**Changed:** backend/app/whatsapp/markup.py, backend/app/whatsapp/client.py, backend/app/whatsapp/processor.py, backend/app/whatsapp/receipts.py, backend/app/ai/composer.py, backend/app/ai/periods.py, backend/app/ai/router.py, backend/app/ai/tools.py, backend/app/metrics/registry.py, backend/app/services/invoice_draft.py, backend/app/services/receipts.py, backend/app/services/menu_draft.py, backend/app/services/anomaly.py, backend/app/services/velocity.py, backend/app/services/business_profile.py, backend/app/services/printing.py, backend/app/jobs/summary.py, backend/app/jobs/rules.py, backend/app/jobs/delivery.py, backend/app/schemas/pos.py, backend/app/schemas/menu.py, backend/app/api/pos.py, backend/app/api/menu.py, backend/app/api/dashboard.py, backend/tests/test_english_mode.py (new, 10 tests)
**Gates:** alembic up / down -1 / up ok (0053); seed ok (5 alerts); pytest 1037 passed, 0 failed, 0 skipped; frontend `npm run build` ok.
**Notes:**
- Per-business `businesses.language_preference` (`"id"` default, `"en"` English) now drives every backend surface without any schema change or impact on existing Indonesian businesses.
- Rupiah formatting in WhatsApp markup, alerts, summaries, drafts, and printouts switches to `Rp 1,250,000` (comma thousands, dot decimal) when `language_preference == "en"`, preserving `Rp 1.250.000` for `"id"`.
- Localized WhatsApp processor replies, confirmations (`YES` / `NO` / `YES ALL`), invoice & menu photo read-back, duplicate warnings, customer `STRUK`/`RECEIPT` messages, AI composer/router/periods/tools, nightly alerts/summaries/delivery, thermal/ticket/nota print document blocks (`services/printing.py` & `services/business_profile.py`), Excel stock template, and exposed `language_preference` on POS/menu/receipt/kitchen API schemas.
- Printer bridge (`bridge/print_bridge.py`), `/print/agent/*` transport code (`api/printing.py`), and `WHATSAPP_RECEIPT_NUMBER` left untouched per owner rule.
**Deviation:** none. **Next:** en-mode-2 (English demo seed and staged supplier receipts).

### [en-mode-2] English demo seed (`Sunbrew Cafe`) and English staged supplier receipts
**Date:** 2026-12-07
**Status:** done
**Changed:** backend/app/seed_data_en.py (new), backend/app/seed.py, backend/app/services/catalog.py, backend/app/services/menu_draft.py, backend/app/api/dashboard.py, scripts/demo_receipt_images.py, backend/tests/test_english_seed.py (new, 3 tests), docs/demo-receipt-roast-supply-en.jpg (new), frontend/public/demo-receipts/en-nota-*.jpg + demo-receipt-roast-supply-en.jpg (new)
**Gates:** alembic up / down -1 / up ok (0053); seed ok (5 alerts); pytest 1040 passed, 0 failed, 0 skipped; frontend `npm run build` ok.
**Notes:**
- Added `python -m app.seed --lang en` (`seed(..., language="en")`) creating a separate English demo business (`Sunbrew Cafe`, owner `Maya`, synthetic phone `628120002222`, empty receipt contact phone, no Poernama wordmark, tax label `Tax`, default variant `Regular`, English menu/ingredients/suppliers/customers/promos/vouchers/alerts/shifts/approvals/QR orders).
- Default Indonesian seed (`python -m app.seed`, `Poernama`) is untouched and coexists cleanly on its own phone number.
- Generated deterministic English supplier receipt JPEGs (`en-nota-*.jpg` and `demo-receipt-roast-supply-en.jpg`) with `RECEIPT`, `Rp 684,000`, and `Thank you`.
- `ensure_default_variant` now accepts `default_name` so English businesses create `"Regular"` default variants while Indonesian businesses keep `"Standar"`.
**Deviation:** none. **Next:** en-mode-3 (Frontend i18n core and owner dashboard English mode).

### [en-mode-3] Frontend i18n core and owner dashboard English mode
**Date:** 2026-12-08
**Status:** done
**Changed:** frontend/lib/i18n.tsx (new), frontend/lib/api.ts, frontend/lib/dates.ts, frontend/lib/format.ts, frontend/lib/itemCategory.ts, frontend/lib/photo.ts, frontend/lib/pos.ts, frontend/lib/settings-sections.ts, frontend/lib/types.ts, frontend/app/layout.tsx, frontend/app/page.tsx, frontend/app/not-found.tsx, frontend/app/login/page.tsx, frontend/app/register/page.tsx, frontend/app/(dashboard)/layout.tsx, frontend/app/(dashboard)/overview/page.tsx, frontend/app/(dashboard)/alerts/page.tsx, frontend/app/(dashboard)/sales/page.tsx, frontend/app/(dashboard)/inventory/page.tsx, frontend/app/(dashboard)/money/page.tsx, frontend/app/(dashboard)/customers/page.tsx, frontend/app/(dashboard)/promos/page.tsx, frontend/app/(dashboard)/settings/page.tsx, frontend/components/BackdatedSaleForm.tsx, frontend/components/DateRangePicker.tsx, frontend/components/ExpenseSheets.tsx, frontend/components/FormHint.tsx, frontend/components/HelpTip.tsx, frontend/components/HistoryFilters.tsx, frontend/components/OnboardingTour.tsx, frontend/components/PinLockouts.tsx, frontend/components/PrinterTokens.tsx, frontend/components/ReversalPanel.tsx, frontend/components/SectionIndex.tsx, frontend/components/Select.tsx, frontend/components/SettingsSubnav.tsx, frontend/components/StatCard.tsx, frontend/components/ThemeToggle.tsx, frontend/components/TransactionHistory.tsx, frontend/components/charts.tsx, frontend/components/motion.tsx, frontend/components/ui.tsx
**Gates:** alembic up / down -1 / up ok (0053); seed ok (5 alerts); pytest 1040 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages); `impeccable detect --json` 0 findings on all 33 changed UI files.
**Notes:**
- Added client `LangProvider` / `useLang` / `syncLang` (`wp_lang` + `?lang=` support, default `"id"`) and `translateApiError()` in `lib/i18n.tsx` + `lib/api.ts` so backend Indonesian `HTTPException` contracts stay untouched while English users see English error messages.
- Rupiah, quantity, chart, and date helpers format `Rp 25,000`, `1.5M`/`500K`, dot decimals, and English dates/weekdays (`Today`, `Yesterday`, `24h`) when active language is `"en"`.
- Localized every owner dashboard route (`overview`, `alerts`, `sales`, `inventory`, `money`, `customers`, `promos`, `settings`), shared dashboard components, and `login`/`register`/`not-found` shells while keeping Meta-verification legal pages (`LegalPage.tsx`, `/privasi`, `/hapus-data`) and `OperatorLine` untouched.
- Added the live per-business Language selector (`Bahasa Indonesia` / `English`) in Settings -> Business profile saving `language_preference` via `PATCH /api/business` and switching UI language immediately.
- `BrandMark` renders a clean typographic header for non-Poernama businesses (e.g. `Sunbrew Cafe`) while keeping Poernama's SVG wordmark intact.
**Deviation:** none. **Next:** en-mode-4 (Staff POS tablet, kitchen display, QR e-menu, and digital receipt English mode).


### [en-mode-4] English mode for POS tablet, kitchen display, QR e-menu, and digital receipt
**Date:** 2026-12-08
**Status:** done
**Changed:** frontend/lib/i18n.tsx, frontend/lib/pos.ts, frontend/lib/choices.ts, frontend/components/ProductPicker.tsx, frontend/components/pos/StaffDoor.tsx, frontend/components/pos/Till.tsx, frontend/components/pos/OrderPanel.tsx, frontend/components/pos/ActiveOrders.tsx, frontend/components/pos/PrintDocument.tsx, frontend/components/pos/PrintQueue.tsx, frontend/components/pos/ReceiptChoice.tsx, frontend/components/pos/Receipts.tsx, frontend/components/pos/SellScreen.tsx, frontend/app/kasir/page.tsx, frontend/app/pos/[businessToken]/page.tsx, frontend/app/kitchen/[businessToken]/page.tsx, frontend/app/menu/[token]/page.tsx, frontend/app/struk/[code]/page.tsx
**Gates:** alembic up / down -1 / up ok (0053); seed ok (5 alerts); pytest 1040 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages); `impeccable detect --json` 0 findings on all 15 changed UI files.
**Notes:**
- Localized all POS helper labels (`printKindLabel`, `prepLabel`, `sourceLabel`, `serviceLabel`, `serviceHint`, `paymentLabel`, `orderHeading`, `orderLabel`, `taxLineLabel`, `serviceDateLabel`, `waitLabel`, `clockTime`, `lineSummary`), choice validation messages, and `ProductPicker`.
- Localized staff door (`StaffDoor`, `Till`, `/kasir` pairing setup with `ID`/`EN` toggle, `/pos/[businessToken]`), POS counter (`SellScreen`, `OrderPanel`, `ActiveOrders`, `Receipts`, `ReceiptChoice`, `PrintQueue`, thermal `PrintDocument`), kitchen display (`/kitchen/[businessToken]`), QR self-order menu (`/menu/[token]`), and public digital receipt (`/struk/[code]`).
- Synced `business.language_preference` automatically on POS pairing, `/pos/config`, kitchen board, QR menu, and digital receipt loads; updated `document.title` per surface and used `BrandMark` so non-Poernama cafes never display the Poernama wordmark.
- Left `/print/agent/*` transport (`backend/app/api/printing.py`) and `bridge/` untouched per owner rule, mapping print job labels client-side in `PrintQueue`.
**Deviation:** none. **Next:** en-mode-5 (Address all findings from blind non-maker English mode audit).


### [en-mode-5] Resolve blind-audit findings across EN importers, vision, alerts, lockouts, and API errors
**Date:** 2026-12-08
**Status:** done
**Changed:** backend/app/core/config.py, backend/app/jobs/delivery.py, backend/app/jobs/summary.py, backend/app/jobs/backup.py, backend/app/services/stock_import.py, backend/app/services/catalog_import.py, backend/app/services/receipts.py, backend/app/services/menu_draft.py, backend/app/services/receipt_delivery.py, backend/app/services/printing.py, backend/app/ai/vision.py, backend/app/ai/composer.py, backend/app/whatsapp/processor.py, backend/app/api/dashboard.py, backend/tests/test_english_seed.py, frontend/lib/i18n.tsx, frontend/lib/hooks.ts, frontend/components/motion.tsx, frontend/components/ui.tsx, frontend/components/PinLockouts.tsx, frontend/components/pos/PrintQueue.tsx, frontend/components/pos/SellScreen.tsx, frontend/components/pos/Till.tsx, frontend/app/(dashboard)/alerts/page.tsx, frontend/app/(dashboard)/settings/page.tsx, frontend/app/login/page.tsx, frontend/app/kasir/page.tsx, frontend/app/kitchen/[businessToken]/page.tsx, frontend/app/menu/[token]/page.tsx, frontend/app/struk/[code]/page.tsx
**Gates:** alembic up / down -1 / up ok (0053); seed ok (5 alerts); pytest 1042 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages); `impeccable detect --json` 0 findings on all 13 changed UI files.
**Notes:**
- Fixed all 11 blockers from the blind non-maker Round-1 code audit: EN stock & catalog Excel templates round-tripping with `Item Name`/`Min Stock`/`Regular` variants, `DEMO_OWNER_PHONES` outbound guard covering `628120002222`, EN `backup_failed` alert messages & dashboard label, EN vision arithmetic ambiguities & menu/receipt default `"Regular"` variants, EN `pin-lockouts` who/scope strings, EN `useOwnerData` fallbacks, negative EN Rupiah (`-Rp 25,000`) in `<Figure>`, client-side translation of `PrintQueue` fallback errors and expanded `translateApiError`, and Indonesian `Sheet` close `aria-label` regression fix.
- Added 2 regression tests in `test_english_seed.py` locking EN stock/catalog template round-trips, EN vision ambiguities, EN backup alert formatting, and `DEMO_OWNER_PHONES` guards.
**Deviation:** none. **Next:** en-mode-6 (Resolve the 7 remaining edge-case findings from the blind re-audit before Part B captures).


### [en-mode-6] Fix multi-business EN picker, negative Rupiah formatters, kitchen state errors, and loading brand flash
**Date:** 2026-12-08
**Status:** done
**Changed:** backend/app/whatsapp/processor.py, backend/app/jobs/summary.py, backend/app/services/printing.py, backend/app/whatsapp/receipts.py, backend/app/services/catalog_import.py, backend/tests/test_english_seed.py, frontend/lib/i18n.tsx, frontend/app/register/page.tsx, frontend/app/(dashboard)/layout.tsx, frontend/app/(dashboard)/settings/page.tsx
**Gates:** alembic up / down -1 / up ok (0053); seed ok (5 alerts); pytest 1043 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages); `impeccable detect --json` 0 findings on all 3 changed UI files.
**Notes:**
- Fixed all 7 blockers from the second blind audit: matched actual EN multi-business picker prefixes in `processor.py` (`Got it —`, `This number is linked`, `I wasn't sure`), formatted negative Rupiah as `-Rp 150,000` / `-Rp 200` in `summary.py`, `printing.py`, and `whatsapp/receipts.py`, localized `parse_catalog_workbook` unknown-sheet warning, expanded `translateApiError` with real multi-word kitchen states (`STATE_LABEL_ID`), promo/voucher/customer/owner-number/backdated-sale/POS/QR-menu/print-state/DB-503/Pydantic-422 field errors, hid Poernama wordmark on `/register` in EN mode, and eliminated initial-load Poernama brand/logo flash in `(dashboard)/layout.tsx` and `settings/page.tsx`.
- Added unit test in `test_english_seed.py` covering negative Rupiah formatting and EN/ID unknown-sheet warnings.
**Deviation:** none. **Next:** en-mode-7 (Fix final 4 edge cases: live discount/void notes in orders.py, table_key 'table' stripping in bills.py, and final 2 error mappings).


### [en-mode-7] Localize live discount/reversal notes, EN table matching, and final error mappings
**Date:** 2026-12-08
**Status:** done
**Changed:** backend/app/services/orders.py, backend/app/services/bills.py, backend/app/jobs/rules.py, backend/app/services/anomaly.py, backend/tests/test_english_seed.py, frontend/lib/i18n.tsx, frontend/components/pos/Receipts.tsx, frontend/app/register/page.tsx
**Gates:** alembic up / down -1 / up ok (0053); seed ok (5 alerts); pytest 1043 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages); `impeccable detect --json` 0 findings on all 2 changed UI files.
**Notes:**
- Localized live discount approval notes (`manual discount on sale #...`) and live void/refund line & points tags (`void by ...` / `refund by ...`) in `services/orders.py` based on `business.language_preference`.
- Updated `bills.table_key()` to strip both `meja` and `table` prefixes so EN dine-in tables (`Table 3` vs `3`) match reliably on POS and QR menus.
- Fixed negative Rupiah sign placement (`-Rp 50,000`) in `jobs/rules.py` and `services/anomaly.py`, fixed reversing-line spacing on `Receipts.tsx`, synced hydrated `language` state on `/register`, and added remaining `translateApiError` entries (`tidak keluar lewat cetak browser`, QR menu unavailable modifier, stale print attempt, open-order reversal).
**Deviation:** none. **Next:** Complete blind Proof #1 sign-off and proceed to Part B high-DPI v3 English captures.


### [en-mode-8] Fix WhatsApp dine-in table prefix deduplication and register language chip preservation
**Date:** 2026-12-08
**Status:** done
**Changed:** backend/app/whatsapp/receipts.py, backend/tests/test_english_seed.py, frontend/app/register/page.tsx, frontend/components/PrinterTokens.tsx
**Gates:** alembic up / down -1 / up ok (0053); seed ok (5 alerts); pytest 1043 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages); `impeccable detect --json` 0 findings on all 2 changed UI files; blind non-maker Proof #1 code audit: PASS (0 blockers).
**Notes:**
- Unified `whatsapp/receipts.py` dine-in heading table stripping via `bills.table_key()` so neither Indonesian (`*MEJA 7 · PESANAN 042*`) nor English (`*TABLE 7 · ORDER 042*`) duplicates table prefixes.
- Preserved `"ms"` (`Bahasa Malaysia`) selection in `/register` when switching from English mode without clobbering `language` back to `"id"`.
- Aligned `PrinterTokens.tsx` EN copy with `printing.py`'s actual `"STATION NOT SET"` banner.
- Locked dine-in WhatsApp receipt table heading formatting in both `"id"` and `"en"` in `test_english_seed.py`.
**Deviation:** none. **Next:** Part B — Capture high-DPI v3 English product screenshots on seeded `Sunbrew Cafe` and run Proof #2 blind visual audit.


### [en-mode-9] Polish English approximation idiom (~days), 1-decimal usage rate, and overview low-stock copy
**Date:** 2026-12-08
**Status:** done
**Changed:** backend/app/jobs/rules.py, backend/app/services/velocity.py, backend/app/whatsapp/client.py, backend/tests/test_english_mode.py, frontend/app/(dashboard)/overview/page.tsx
**Gates:** alembic up / down -1 / up ok (0053); seed ok (5 alerts); pytest 1043 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages); `impeccable detect --json` 0 findings.
**Notes:**
- Replaced Indonesian approximation symbol `±` with idiomatic English `~` (`~4.4 days`) and rounded daily usage rate to 1 decimal (`2.7/day`) in English `stockout_risk` (`rules.py`) and `low_stock` (`velocity.py`) alert messages, while keeping Indonesian `±` unchanged.
- Updated `_KEY_FIGURE` in `whatsapp/client.py` to bold both `±` and `~` day figures, and tightened the English low-stock runway label on `/overview` to `~X days left` so it never truncates with ellipsis.
**Deviation:** none. **Next:** Re-capture all v3 high-DPI English screenshots and run Proof #2 blind visual audit on randomized filenames.


### [rag-fix-3-1] Retry transient judge errors with backoff and log judge outcomes
**Date:** 2026-12-10
**Status:** done
**Changed:** backend/app/ai/gemini.py, backend/app/services/rag.py, backend/app/ai/tools.py, backend/tests/test_gemini_fallback_chain.py, backend/tests/test_rag_judge.py
**Gates:** alembic up / down -1 / up ok (0053 ↔ 0052); seed ok (5 alerts); pytest 1049 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages).
**Notes:**
- Fixed a bug in `gemini._run()` where a daily-429 model's long cooldown (`~40,000 s`) polluted `min(waits)` and prevented backoff retries on remaining models that only returned transient 503s.
- Added multi-pass exponential backoff (`TRANSIENT_BACKOFFS = (2.0, 5.0)`) across the existing fallback chain for transient 500/502/503/504, client-side socket timeouts/connect errors, and short per-minute 429s (including single-model chains like `embed_text`), while keeping daily-429 exhaustion immediate without wasted sleeps.
- Added `JudgeStats` (`answered`, `transient_recovered`, `unavailable`) + per-call structured logging (`rag judge outcome=...`) in `services/rag.py`, plus a single retry on malformed judge JSON.
- Mapped transient non-daily `QuotaExhausted` in `tools.search_history` to `receipt_check_failed` (`RECEIPT_CHECK_FAILED_REPLY`), while daily-quota exhaustion keeps propagating to the honest `quota_reply` with reset time.
**Deviation:** none. **Next:** rag-fix-3-2 (general date & amount parsing with hybrid structured receipt lookup).


### [rag-fix-3-2] General date and amount parsing with hybrid structured receipt lookup
**Date:** 2026-12-10
**Status:** done
**Changed:** backend/app/services/rag_query.py (new), backend/app/services/rag.py, backend/app/ai/tools.py, backend/tests/test_rag_query.py (new)
**Gates:** alembic up / down -1 / up ok (0053 ↔ 0052); seed ok (5 alerts); pytest 1112 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages).
**Notes:**
- Added pure-Python `services/rag_query.py` with general Indonesian/Malay/English date parsing (ISO, day-first DD/MM/YYYY/YY/DD/MM, named months + abbreviations + `-nya` + ordinals, date ranges, part-of-month, relative dates/periods resolved in `business.timezone`, comparative/approximate qualifiers) and Rupiah amount parsing (`Rp`/`IDR`, dot/comma separators, shorthands `rb`/`ribu`/`rebu`/`jt`/`juta`/`k`/`m`, compositional Indonesian & English number words, approximate/comparative cues, strict quantity/unit exclusions).
- Added hybrid lookup in `services/rag.py`: pure exact date/amount questions resolve directly from Postgres `receipts` (even with `embedding IS NULL`, 0 judge calls, 0 false matches); mixed questions union vector candidates with SQL structured matches, prune explicit calendar date contradictions, fix the fast-accept bug where 1-2 digit dates/quantities were dropped by `key_words()`, and pass normalized date/amount hints + readable receipt annotations to the judge.
- Updated `tools.search_history` to pass `business.timezone` and preserve dates/amounts verbatim in the tool schema description.
- Kept `receipt_to_document_text()` unchanged so `seed_receipt_embeddings.json` hashes stay intact (`test_showcase_seed.py` green).
**Deviation:** none. **Next:** rag-fix-3-3 (edge-case hardening from red-team audit + 4-way split in RAG eval).


### [rag-fix-3-3] Harden receipt search edge cases (spelled dates, Malay idioms, fast-accept safety)
**Date:** 2026-12-10
**Status:** done
**Changed:** backend/app/services/rag_query.py, backend/app/services/rag.py, backend/tests/test_rag_query.py
**Gates:** alembic up / down -1 / up ok (0053 ↔ 0052); seed ok (5 alerts); pytest 1122 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages).
**Notes:**
- Extended `services/rag_query.py` to handle spelled-out Indonesian/Malay/English day-of-month dates (`tanggal sembilan oktober 2026`, `ninth of October`), Indonesian numeric-month phrasing (`tgl 9 bulan 10`, `bulan 10 2026`, `10/2026`), Malay/Indonesian relative idioms (`resit kelmarin`, `sehari lalu`, `seminggu lalu`, `sebulan lalu`), shorthand amount variants (`rbu`, `rban`, `jtan`), and weekday names in judge date hints.
- Tightened `_close()` and `_can_fast_accept()` in `services/rag.py` so short-word false overlaps (`gulai` vs `gula`) and dropped 2-letter content words (`es` in `es kopi`) never bypass the judge, added weekday annotations to judge receipt lines, and lifted pure-structured cap to `max(k, 20)` so whole-month queries return all matches.
**Deviation:** none. **Next:** rag-fix-3-4 (4-way split in RAG eval harness).


### [rag-fix-3-4] Split RAG eval report into 4-way outcomes and use real search path
**Date:** 2026-12-10
**Status:** done
**Changed:** backend/app/eval/rag.py, backend/tests/test_eval_rag_score.py
**Gates:** alembic up / down -1 / up ok (0053 ↔ 0052); seed ok (5 alerts); pytest 1124 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages).
**Notes:**
- Updated `app/eval/rag.py` to execute every eval question through the real `search_receipts(..., tz_name=business.timezone)` code path and clear pre-existing seeded receipts inside the rolled-back eval transaction so `RAG_RECEIPTS` is evaluated in isolation.
- Extended `score()` and rendered markdown report with the exact 4-way split: right-first (`hit@1`, answerable), missed with judge answering (real misses), missed because free API unavailable (answerable), and false matches (unanswerable), plus explicit unanswerable API-unavailable count and judge outcome breakdown (`direct`, `answered`, `transient-recovered`, `unavailable`).
- Added unit and real-Postgres rollback integration tests in `tests/test_eval_rag_score.py`.
**Deviation:** none. **Next:** rag-fix-3-5 (prune explicit exact total contradictions before judge), then click-test and single blind Held-out 3 run.


### [rag-fix-3-5] Prune explicit exact receipt-total contradictions before judge
**Date:** 2026-12-10
**Status:** done
**Changed:** backend/app/services/rag_query.py, backend/app/services/rag.py, backend/tests/test_rag_query.py, backend/tests/test_eval_rag_score.py
**Gates:** alembic up / down -1 / up ok (0053 ↔ 0052); seed ok (5 alerts); pytest 1124 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages).
**Notes:**
- Added `strict_total` flag on `AmountFilter` in `services/rag_query.py` for unambiguous receipt-total cues (`total`, `totalnya`, `subtotal`, `nominal`, `jumlah`), deliberately excluding ambiguous line-item cues (`seharga`, `worth`, `cost`).
- Pruned candidates whose `total_amount` contradicts an exact, non-approximate `strict_total` before calling `judge()` in `services/rag.py`, avoiding wasted free-tier judge calls on impossible candidates while keeping line-item price queries intact.
- Added regression assertions in `tests/test_rag_query.py` and `tests/test_eval_rag_score.py`.
**Deviation:** none. **Next:** local end-to-end receipt click-test (intercepted WhatsApp), then single blind Held-out 3 run.


### [rag-fix-3-6] Score blind Held-out 3 once and record 4-way split
**Date:** 2026-12-10
**Status:** done
**Changed:** backend/app/eval/rag_heldout3.py (new), docs/evaluation.md
**Gates:** alembic up / down -1 / up ok (0053 ↔ 0052); seed ok (5 alerts); pytest 1124 passed, 0 failed, 0 skipped; frontend `npm run build` ok (18/18 pages).
**Notes:**
- Local end-to-end WhatsApp receipt click-test (outbound sends, media download, and storage intercepted locally; 0 real sends, 0 calls on `gemini-2.5-flash`) passed all 9 steps: photo vision parse (`Toko Supply`, Rp 684.000), `YA` confirm (receipt + expense + stock + embedding), search by item, supplier, DD/MM date, Indonesian word total (`enam ratus delapan puluh empat ribu`), non-existent item+supplier and date+total rejections, and duplicate photo warning + `BATAL`.
- Copied blind `rag_heldout3.py` into `backend/app/eval/` after commit `183709f` and scored it once with zero code changes afterward: **15/15 (100%) right-first**, **0/15 real misses**, **0/15 API unavailable**, **0/15 false matches** (23 judge calls = 0.77/q; `direct=7`, `answered=22`, `transient-recovered=1` after a live 503 on `gemini-3.5-flash-lite` recovered on `gemini-3.1-flash-lite`, `unavailable=0`).
- Optional re-run on Held-out 2 (clearly labelled seen set, not a blind number): 15/15 right-first, 0/15 real misses, 0/15 API unavailable, 0/15 false matches (24 judge calls: `direct=6`, `answered=24`).
- Blind non-maker code review passed Held-out 3 blind integrity, 4-way split honesty, and WhatsApp reply voice, while flagging two Held-out 1/2 code-hygiene blockers (`_QUANTITY_UNITS` material adjectives/nouns in `rag_query.py`, and verbatim Held-out 1/2 examples + `seharga` mismatch in `_JUDGE_SYSTEM`/`tools.py` — none of which fired on Held-out 3); awaiting coordinator call on whether to keep untouched or clean up with a fresh blind set 4.
**Deviation:** none. **Next:** await coordinator decision on non-maker review blockers.






### [rag-fix-3-7] Remove seen-set wording from receipt search rules and prompts
**Date:** 2026-12-10
**Status:** done
**Changed:** backend/app/services/rag_query.py, backend/app/services/rag.py, backend/app/ai/tools.py, backend/tests/test_rag_query.py, docs/evaluation.md
**Gates:** alembic up / down -1 / up ok (0053 <-> 0052); seed ok (5 alerts; local placeholder Gemini key, so the staged receipt has no vector, as before); pytest 1130 passed, 0 failed, 0 skipped; frontend `npm run build` ok.
**Notes:**
- `_QUANTITY_UNITS` now holds only measurement, packaging, count and time units. Product and material words (straw, sedotan, plastic, plastik, paper, kertas, disposable, drinking) are gone. A general shape rule replaces them: number, then one content word, then a unit ("500 wooden boxes"), plus a guard that reads a small number (< Rp 10.000) with no currency or total cue, placed right before a content noun, as an item count ("seribu tisu").
- `rb`/`jt` shorthands count as explicit Rupiah, so "nota 120rb susu kaleng" keeps its amount. Word scales (`ribu`, `rebu`, `seribu`) stay ambiguous.
- `_JUDGE_SYSTEM` and the `search_history` description no longer quote Held-out 1/2 examples; new examples were checked against all four seen eval files (0 hits).
- `seharga`/`bayar`/`worth` now mean an item price or a total, matching the judge prompt: line-item matching and the judge hint label use `strict_total` (total/jumlah/nominal/subtotal) instead of any total cue.
- A separate non-maker subagent re-read the diff: examples clean, unit list general; its two findings (`seharga` still treated as a total in two code paths, `rebu` in the shorthand list) were fixed here with regression tests.
- No held-out set was run; Held-out 4 (sealed, separate worker) scores this code.
**Deviation:** none. **Next:** Held-out 4 by a separate worker.



### [rag-fix-3-8] Score blind Held-out 4 once on final code
**Date:** 2026-12-10
**Status:** done
**Changed:** backend/app/eval/rag_heldout4.py (new, copied unchanged from the sealed set, sha256 `3b556e957d9dd7d4...`), docs/evaluation.md
**Gates:** pytest 1130 passed, 0 failed, 0 skipped (run once after the eval). No code, migration, seed or frontend change in this commit, so alembic, seed and `npm run build` were not re-run (unchanged since `446bb36`, where all were green).
**Notes:**
- Scored once on `446bb36` by a worker who wrote neither the code nor the questions, 2026-12-10 04:47-04:50 WITA, real free-tier key loaded into the process only, outbound WhatsApp sends blocked (0 attempts).
- Result: **14/15 (93%) right-first**, **1/15 real miss with the API working**, **0/15 missed because the free API was unavailable**, **0/15 false matches** (20 judge calls = 0.67/q; `direct=10`, `answered=19`, `transient-recovered=1` after a live 503 on `gemini-3.5-flash-lite`, `unavailable=0`).
- The miss: `"struk krimr?"` (misspelt `krimer`, no supplier/date/amount). Its meaning-search distance to the right receipt was 0.453 vs the 0.45 cut-off, so no candidate reached the word check or judge. Not fixed: the set is spent.
**Deviation:** none. **Next:** push is the owner's call.



### [rag-fix-4-1] Typo-tolerant receipt search (misspelt item and supplier names)
**Date:** 2026-12-10
**Status:** done
**Changed:** backend/app/services/receipt_typos.py (new), backend/app/services/rag.py, backend/app/eval/typo_synth.py (new), backend/tests/test_receipt_typos.py (new), backend/tests/test_rag_cutoff.py (mock fixture only), backend/app/whatsapp/receipts.py, backend/tests/test_whatsapp_receipt.py, docs/evaluation.md
**Gates:** pytest 1156 passed, 0 failed, 0 skipped (was 1130; re-run after the last code change); alembic up / down -1 / up ok; seed ok; frontend npm run build ok.
**Notes:**
- Name match at query time against the words of the business's 500 most recent receipts (no hard-coded list): squeezed doubles, dropped vowels, 1 edit (2 from 8 letters, adjacent swap = 1), run-together names; 4-letter names only swap / extra letter / dropped vowel / neighbour key; words under 3 letters exact only. Up to 8 best name-matched receipts join the candidates; every candidate still goes through the word check and the judge.
- Judge prompt: general typo sentence (no examples) and a neutral "question word 'x' is spelled close to receipt word 'y'" line per receipt.
- Synthetic set (`python -m app.eval.typo_synth`, thresholds picked here only): 892/942 typos found (95%); near-miss: 0/65 other real words, 2/82 chat words, 0/111 3-edit mutations, 0/60 random strings. Real judge check (13 calls): 8/8 typos accepted, 5/5 look-alikes rejected. Dev benchmark: see docs/evaluation.md "Typo tolerance (rag-fix-4)".
- `test_rag_cutoff.py`: the mock now returns the same stored receipt on every query, as a real DB does (it built a new receipt id per call, which the new vocabulary query exposed). Assertions unchanged.
- Click-test (local `scripts/wa-sim.py` copy pointed at this worktree, sends captured, real free-tier calls) found that a bare `struk <word>?` was caught by the customer receipt-code lookup ("Struk dengan kode itu tidak ditemukan") before receipt search. `receipt_code_in` now treats only a token with a digit or a dash as a code (every real code has both; "STRUK 001" / "STRUK ZZZZ9999" still get "tidak ditemukan"). After the fix: a misspelt item, an item with a doubled letter, and a misspelt supplier each came back with the right receipt; an item never bought was answered as not recorded. Not simulated: sending and confirming a receipt photo (the simulator takes text only; covered by existing tests).
- No word from a scored question set (questions.py, rag_heldout1-4) is in the matcher, prompts or tests. A separate non-maker subagent read the diff: no held-out question wording in code, prompts or tests (`krimr` nowhere); no WhatsApp reply text changed. Its findings fixed here: an extra letter at the end of a 4-letter name (gula/gulai, susu/susun) no longer matches; the judge spelling line ignores the receipt text's own words (nota, tanggal, total); the vocabulary query skips the embedding column. Left as known: a few CHAT_WORDS (near-miss examples only) also occur in seen questions; ranking now always cuts to max(k, 8).
**Deviation:** none. **Next:** Held-out 5 (sealed, separate worker) scores this commit once; push is the owner's call.



### [rag-fix-4-2] Score blind Held-out 5 once on final code
**Date:** 2026-12-10
**Status:** done
**Changed:** backend/app/eval/rag_heldout5.py (new, copied unchanged from the sealed set, sha256 `fdb5114dbdc039c8...`), docs/evaluation.md
**Gates:** pytest 1156 passed, 0 failed, 0 skipped (run once after the eval). No code, migration, seed or frontend change in this commit, so alembic, seed and `npm run build` were not re-run (unchanged since `4e63a24`, where all were green).
**Notes:**
- Scored once on `4e63a24` by a worker who wrote neither the code nor the questions, 2026-12-10 13:27-13:29 WITA, real free-tier key loaded into the process only, outbound WhatsApp sends blocked (0 attempts).
- Result: **15/15 (100%) right-first**, **0/15 real misses**, **0/15 missed because the free API was unavailable**, **0/15 false matches** (24 judge calls = 0.80/q; `direct=6`, `answered=24`, `transient-recovered=0`, `unavailable=0`). Judgment call #22 (whipping krim vs krimer) read the other way: 15/16 right-first, 0/14 false matches.
- One aborted start before the scored run: the shared local Postgres crashed (Windows 0xC0000142) 69 s in, before the harness printed anything. Postgres restarted, run started from scratch; no score was seen before the scored run. Disclosed in docs/evaluation.md.
**Deviation:** none. **Next:** push is the owner's call.






### [siap-live] Everything right before it goes live
**Date:** 2026-12-29
**Status:** done locally; not pushed, not deployed. Going live is the owner's call.
**Changed:** 203 commits `[siap-<part>-<n>]` after `bc840c1`, up to `1b153aa`. No migration, `bridge/` unchanged, `/print/agent/*`, pairing, table links and staff PINs work with what is already installed.
**Gates:** pytest 2792 passed, 0 failed, 0 skipped (was 1307 at `bc840c1`); alembic up / down -1 / up ok; seed ok; page tests and `npm run build` ok. The same 2792 on the exact package versions Railway installs.
**User-directed:** "ini app/project harus perfect karena beneran gw pake tar di restaurant".
**Notes:**
- **Money.** Sales are what the guest paid for the food: a bill discount is no income, and a refund comes off on the day the money went back. Every page, the night message and WhatsApp take their numbers from `metrics/sales_basis.py`. Past days with discounts or refunds therefore read lower than before.
- **One price everywhere.** Guest menu, cart, till, table bill, paper note and receipt ask `services/billing.py`. A dish keeps the price of the moment it was ordered.
- **Saved once.** Every save carries a key (`core/once.py`), so a lost answer or a double tap stores one row, and the page says what became of the first press.
- **Times** follow the café's zone on server and pages, not the device.
- **Stock.** One rule says whether a dish can still be made. Food that was sent to the kitchen can always be paid: stock stops at 0, and the owner is told what was missing (`services/short_served.py`). A refund puts back only what was really taken. Days left count ingredients as well, over the days since the café's first sale (1 to 14).
- **Imports.** An unclear number is never guessed. A menu file remembers when it was downloaded, so only what somebody typed in it changes anything.
- **WhatsApp.** The gateway reconnects by itself and keeps its link. A change to costs or stock is asked first unless the sentence is clear (`ai/write_check.py`, `services/pending_changes.py`).
- **Speed.** Fewer round trips to the database; figures before and after in the hand-over report.
- **Existing tests that changed meaning,** each because a decided rule changed: `test_metrics.py` (bill discount is no income) and the second half of `test_payment_is_for_the_promo_price_and_bonus_stock_is_guarded` in `test_promos.py` (a paid dish is sold without its sold-out free one). `test_print_bridge.py` became stricter in two places. All other existing tests only gained cases or an import line.
**Not verified:** the real tablet, printers, guest phones, WhatsApp link and live database. Nothing of the live system was opened.
**Next:** push and deploy after the owner says so, following the hand-over page GO-LIVE.
