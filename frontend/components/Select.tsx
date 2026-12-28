"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { IconCheck, IconChevronDown } from "@/components/icons";
import { Portal } from "@/components/ui";
import { useLang } from "@/lib/i18n";

/** A dropdown that belongs to this interface.
 *
 * The native `<select>` renders the OS widget — a blue Windows listbox in the
 * middle of a warm-light café dashboard — and cannot be styled. This is the
 * standard listbox pattern instead: a button that owns the value, a floating
 * panel of options, full keyboard support (Up/Down/Home/End to move, Enter or
 * Space to take, Escape to leave, typing jumps to a label).
 *
 * The panel is `position: fixed` and measured from the trigger, so it is never
 * clipped by a card's own overflow, and it flips above the trigger when the
 * viewport runs out below. */
export type SelectOption = { value: string; label: string };

export function Select({
  options,
  value,
  onChange,
  placeholder,
  className = "",
  ariaLabel,
  variant = "control",
  allowEmpty = true,
}: {
  options: SelectOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  ariaLabel?: string;
  /** "control" is the compact filter-bar size; "field" matches .field inside forms. */
  variant?: "control" | "field";
  /** A filter offers "Semua"/"All"; a form field that must have an answer does not. */
  allowEmpty?: boolean;
}) {
  const { t } = useLang();
  const effectivePlaceholder = placeholder ?? t("Semua", "All");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<{ left?: number; right?: number; top?: number; bottom?: number; width: number; above: boolean } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  // Runs once, when the list is really on the page: it opens at the chosen entry.
  const onPanel = useCallback((el: HTMLDivElement | null) => {
    panelRef.current = el;
    el?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "center" });
  }, []);
  const typed = useRef({ text: "", at: 0 });
  const listId = useId();

  const all: SelectOption[] = allowEmpty ? [{ value: "", label: effectivePlaceholder }, ...options] : options;
  const selectedIndex = Math.max(0, all.findIndex((o) => o.value === value));
  const current = all[selectedIndex] ?? all[0];

  const place = () => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const panelHeight = Math.min(all.length * 44 + 12, 288);
    const below = window.innerHeight - r.bottom;
    const above = below < panelHeight + 16 && r.top > below;
    // Grows away from the nearer edge, so a long name is never cut by the screen.
    const right = r.left + r.width / 2 > window.innerWidth / 2;
    setPos({
      ...(right ? { right: window.innerWidth - r.right } : { left: r.left }),
      ...(above ? { bottom: window.innerHeight - r.top + 6 } : { top: r.bottom + 6 }),
      width: r.width,
      above,
    });
  };

  const openPanel = () => {
    place();
    byKey.current = true;
    setActive(selectedIndex);
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (
        !panelRef.current?.contains(e.target as Node) &&
        !triggerRef.current?.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    // The page behind it moved: follow the field. The list's own scrolling is not that.
    const onMove = (e: Event) => {
      if (!(e.target instanceof Node && panelRef.current?.contains(e.target))) place();
    };
    document.addEventListener("mousedown", onDocDown);
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, all.length]);

  // The choice the keyboard is on is always in sight. Not on every move of the
  // panel: a list swiped by a finger would jump back.
  const byKey = useRef(true);
  useEffect(() => {
    if (open && byKey.current) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, listId]);

  const take = (index: number) => {
    const option = all[index];
    if (!option) return;
    onChange(option.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openPanel();
      }
      return;
    }
    byKey.current = true;
    if (e.key === "Tab") {
      setOpen(false);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation(); // the list only, not the sheet it stands in
      setOpen(false);
      triggerRef.current?.focus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(all.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(all.length - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      take(active);
    } else if (e.key.length === 1) {
      // Type-ahead: "sa" jumps to Sari, the way a native select does.
      const now = Date.now();
      typed.current = {
        text: now - typed.current.at > 900 ? e.key : typed.current.text + e.key,
        at: now,
      };
      const needle = typed.current.text.toLowerCase();
      const hit = all.findIndex((o) => o.label.toLowerCase().startsWith(needle));
      if (hit >= 0) setActive(hit);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
        aria-label={ariaLabel}
        onClick={() => (open ? setOpen(false) : openPanel())}
        onKeyDown={onKeyDown}
        className={`${
          variant === "field" ? "field flex cursor-pointer items-center" : "control-field flex items-center"
        } justify-between gap-2 pr-3 text-left ${open ? "control-field-open" : ""} ${className}`}
      >
        <span className={`truncate ${value ? "" : "ink-soft"}`}>{current.label}</span>
        <IconChevronDown
          className={`h-4 w-4 shrink-0 text-[color:var(--ink-faint)] transition-transform duration-200 ${
            open ? "rotate-180" : ""
          }`}
          aria-hidden
        />
      </button>

      {open && pos && (
        <Portal>
        <div
          ref={onPanel}
          id={listId}
          role="listbox"
          aria-activedescendant={`${listId}-${active}`}
          tabIndex={-1}
          onKeyDown={onKeyDown}
          className={`popover-panel ${pos.above ? "origin-bottom" : "origin-top"}`}
          style={{
            left: pos.left,
            right: pos.right,
            top: pos.top,
            bottom: pos.bottom,
            minWidth: Math.max(pos.width, 168),
            maxWidth: "calc(100vw - 24px)",
          }}
        >
          {all.map((option, index) => {
            const isSelected = option.value === value;
            return (
              <div
                key={option.value || "__all"}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={isSelected}
                onMouseMove={() => {
                  byKey.current = false;
                  setActive(index);
                }}
                onClick={() => take(index)}
                className={`pick-row flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-sm transition-colors ${
                  index === active ? "bg-[color:var(--row-hover)]" : ""
                } ${isSelected ? "font-semibold" : ""}`}
              >
                <span className="min-w-0 [overflow-wrap:anywhere]">{option.label}</span>
                {isSelected && (
                  <IconCheck className="h-4 w-4 shrink-0 text-[color:var(--accent)]" aria-hidden />
                )}
              </div>
            );
          })}
        </div>
        </Portal>
      )}
    </>
  );
}
