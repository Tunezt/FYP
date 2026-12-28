from functools import lru_cache
from urllib.parse import urlsplit

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    def __repr_args__(self):
        return []  # keys and passwords: never in a log, a traceback or a test report

    # Database. `database_url` is what the running app connects with at
    # request time — it MUST be a role without BYPASSRLS, or Row-Level
    # Security enforces nothing (Supabase's own `postgres` role has
    # BYPASSRLS, which is why a second, restricted role is required; see
    # docs/progress.md). `migration_database_url` is the elevated role used
    # only by alembic for DDL; falls back to `database_url` if unset (e.g.
    # a local dev Postgres with one superuser role and no RLS concerns).
    database_url: str = "postgresql+asyncpg://postgres:postgres@localhost:5432/postgres"
    migration_database_url: str | None = None
    # CA certificate that remote database TLS is verified against. Unset: a
    # Supabase host uses the bundled backend/certs/supabase-ca.crt, anything
    # else the system store. Verification is never disabled (app/core/db.py).
    database_ssl_root_cert: str | None = None

    # Supabase storage
    supabase_url: str = "https://placeholder.supabase.co"
    supabase_service_role_key: str = "placeholder"
    supabase_receipts_bucket: str = "receipts"

    # Gemini
    google_api_key: str = "placeholder"
    gemini_flash_model: str = "gemini-2.5-flash"
    gemini_pro_model: str = "gemini-2.5-pro"
    # wa-gw-8: tried in order after the primary on a 429 (each model has its own free quota)
    gemini_fallback_models: str = "gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.5-flash,gemini-3.6-flash"
    gemini_embedding_model: str = "gemini-embedding-001"

    # WhatsApp Cloud API
    whatsapp_access_token: str = "placeholder"
    whatsapp_phone_number_id: str = "placeholder"
    whatsapp_app_secret: str = "placeholder"
    whatsapp_verify_token: str = "placeholder"
    whatsapp_alert_template: str = "business_alert"
    whatsapp_otp_template: str = "login_otp"
    whatsapp_template_language: str = "id"
    # till-5b/7: the bot's own number (digits, international), shown to customers
    # as wa.me/<number> for a WhatsApp receipt. Empty until the Indonesian SIM is
    # registered; while empty the till shows the WhatsApp choice as "Belum aktif".
    whatsapp_receipt_number: str = ""
    # wa-gw-1: "cloud" (Meta Cloud API, default) or "gateway" (the self-hosted
    # WhatsApp Web gateway in /gateway, used while Meta verification is parked).
    # The gateway posts inbound messages to /webhooks/gateway with this token and
    # takes outbound sends at <url>/send with it as a Bearer token.
    whatsapp_provider: str = "cloud"
    whatsapp_gateway_url: str = ""
    whatsapp_gateway_token: str = "placeholder"
    # siap-wa: where the owner hears that WhatsApp itself is down, e.g.
    # https://ntfy.sh/<long-secret-topic>. Empty: only the dashboard says it.
    owner_push_url: str = ""
    # siap-wa2: which cafes may link the assistant's number again or drop the link
    # (business ids or owner phones, comma-separated). All cafes share the one gateway,
    # and anybody can register a cafe: empty means nobody.
    whatsapp_link_business_ids: str = ""

    # Auth
    jwt_secret: str = "dev-secret-do-not-use-in-production"
    jwt_algorithm: str = "HS256"
    owner_token_ttl_minutes: int = 720
    pos_token_ttl_minutes: int = 720

    # App
    environment: str = "development"
    frontend_origin: str = "http://localhost:3000"
    low_stock_days_threshold: float = 3.0
    # Temporary: log owner OTP codes while WhatsApp is unconfigured. Fenced and
    # date-limited in app/core/otp_fallback.py. Remove once Meta is live.
    otp_log_fallback: bool = False
    # Evaluation only (roadmap M9-T6): lets app.eval run the naive text-to-SQL
    # baseline for comparison. Never read by the WhatsApp path.
    eval_text_to_sql: bool = False

    # Backups (roadmap M15-T1). `backup_dir` is where dumps land and it must
    # not be on the database's own host — that is the whole point, and in
    # production it is checked rather than trusted (see app/jobs/backup.py).
    # `backup_database_url` needs a role that can read every tenant's rows:
    # pg_dump runs with row_security off and a restricted role therefore
    # *fails* rather than quietly dumping an empty database, which is why the
    # elevated migration role is the fallback and `database_url` is not.
    backup_dir: str | None = None
    backup_database_url: str | None = None
    backup_keep_daily: int = 30
    backup_keep_monthly: int = 6
    backup_min_bytes: int = 4096          # a dump smaller than this is not a dump
    pg_bin_dir: str | None = None         # where pg_dump/pg_restore live, if not on PATH


@lru_cache
def get_settings() -> Settings:
    return Settings()


LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}


def runs_on_this_machine(settings: Settings) -> bool:
    """A developer's own copy: development, with its database right here.
    ENVIRONMENT alone does not say so. It is "development" when nobody set it,
    and forgotten on live that would have let 000000 into every café."""
    return settings.environment == "development" and urlsplit(settings.database_url).hostname in LOCAL_HOSTS


class ProductionRefusal(RuntimeError):
    """A development-only entrypoint was pointed at a production database.

    `app.seed` builds a fictional cafe with a month of invented sales and
    deletes and recreates it on every run. Against the real cafe's database
    that is either destruction or, worse, fake takings mixed into real books
    that nobody notices until the P&L is wrong. `app.bootstrap` is the
    production one (roadmap M15-T3).
    """


# The demo café's owner numbers (`app.seed` ID & EN). They are invented, which
# means they may belong to a stranger's real phone: nothing is ever sent to them (demo-1).
DEMO_OWNER_PHONE = "628120001111"
DEMO_OWNER_PHONE_EN = "628120002222"
DEMO_OWNER_PHONES = frozenset({DEMO_OWNER_PHONE, DEMO_OWNER_PHONE_EN})


def refuse_in_production(entrypoint: str) -> None:
    if get_settings().environment == "production":
        raise ProductionRefusal(
            f"{entrypoint} refuses to run with ENVIRONMENT=production. It creates demo "
            "data and deletes what it created last time. Use `python -m app.bootstrap` "
            "to set up a real business."
        )


_PLACEHOLDER_VALUES = {"placeholder", "CHANGE_ME"}


def is_placeholder(value: str | None) -> bool:
    """True if a credential is still unset.

    Covers both this file's own default sentinel ("placeholder") and
    .env.example's documented sentinel ("CHANGE_ME") — these previously
    didn't match each other, so dry-run mode never actually engaged once a
    real .env existed with unfilled WhatsApp/Supabase credentials still at
    "CHANGE_ME": the code would attempt a real API call and fail with a
    401/etc. instead of degrading gracefully.
    """
    return not value or value in _PLACEHOLDER_VALUES
