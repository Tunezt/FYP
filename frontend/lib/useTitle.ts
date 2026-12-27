import { useEffect } from "react";

/** The browser tab, in the language of the screen. While Next takes a page over
 *  it writes the page's own (Indonesian) title back, after the first effects
 *  have run: so ours is held for as long as the screen is shown. */
export function useTitle(title: string) {
  useEffect(() => {
    const write = () => {
      if (document.title !== title) document.title = title;
    };
    write();
    const held = new MutationObserver(write);
    held.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => held.disconnect();
  }, [title]);
}
