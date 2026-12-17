/* Detecção local de balões de fala e caixas de legenda claras.
 *
 * A página é analisada no próprio aparelho, reduzida em canvas. Procuramos
 * componentes conexos claros e pouco saturados, com formato/tamanho de balão,
 * contorno escuro em parte do perímetro e pixels escuros de texto no interior.
 * Isso exclui a maior parte das calhas/fundo branco (componentes enormes ou
 * sem texto) e arte clara sem contorno. Balões coloridos, sem contorno ou com
 * texto muito claro podem não ser detectados; o leitor usa quadros como
 * fallback nesses casos.
 */
export interface BalloonBox { x: number; y: number; w: number; h: number; }

interface Candidate extends BalloonBox { score: number; }

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export function sortBalloonsInReadingOrder<T extends BalloonBox>(boxes: T[], rtl = false): T[] {
  const rows: T[][] = [];
  for (const box of [...boxes].sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2))) {
    const centerY = box.y + box.h / 2;
    const row = rows.find((items) => {
      const ref = items[0];
      const overlap = Math.min(box.y + box.h, ref.y + ref.h) - Math.max(box.y, ref.y);
      return overlap > Math.min(box.h, ref.h) * 0.35 ||
        Math.abs(centerY - (ref.y + ref.h / 2)) < Math.max(box.h, ref.h) * 0.55;
    });
    if (row) row.push(box); else rows.push([box]);
  }
  return rows
    .sort((a, b) => Math.min(...a.map((x) => x.y)) - Math.min(...b.map((x) => x.y)))
    .flatMap((row) => row.sort((a, b) => rtl ? b.x - a.x : a.x - b.x));
}

