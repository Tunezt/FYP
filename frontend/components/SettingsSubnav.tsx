"use client";

import { useEffect, useMemo, useRef } from "react";
import { useSectionSpy } from "@/components/SectionIndex";
import { useLang } from "@/lib/i18n";
import { settingsGroupsFor, settingsIndexFor } from "@/lib/settings-sections";

export function SettingsSubnav() {
  const { lang, t } = useLang();
  const groups = useMemo(() => settingsGroupsFor(lang), [lang]);
  const index = useMemo(() => settingsIndexFor(lang), [lang]);
  const { current, go } = useSectionSpy(index);
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const link = ref.current?.querySelector<HTMLElement>(`[data-id="${current}"]`);
    const box = link?.closest<HTMLElement>(".shell-scroll");
    if (!link || !box) return;
    const top = link.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    if (top < box.scrollTop + 8 || top + link.offsetHeight > box.scrollTop + box.clientHeight - 8) {
      box.scrollTo({ top: top - box.clientHeight / 2, behavior: "smooth" });
    }
  }, [current]);

  useEffect(() => {
    const nav = ref.current;
    const box = nav?.closest<HTMLElement>(".shell-scroll");
    if (!nav || !box) return;
    const hidden = nav.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom;
    const room = nav.getBoundingClientRect().top - 56 - box.getBoundingClientRect().top;
    if (hidden > 0) box.scrollTop += Math.max(0, Math.min(hidden + 8, room));
  }, []);

  return (
    <nav ref={ref} aria-label={t("Bagian Pengaturan", "Settings sections")} className="subnav hidden xl:block">
      {groups.map((g) => (
        <div key={g.label} role="group" aria-labelledby={`subnav-${g.label}`}>
          <p id={`subnav-${g.label}`} className="subnav-label">
            {g.label}
          </p>
          <ul>
            {g.entries.map((e) => (
              <li key={e.id}>
                <a
                  href={`/settings#${e.id}`}
                  data-id={e.id}
                  aria-current={e.id === current ? "location" : undefined}
                  onClick={(ev) => {
                    ev.preventDefault();
                    go(e.id);
                  }}
                  className="subnav-link"
                >
                  {e.label}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}
