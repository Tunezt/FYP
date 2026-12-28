import Link from "next/link";
import { BrandMark, Landscape } from "@/components/ui";

// Public pages Meta requires before the WhatsApp app can be published: a
// privacy policy and data-deletion instructions. No login, no data fetching.

// Set in Vercel once Poernama has its own address. Until then the pages point
// people to the owner at the café, which is true for a single-shop system.
export const CONTACT_EMAIL = process.env.NEXT_PUBLIC_CONTACT_EMAIL?.trim() || null;

export const UPDATED = "6 November 2026";

// The legal name Poernama is registered under (perorangan, as on the NPWP).
// Meta's business verification looks for this exact name on the website, so it
// is spelled as the document spells it and rendered in the server HTML.
export const OPERATOR_LEGAL_NAME = "FIRAZ WIANDA FARIC OSCAR";

/** The quiet "who runs this" line under the public pages. When it does not fit
 *  on one line the name moves down whole. */
export function OperatorLine({ className = "", en = false }: { className?: string; en?: boolean }) {
  return (
    <p className={`ink-soft text-center text-[13px] leading-relaxed [text-wrap:balance] ${className}`}>
      <span className="inline-block">{en ? "Poernama is run by" : "Poernama dikelola oleh"}</span>{" "}
      <span className="inline-block whitespace-nowrap tracking-wide">{OPERATOR_LEGAL_NAME}</span>
    </p>
  );
}

export function ContactLine() {
  return CONTACT_EMAIL ? (
    <>
      email ke{" "}
      <a className="font-semibold text-[color:var(--accent)] underline underline-offset-4" href={`mailto:${CONTACT_EMAIL}`}>
        {CONTACT_EMAIL}
      </a>
    </>
  ) : (
    <>langsung ke pemilik Poernama di kafe</>
  );
}

export function LegalPage({
  title,
  current,
  toc,
  children,
}: {
  title: string;
  current?: "privasi" | "hapus-data";
  toc?: { id: string; label: string }[];
  children: React.ReactNode;
}) {
  return (
    <main className="min-h-screen px-4 py-8 sm:py-14">
      <Landscape />
      <div className="mx-auto w-full max-w-2xl">
        <header className="mb-7 flex items-center justify-between gap-4">
          <Link href="/login" aria-label="Poernama — ke halaman masuk" className="rounded-lg py-1">
            <BrandMark size="sm" className="!w-[148px] sm:!w-[164px]" />
          </Link>
          <Link href="/login" className="btn-quiet px-4 py-2 text-xs font-semibold">
            Masuk
          </Link>
        </header>

        <article className="glass-card px-6 py-7 sm:px-10 sm:py-10">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <h1 className="page-title !text-[1.75rem] sm:!text-[2rem]">{title}</h1>
            <p className="ink-faint text-xs tabular-nums">Diperbarui {UPDATED}</p>
          </div>

          {toc && toc.length > 0 && (
            <nav aria-label="Daftar bagian" className="mt-5 flex flex-wrap gap-1.5">
              {toc.map((item) => (
                <a
                  key={item.id}
                  href={`#${item.id}`}
                  className="chip-btn px-3 py-1.5 text-xs font-medium"
                >
                  {item.label}
                </a>
              ))}
            </nav>
          )}

          <div className="mt-6 space-y-6 text-[15px] leading-[1.68]">{children}</div>
        </article>

        <nav aria-label="Halaman legal" className="ink-faint mt-6 flex flex-wrap justify-center gap-5 text-[13px]">
          <Link
            href="/privasi"
            aria-current={current === "privasi" ? "page" : undefined}
            className={current === "privasi" ? "link-room font-semibold text-[color:var(--ink)]" : "link-room underline-offset-4 hover:text-[color:var(--ink)] hover:underline"}
          >
            Kebijakan privasi
          </Link>
          <Link
            href="/hapus-data"
            aria-current={current === "hapus-data" ? "page" : undefined}
            className={current === "hapus-data" ? "link-room font-semibold text-[color:var(--ink)]" : "link-room underline-offset-4 hover:text-[color:var(--ink)] hover:underline"}
          >
            Penghapusan data
          </Link>
          <Link href="/login" className="link-room underline-offset-4 hover:text-[color:var(--ink)] hover:underline">
            Masuk
          </Link>
        </nav>
        <OperatorLine className="mt-3" />
      </div>
    </main>
  );
}

export function Section({ id, heading, children }: { id?: string; heading: string; children: React.ReactNode }) {
  return (
    <section id={id} className="hairline-t scroll-mt-8 pt-5 first:border-t-0 first:pt-0">
      <h2 className="section-title mb-2.5 !text-[1.0625rem]">{heading}</h2>
      <div className="ink-soft space-y-2.5">{children}</div>
    </section>
  );
}
