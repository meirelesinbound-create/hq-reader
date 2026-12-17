export interface ParsedName { series: string; number: number | null; volume: number | null; year: number | null; title: string; }
const clean = (s: string) => s.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
/** Extrai série/número/volume/ano de nomes comuns: "Batman (2016) #050", "One Piece v01", "Saga - Chapter 12". */
export function parseFileName(fileName: string): ParsedName {
  let base = fileName.replace(/\.(cbz|zip|cbr|rar|cb7|7z|cbt|tar|pdf|epub)$/i, "");
  base = clean(base.replace(/\[[^\]]*\]/g, " "));
  let year: number | null = null;
  const ym = base.match(/\((\d{4})\)/); if (ym) { year = +ym[1]; base = clean(base.replace(ym[0], " ")); }
  let number: number | null = null, volume: number | null = null;
  const patterns: [RegExp, "number" | "volume"][] = [
    [/#\s*(\d+(?:\.\d+)?)/, "number"],
    [/\b(?:chapter|capitulo|capítulo|ch\.?|issue|n[ºo]\.?)\s*(\d+(?:\.\d+)?)/i, "number"],
    [/\b(?:vol(?:ume)?\.?|v)\s*(\d+(?:\.\d+)?)/i, "volume"],
    [/\s-\s(\d+(?:\.\d+)?)\s*$/, "number"],
    [/\s(\d+(?:\.\d+)?)\s*$/, "number"],
  ];
  for (const [re, kind] of patterns) {
    const m = base.match(re);
    if (m) { if (kind === "number") number = parseFloat(m[1]); else volume = parseFloat(m[1]); base = clean(base.replace(m[0], " ")); if (kind === "number") break; }
  }
  const series = clean(base.replace(/[-–—:]+$/, "")) || "Sem série";
  const label = number != null ? `#${number}` : volume != null ? `v${volume}` : "";
  return { series, number, volume, year, title: label ? `${series} ${label}` : series };
}
/** Ordenação natural: page2 antes de page10. */
export function naturalCompare(a: string, b: string): number {
  const ax = a.toLowerCase().match(/(\d+|\D+)/g) ?? [], bx = b.toLowerCase().match(/(\d+|\D+)/g) ?? [];
  for (let i = 0; i < Math.min(ax.length, bx.length); i++) {
    const x = ax[i], y = bx[i];
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) { const d = +x - +y; if (d) return d; }
    else if (x !== y) return x < y ? -1 : 1;
  }
  return ax.length - bx.length;
}
export const IMAGE_EXT = /\.(jpe?g|png|webp|avif|gif|bmp)$/i;
export const isJunkEntry = (p: string) => /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db|desktop\.ini)(\/|$)/i.test(p) || p.startsWith(".");
export type BookStatus = "queued" | "processing" | "ready" | "error";
export interface BookDTO { id: number; seriesId: number; seriesName: string; title: string; number: number | null; volume: number | null; year: number | null; format: string; pageCount: number; status: BookStatus; error: string | null; createdAt: string; progressPage: number; progressState: string; }
export interface SeriesDTO { id: number; name: string; bookCount: number; coverBookId: number | null; }