export function detectBalloonsInPixels(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  rtl = false,
): BalloonBox[] {
  if (!width || !height || data.length < width * height * 4) return [];

  const total = width * height;
  const light = new Uint8Array(total);
  const dark = new Uint8Array(total);
  for (let p = 0, i = 0; p < total; p++, i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const min = Math.min(r, g, b), max = Math.max(r, g, b);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    // Branco/creme claro. O limite de saturação evita céu, pele e arte colorida.
    if (min >= 184 && max - min <= 48 && lum >= 204) light[p] = 1;
    // Texto/contorno: escuro e não fortemente colorido.
    if (lum <= 118 && max - min <= 96) dark[p] = 1;
  }

  const visited = new Uint8Array(total);
  const stack = new Int32Array(total);
  const componentPixels = new Int32Array(total);
  const candidates: Candidate[] = [];

  for (let seed = 0; seed < total; seed++) {
    if (!light[seed] || visited[seed]) continue;
    let sp = 0;
    stack[sp++] = seed;
    visited[seed] = 1;
    let area = 0, minX = width, minY = height, maxX = -1, maxY = -1;
    let perimeter = 0, darkPerimeter = 0;
    let touchLeft = false, touchRight = false, touchTop = false, touchBottom = false;

    while (sp > 0) {
      const p = stack[--sp];
      const x = p % width, y = (p / width) | 0;
      componentPixels[area] = p;
      area++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x <= 1) touchLeft = true;
      if (x >= width - 2) touchRight = true;
      if (y <= 1) touchTop = true;
      if (y >= height - 2) touchBottom = true;

      // 4-vizinhança: texto dentro do balão vira "buraco", mas o branco ao
      // redor das letras continua conectado.
      if (x > 0) {
        const q = p - 1;
        if (light[q]) { if (!visited[q]) { visited[q] = 1; stack[sp++] = q; } }
        else { perimeter++; if (dark[q]) darkPerimeter++; }
      } else perimeter++;
      if (x + 1 < width) {
        const q = p + 1;
        if (light[q]) { if (!visited[q]) { visited[q] = 1; stack[sp++] = q; } }
        else { perimeter++; if (dark[q]) darkPerimeter++; }
      } else perimeter++;
      if (y > 0) {
        const q = p - width;
        if (light[q]) { if (!visited[q]) { visited[q] = 1; stack[sp++] = q; } }
        else { perimeter++; if (dark[q]) darkPerimeter++; }
      } else perimeter++;
      if (y + 1 < height) {
        const q = p + width;
        if (light[q]) { if (!visited[q]) { visited[q] = 1; stack[sp++] = q; } }
        else { perimeter++; if (dark[q]) darkPerimeter++; }
      } else perimeter++;
    }

    // Apara protrusões finas (principalmente o rabicho) para o zoom enquadrar
    // o corpo do balão, não a ponta que aponta para quem fala.
    if ((maxX - minX + 1) / width >= 0.04 && (maxX - minX + 1) / width <= 0.90 &&
        (maxY - minY + 1) / height >= 0.015 && (maxY - minY + 1) / height <= 0.60 &&
        area / total >= 0.0005) {
      const rowCounts = new Int32Array(height);
      const colCounts = new Int32Array(width);
      for (let i = 0; i < area; i++) {
        const p = componentPixels[i];
        rowCounts[(p / width) | 0]++;
        colCounts[p % width]++;
      }
      let changed = true;
      while (changed && maxX > minX && maxY > minY) {
        changed = false;
        const rowThreshold = Math.max(3, (maxX - minX + 1) * 0.07);
        const colThreshold = Math.max(3, (maxY - minY + 1) * 0.07);
        while (maxY > minY && rowCounts[minY] < rowThreshold) { minY++; changed = true; }
        while (maxY > minY && rowCounts[maxY] < rowThreshold) { maxY--; changed = true; }
        while (maxX > minX && colCounts[minX] < colThreshold) { minX++; changed = true; }
        while (maxX > minX && colCounts[maxX] < colThreshold) { maxX--; changed = true; }
      }
      let coreArea = 0;
      for (let i = 0; i < area; i++) {
        const p = componentPixels[i], x = p % width, y = (p / width) | 0;
        if (x >= minX && x <= maxX && y >= minY && y <= maxY) coreArea++;
      }
      area = coreArea;
      touchLeft = minX <= 1; touchRight = maxX >= width - 2;
      touchTop = minY <= 1; touchBottom = maxY >= height - 2;
    }

    const boxW = maxX - minX + 1, boxH = maxY - minY + 1;
    const relW = boxW / width, relH = boxH / height;
    const bboxArea = boxW * boxH;
    const fill = area / bboxArea;
    const aspect = boxW / boxH;
    const touches = Number(touchLeft) + Number(touchRight) + Number(touchTop) + Number(touchBottom);

    if (relW < 0.052 || relW > 0.80 || relH < 0.020 || relH > 0.48) continue;
    if (area / total < 0.0007 || area / total > 0.20) continue;
    if (fill < 0.40 || fill > 0.995 || aspect < 0.26 || aspect > 11) continue;
    // Fundo/calhas costumam tocar vários lados. Um balão cortado pela borda
    // pode tocar um lado, mas não deve ocupar uma faixa larga da página.
    if (touches >= 2) continue;
    if (touches === 1 && (relW > 0.58 || relH > 0.34)) continue;

    const outlineRatio = perimeter ? darkPerimeter / perimeter : 0;
    if (outlineRatio < 0.10) continue;

    // Texto no interior, afastado do contorno para não contar a própria borda.
    const insetX = Math.max(2, Math.round(boxW * 0.07));
    const insetY = Math.max(2, Math.round(boxH * 0.10));
    let textPixels = 0;
    for (let y = minY + insetY; y <= maxY - insetY; y++) {
      const row = y * width;
      for (let x = minX + insetX; x <= maxX - insetX; x++) if (dark[row + x]) textPixels++;
    }
    const textRatio = textPixels / bboxArea;
    if (textPixels < Math.max(10, bboxArea * 0.005) || textRatio > 0.32) continue;

    const marginX = 0.008, marginY = 0.006;
    const x = clamp01(minX / width - marginX);
    const y = clamp01(minY / height - marginY);
    const right = clamp01((maxX + 1) / width + marginX);
    const bottom = clamp01((maxY + 1) / height + marginY);
    candidates.push({
      x, y, w: right - x, h: bottom - y,
      score: fill + Math.min(0.35, outlineRatio) + Math.min(0.25, textRatio * 2),
    });
  }

  // Remove duplicatas/nested boxes, mantendo a candidata mais convincente.
  const kept: Candidate[] = [];
  for (const candidate of candidates.sort((a, b) => b.score - a.score)) {
    const duplicate = kept.some((other) => {
      const ix = Math.max(0, Math.min(candidate.x + candidate.w, other.x + other.w) - Math.max(candidate.x, other.x));
      const iy = Math.max(0, Math.min(candidate.y + candidate.h, other.y + other.h) - Math.max(candidate.y, other.y));
      const intersection = ix * iy;
      const union = candidate.w * candidate.h + other.w * other.h - intersection;
      return union > 0 && intersection / union > 0.55;
    });
    if (!duplicate) kept.push(candidate);
    if (kept.length >= 30) break;
  }

  return sortBalloonsInReadingOrder(kept, rtl)
    .map(({ x, y, w, h }) => ({ x, y, w, h }));
}

export async function detectBalloons(img: HTMLImageElement, rtl = false): Promise<BalloonBox[]> {
  try {
    if (!img.naturalWidth || !img.naturalHeight) await img.decode();
    const width = Math.min(900, img.naturalWidth);
    const height = Math.max(1, Math.round((width * img.naturalHeight) / img.naturalWidth));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return [];
    ctx.drawImage(img, 0, 0, width, height);
    return detectBalloonsInPixels(ctx.getImageData(0, 0, width, height).data, width, height, rtl);
  } catch {
    return [];
  }
}
