import { describe, expect, it } from "vitest";
import { detectBalloonsInPixels, sortBalloonsInReadingOrder } from "./balloons";

type RGB = [number, number, number];
const BLACK: RGB = [12, 12, 16];
const WHITE: RGB = [252, 252, 250];

class Page {
  data: Uint8ClampedArray;
  constructor(public width = 600, public height = 900, bg: RGB = [245, 245, 240]) {
    this.data = new Uint8ClampedArray(width * height * 4);
    this.rect(0, 0, width, height, bg);
  }
  set(x: number, y: number, [r, g, b]: RGB) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const i = (y * this.width + x) * 4;
    this.data[i] = r; this.data[i + 1] = g; this.data[i + 2] = b; this.data[i + 3] = 255;
  }
  rect(x: number, y: number, w: number, h: number, color: RGB) {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) this.set(xx, yy, color);
  }
  panel(x: number, y: number, w: number, h: number, color: RGB) {
    this.rect(x, y, w, h, BLACK);
    this.rect(x + 5, y + 5, w - 10, h - 10, color);
  }
  text(cx: number, cy: number, lines = 3, lineW = 72) {
    for (let line = 0; line < lines; line++) {
      const y = cy + (line - (lines - 1) / 2) * 18;
      // Barrinhas irregulares simulam palavras/letras sem depender de fonte.
      let x = cx - lineW / 2;
      for (const word of [18, 11, 24, 14]) {
        this.rect(Math.round(x), Math.round(y), word, 7, BLACK);
        x += word + 7;
        if (x > cx + lineW / 2) break;
      }
    }
  }
  ellipseBalloon(cx: number, cy: number, rx: number, ry: number) {
    for (let y = cy - ry - 3; y <= cy + ry + 3; y++) {
      for (let x = cx - rx - 3; x <= cx + rx + 3; x++) {
        const outer = ((x - cx) / (rx + 3)) ** 2 + ((y - cy) / (ry + 3)) ** 2;
        const inner = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
        if (outer <= 1) this.set(x, y, inner <= 1 ? WHITE : BLACK);
      }
    }
    // Rabicho simples saindo da parte inferior.
    for (let i = 0; i < 42; i++) {
      this.rect(cx + 18 + i, cy + ry - 4 + i, 5, 5, BLACK);
      this.rect(cx + 24 + i, cy + ry - 4 + i, 4, 4, WHITE);
    }
    this.text(cx, cy, 3, Math.min(110, rx * 1.25));
  }
  caption(x: number, y: number, w: number, h: number) {
    this.rect(x, y, w, h, BLACK);
    this.rect(x + 4, y + 4, w - 8, h - 8, [250, 246, 226]);
    this.text(x + w / 2, y + h / 2, 2, w * 0.68);
  }
  detect(rtl = false) {
    return detectBalloonsInPixels(this.data, this.width, this.height, rtl);
  }
}

function expectBoxNear(box: any, x: number, y: number, w: number, h: number) {
  expect(box.x).toBeCloseTo(x, 1);
  expect(box.y).toBeCloseTo(y, 1);
  expect(box.w).toBeCloseTo(w, 1);
  expect(box.h).toBeCloseTo(h, 1);
}

describe("detector de balões", () => {
  it("detecta balões elípticos e legenda, ignorando fundo/calhas brancas", () => {
    const page = new Page();
    page.panel(35, 35, 530, 390, [64, 112, 190]);
    page.panel(35, 465, 530, 390, [190, 74, 62]);
    page.ellipseBalloon(185, 150, 105, 62);
    page.ellipseBalloon(425, 285, 88, 54);
    page.caption(70, 505, 250, 72);

    const boxes = page.detect();
    expect(boxes).toHaveLength(3);
    expectBoxNear(boxes[0], 77 / 600, 85 / 900, 216 / 600, 130 / 900);
    expectBoxNear(boxes[1], 334 / 600, 228 / 900, 182 / 600, 114 / 900);
    expectBoxNear(boxes[2], 70 / 600, 505 / 900, 250 / 600, 72 / 900);
  });

  it("não transforma página/fundo branco sem balão em zoom de balão", () => {
    const page = new Page();
    page.panel(40, 40, 520, 820, [82, 150, 92]);
    page.rect(90, 110, 180, 120, WHITE); // área clara sem texto/contorno completo
    expect(page.detect()).toEqual([]);
  });

  it("aceita balão encostando em uma borda, sem aceitar a margem inteira", () => {
    const page = new Page();
    page.panel(25, 35, 550, 830, [45, 72, 140]);
    page.ellipseBalloon(92, 180, 92, 58); // encosta/corta na esquerda
    const boxes = page.detect();
    expect(boxes).toHaveLength(1);
    expect(boxes[0].x).toBeLessThan(0.02);
    expect(boxes[0].w).toBeGreaterThan(0.24);
  });

  it("ordena por faixas e inverte a horizontal em RTL", () => {
    const boxes = [
      { x: 0.58, y: 0.10, w: 0.30, h: 0.12 },
      { x: 0.08, y: 0.12, w: 0.30, h: 0.12 },
      { x: 0.20, y: 0.42, w: 0.30, h: 0.12 },
    ];
    expect(sortBalloonsInReadingOrder(boxes).map((b) => b.x)).toEqual([0.08, 0.58, 0.20]);
    expect(sortBalloonsInReadingOrder(boxes, true).map((b) => b.x)).toEqual([0.58, 0.08, 0.20]);
  });

  it("detecta ordem RTL numa página sintética", () => {
    const page = new Page();
    page.panel(30, 30, 540, 840, [70, 90, 170]);
    page.ellipseBalloon(165, 170, 95, 58);
    page.ellipseBalloon(440, 175, 95, 58);
    expect(page.detect().map((b) => Math.round(b.x * 10))).toEqual([1, 6]);
    expect(page.detect(true).map((b) => Math.round(b.x * 10))).toEqual([6, 1]);
  });
});
