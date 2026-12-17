import { describe, expect, it } from "vitest";
import { naturalCompare, parseFileName } from "./index.js";
describe("parseFileName", () => {
  it("Batman (2016) #050", () => { const p = parseFileName("Batman (2016) #050.cbz"); expect(p).toMatchObject({ series: "Batman", number: 50, year: 2016 }); });
  it("One Piece v01", () => { expect(parseFileName("One Piece v01.cbz")).toMatchObject({ series: "One Piece", volume: 1 }); });
  it("Saga - Chapter 12", () => { expect(parseFileName("Saga - Chapter 12.cbz")).toMatchObject({ series: "Saga", number: 12 }); });
  it("sem número", () => { expect(parseFileName("Watchmen.pdf").series).toBe("Watchmen"); });
});
describe("naturalCompare", () => {
  it("page2 < page10", () => { expect(["page10.jpg","page2.jpg","page1.jpg"].sort(naturalCompare)).toEqual(["page1.jpg","page2.jpg","page10.jpg"]); });
});
