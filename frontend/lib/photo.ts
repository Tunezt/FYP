// A photo picked in the browser, made small enough to send (till-1). A phone
// camera gives 3-12 MB; the vision model reads a nota just as well at 1600 px,
// and the café's connection does not have to carry the rest.

export type Photo = {
  base64: string;        // without the data: prefix
  mime: "image/jpeg";
  previewUrl: string;    // object URL of the original, for the thumbnail
  bytes: number;         // size actually sent
};

const MAX_SIDE = 1600;

import { cafeDay } from "@/lib/cafe-clock";
import { getActiveLang } from "@/lib/i18n";

/** Says in the owner's own language why a picture cannot be used. */
export class PhotoError extends Error {}

export async function readPhoto(file: File): Promise<Photo> {
  const en = getActiveLang() === "en";
  if (!file.type.startsWith("image/")) {
    throw new PhotoError(en ? "Choose an image file (JPG or PNG)." : "Pilih file foto (JPG atau PNG).");
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new PhotoError(
      en
        ? "This photo could not be opened in the browser — try retaking it with the standard camera."
        : "Foto ini tidak bisa dibuka di browser — coba foto ulang dengan kamera biasa."
    );
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new PhotoError(en ? "This browser cannot process the photo." : "Browser ini tidak bisa mengolah foto.");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return { base64, mime: "image/jpeg", previewUrl: URL.createObjectURL(file), bytes: Math.round((base64.length * 3) / 4) };
}

/** Today's date in the café as yyyy-mm-dd, whatever this device is set to. */
export function todayIso(): string {
  return cafeDay();
}
