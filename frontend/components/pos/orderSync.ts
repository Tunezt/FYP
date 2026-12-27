import type { Lang } from "@/lib/i18n";
import { formatRupiah } from "@/lib/format";
import { sameTable, serviceLabel, type ActiveLine, type ActiveOrder } from "@/lib/pos";
import { tableName } from "@/components/pos/parts";

/** Bringing the panel up to date with an open order that changed on the server
 *  (kasir-4): somebody else worked on it, or this till's own request arrived
 *  and only the answer was lost. Every line carries one uid from the moment it
 *  is typed, on the till and on the server alike, so whether a line went out is
 *  looked up and never guessed. */

type Line = { uid: string; qty: number; discount?: number };

export type Change = {
  /** sent      typed here, and it turns out to have gone out
   *  sentOld   went out before it was changed here
   *  elsewhere sent from another device
   *  added     put on the bill from another device, not sent yet
   *  edited    not sent yet, and changed on another device
   *  voided    was sent, taken off since
   *  gone      taken off elsewhere before it was sent; it stays on this panel */
  kind: "sent" | "sentOld" | "elsewhere" | "added" | "edited" | "voided" | "gone";
  name: string;
  qty: number;
};

const named = (l: { name: string; size: string | null }) => (l.size ? `${l.name} · ${l.size}` : l.name);

/** `seen` is the order as this till last knew it, `now` as it is. What was sent
 *  leaves the cart, what was not stays in it. */
export function mergeOrder<L extends Line>(o: {
  cart: L[];
  seen: ActiveOrder;
  now: ActiveOrder;
  toLine: (l: ActiveLine) => L | null;
  keyOf: (l: L) => string;
  nameOf: (l: L) => string;
  newUid: () => string;
}): { cart: L[]; changes: Change[] } {
  const { seen, now, toLine, keyOf, nameOf } = o;
  const changes: Change[] = [];
  const was = new Map(seen.lines.map((l) => [l.uid, l]));
  const is = new Map(now.lines.map((l) => [l.uid, l]));
  const same = (a: L, b: L | null) => b !== null && keyOf(a) === keyOf(b);
  const oldVoids = new Set(seen.cancelled_lines.map((v) => `${v.at}|${named(v)}`));
  const voids = now.cancelled_lines.filter((v) => !oldVoids.has(`${v.at}|${named(v)}`));
  const cart: L[] = [];

  for (const mine of o.cart) {
    const there = is.get(mine.uid);
    if (there?.sent_batch) {
      // Taken off again since: it still went out, so it is not sent once more.
      const off = voids.filter((v) => v.sent_batch === there.sent_batch && named(v) === named(there)).reduce((n, v) => n + Number(v.quantity), 0);
      const went = Number(there.quantity) + off;
      const alike = same(mine, toLine(there));
      changes.push({ kind: alike ? "sent" : "sentOld", name: named(there), qty: went });
      // The discount went out with the line; what is left is at the full price.
      if (alike && mine.qty > went) cart.push({ ...mine, uid: o.newUid(), qty: mine.qty - went, discount: 0 });
      continue;
    }
    const before = was.get(mine.uid);
    if (there) {
      // Not touched here, so the other device's version is the newer one.
      const old = before ? toLine(before) : null;
      const untouched = before !== undefined && same(mine, old) && mine.qty === Number(before.quantity);
      const theirs = untouched ? toLine(there) : null;
      if (theirs && !(same(theirs, mine) && theirs.qty === mine.qty)) changes.push({ kind: "edited", name: named(there), qty: theirs.qty });
      cart.push(theirs || mine);
      continue;
    }
    const off = voids.findIndex((v) => v.sent_batch > seen.sent_batches && named(v) === nameOf(mine) && Number(v.quantity) >= mine.qty);
    if (off >= 0) {
      const [v] = voids.splice(off, 1);
      changes.push({ kind: "voided", name: named(v), qty: Number(v.quantity) });
      continue;
    }
    if (before) changes.push({ kind: "gone", name: nameOf(mine), qty: mine.qty });
    cart.push(mine);
  }

  const here = new Set(o.cart.map((l) => l.uid));
  for (const l of now.lines) {
    if (here.has(l.uid ?? "")) continue;
    const before = was.get(l.uid);
    if (l.sent_batch) {
      if (!before?.sent_batch) changes.push({ kind: "elsewhere", name: named(l), qty: Number(l.quantity) });
    } else if (!before) {
      const line = toLine(l);
      if (line) cart.push(line);
      changes.push({ kind: "added", name: named(l), qty: Number(l.quantity) });
    }
  }
  for (const l of seen.lines) {
    if (!l.sent_batch) continue;
    const left = Number(is.get(l.uid)?.quantity ?? 0);
    if (left < Number(l.quantity)) changes.push({ kind: "voided", name: named(l), qty: Number(l.quantity) - left });
  }
  return { cart, changes };
}

