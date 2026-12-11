import { describe, expect, it } from "vitest";
import { selectIncrementalReadingRange } from "./readingRange";

describe("selección incremental de lecturas", () => {
  it("usa la última lectura del periodo como final y la vigente antes de su inicio como inicial", () => {
    expect(selectIncrementalReadingRange(
      ["2026-04-22", "2026-08-18", "2026-11-25"],
      "2026-11-25",
      "2027-04-30",
    )).toEqual({ startDate: "2026-08-18", endDate: "2026-11-25" });
  });

  it("mantiene la lectura de la frontera inicial aunque haya lecturas intermedias", () => {
    expect(selectIncrementalReadingRange(
      ["2026-08-18", "2026-11-25", "2027-01-20"],
      "2026-08-18",
      "2027-04-30",
    )).toEqual({ startDate: "2026-08-18", endDate: "2027-01-20" });
  });

  it("indica cuando falta la lectura anterior", () => {
    expect(selectIncrementalReadingRange(["2026-11-25"], "2026-11-01", "2027-04-30"))
      .toEqual({ startDate: null, endDate: "2026-11-25" });
  });
});
