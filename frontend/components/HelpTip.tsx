"use client";

import { useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { useLang } from "@/lib/i18n";
import { IconHelp } from "@/components/icons";

/** Contextual "?" for non-obvious concepts (anomaly, stock velocity, estimated
 * profit). A dark note that opens when pointed at, tapped, or pressed. */
export function HelpTip({ title, children }: { title: string; children: React.ReactNode }) {
  const { isEn } = useLang();
  const [open, setOpen] = useState(false);
  // A mouse has already opened it by arriving; its click must not close it.
  const mouse = useRef(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label={isEn ? `What is ${title}?` : `Apa itu ${title}?`}
          onPointerEnter={(e) => {
            mouse.current = e.pointerType === "mouse";
            if (mouse.current) setOpen(true);
          }}
          onPointerLeave={(e) => {
            if (e.pointerType === "mouse") setOpen(false);
          }}
          onClick={(e) => {
            if (mouse.current && e.detail > 0) {
              e.preventDefault();
              setOpen(true);
            }
          }}
          className="help-mark"
        >
          <IconHelp className="h-[15px] w-[15px]" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          sideOffset={7}
          collisionPadding={10}
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="help-note"
        >
          <p className="font-semibold">{title}</p>
          <p className="mt-0.5">{children}</p>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