/** What is left of `cart` once `gone` is taken out of it, line by line on
 *  `key`. For answers that name their lines without a uid. */
export function takeOut<L extends Line>(cart: L[], key: (l: L) => string, gone: { key: string; qty: number }[], newUid: () => string): L[] {
  const pool = new Map<string, number>();
  for (const g of gone) pool.set(g.key, (pool.get(g.key) ?? 0) + g.qty);
  const left: L[] = [];
  for (const l of cart) {
    const k = key(l);
    const take = Math.min(l.qty, pool.get(k) ?? 0);
    if (take > 0) pool.set(k, pool.get(k)! - take);
    if (l.qty > take) left.push(take > 0 ? { ...l, uid: newUid(), qty: l.qty - take, discount: 0 } : l);
  }
  return left;
}

export const listItems = (rows: { name: string; qty: number }[]) => rows.map((r) => `${r.qty}×\u00a0${r.name}`).join(", ");

/** What changed beside the items, "" when nothing did: the table, the name, the
 *  kind of order, the price. `mine` is what stands on this panel; what was typed
 *  here stays there, and it is said that it is not saved. `own`: this till's own
 *  save may have done it, so another device is only named when it was one. */
export function fieldsText(o: { title: string; seen: ActiveOrder; now: ActiveOrder; mine: { table: string; guest: string }; own: boolean; lang: Lang }): string {
  const { title, seen, now, mine, own, lang } = o;
  const say = (id: string, en: string) => (lang === "en" ? en : id);
  const from = (byUs: boolean) => (byUs ? "." : say(", diubah dari perangkat lain.", " on another device."));
  const name = (v: string | null) => (v ?? "").trim();
  const out: string[] = [];
  const unsaved: string[] = [];
  if (now.order_type !== seen.order_type) {
    const kind = serviceLabel(now.order_type, lang);
    out.push(say(`${title} jadi ${kind}`, `${title} is now ${kind}`) + from(own));
  }
  if (!sameTable(now.table_label, seen.table_label)) {
    const here = sameTable(mine.table, now.table_label);
    const at = name(now.table_label);
    out.push((at ? say(`${title} pindah ke ${tableName(at, lang)}`, `${title} moved to ${tableName(at, lang)}`) : say(`${title} sekarang tanpa meja`, `${title} has no table now`)) + from(own && here));
    if (!here && name(mine.table) && !sameTable(mine.table, seen.table_label)) unsaved.push(name(mine.table));
  }
  if (name(now.guest_name) !== name(seen.guest_name)) {
    const here = name(mine.guest) === name(now.guest_name);
    const who = name(now.guest_name);
    out.push((who ? say(`Namanya jadi ${who}`, `The name is now ${who}`) : say("Namanya dihapus", "The name was removed")) + from(own && here));
    if (!here && name(mine.guest) && name(mine.guest) !== name(seen.guest_name)) unsaved.push(name(mine.guest));
  }
  if (unsaved.length) out.push(say(`Yang kamu tulis di sini (${unsaved.join(", ")}) belum disimpan.`, `What you typed here (${unsaved.join(", ")}) is not saved.`));
  return out.join(" ");
}

/** The changes in the cashier's words, one short sentence each. `fields` is what
 *  changed beside the items (`fieldsText`); `total` the bill's new total, if it has one. */
export function changesText(title: string, changes: Change[], lang: Lang, fields = "", total: string | null = null): string {
  const say: Record<Change["kind"], [string, string]> = {
    sent: ["sudah terkirim tadi, tidak dikirim dua kali.", "already went out, not sent twice."],
    sentOld: ["sudah terkirim sebelum diubah di sini.", "went out before it was changed here."],
    elsewhere: ["dikirim dari perangkat lain.", "sent from another device."],
    added: ["ditambah dari perangkat lain.", "added from another device."],
    edited: ["diubah dari perangkat lain.", "changed on another device."],
    voided: ["sudah dibatalkan.", "has been voided."],
    gone: ["dihapus di perangkat lain, di sini masih ada.", "removed on another device, still here."],
  };
  const parts = (Object.keys(say) as Change["kind"][]).flatMap((kind) => {
    const rows = changes.filter((c) => c.kind === kind);
    return rows.length ? [`${listItems(rows)} ${say[kind][lang === "en" ? 1 : 0]}`] : [];
  });
  if (parts.length) return [fields, `${title}: ${parts.join(" ")}`].filter(Boolean).join(" ");
  if (fields) return fields;
  if (total) return lang === "en" ? `The total of ${title} is now ${formatRupiah(total)}, the items are the same.` : `Total ${title} sekarang ${formatRupiah(total)}, isinya tetap sama.`;
  return lang === "en" ? `${title} was reloaded, the items are the same.` : `${title} dimuat ulang, isinya tetap sama.`;
}
