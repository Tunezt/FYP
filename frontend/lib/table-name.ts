/** A table's name without the word "Meja"/"Table" in front. "Tablet 1" stays whole.
 *  The server and the slips use the same rule: `bare_table` in backend/app/services/bills.py. */
export const bareTable = (label: string | null | undefined): string => (label ?? "").trim().replace(/^(?:meja|table)(?![a-z])\s*[:.#-]?\s*/i, "").trim();
