/** What kind of place it is: chosen from a list at registration, a free word in the settings.
 * The stored word stays the one from the list; people read it in their own language. */
export const BUSINESS_TYPES = [
  { value: "cafe", id: "Kafe", en: "Cafe" },
  { value: "warung", id: "Warung", en: "Eatery" },
  { value: "toko", id: "Toko", en: "Shop" },
  { value: "lainnya", id: "Lainnya", en: "Other" },
] as const;

export function businessTypeWord(stored: string, isEn: boolean): string {
  const known = BUSINESS_TYPES.find((b) => b.value === stored);
  return known ? (isEn ? known.en : known.id) : stored;
}

/** A word from the list, typed again, is the stored one again; anything else is kept as typed. */
export function businessTypeStored(typed: string): string {
  return BUSINESS_TYPES.find((b) => b.id === typed || b.en === typed)?.value ?? typed;
}
