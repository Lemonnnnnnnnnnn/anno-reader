// @vitest-environment node
import { describe, it, expect } from "vitest";
import { encodeLines, mergeFile, monthOf, parseLines, recordsPath, sortByU, type RecordLine } from "../records";

const line = (over: Partial<RecordLine> & { t: RecordLine["t"]; id: string; u: number }): RecordLine => ({
  d: 0,
  c: {},
  ...over,
});

describe("records", () => {
  it("round-trips lines", () => {
    const lines = [
      line({ t: "notes", id: "n1", u: 100, c: { content: "hi" } }),
      line({ t: "bookshelf", id: "b1", u: 200, d: 1 }),
    ];
    expect(parseLines(encodeLines(lines))).toEqual(lines);
  });

  it("encodes an empty list as an empty string", () => {
    expect(encodeLines([])).toBe("");
  });

  it("skips malformed lines instead of failing the file", () => {
    const text = [
      "not json",
      JSON.stringify({ t: "nope", id: "x", u: 1 }),
      JSON.stringify({ t: "notes", id: "", u: 1 }),
      JSON.stringify({ t: "notes", id: "ok", u: "bad" }),
      JSON.stringify({ t: "notes", id: "ok", u: 5 }),
      "",
    ].join("\n");
    expect(parseLines(text)).toEqual([line({ t: "notes", id: "ok", u: 5 })]);
  });

  it("normalises d to 0/1 and c to an object", () => {
    const [l] = parseLines(JSON.stringify({ t: "notes", id: "a", u: 1, d: true, c: [1, 2] }));
    expect(l.d).toBe(0);
    expect(l.c).toEqual({});
  });

  it("monthOf uses the line's own timestamp", () => {
    const l = line({ t: "notes", id: "a", u: new Date(2026, 0, 15).getTime() });
    expect(monthOf(l)).toBe("2026-01");
    expect(recordsPath("abcd", l)).toBe("records/abcd/2026-01.jsonl");
  });

  it("mergeFile keeps the newest per key and appends new ones", () => {
    const existing = encodeLines([
      line({ t: "notes", id: "a", u: 1, c: { v: 1 } }),
      line({ t: "notes", id: "b", u: 1, c: { v: 1 } }),
    ]);
    const merged = parseLines(
      mergeFile(existing, [
        line({ t: "notes", id: "a", u: 2, c: { v: 2 } }),
        line({ t: "notes", id: "c", u: 3, c: { v: 3 } }),
      ]),
    );
    const byId = Object.fromEntries(merged.map((l) => [l.id, l]));
    expect(byId.a.u).toBe(2);
    expect(byId.a.c).toEqual({ v: 2 });
    expect(byId.b.u).toBe(1);
    expect(byId.c.u).toBe(3);
    expect(merged).toHaveLength(3);
  });

  it("mergeFile with an equal u prefers the incoming line (same content, idempotent)", () => {
    const existing = encodeLines([line({ t: "notes", id: "a", u: 5, c: { v: 1 } })]);
    const merged = parseLines(mergeFile(existing, [line({ t: "notes", id: "a", u: 5, c: { v: 2 } })]));
    expect(merged[0].c).toEqual({ v: 2 });
  });

  it("sortByU is stable and does not mutate", () => {
    const input = [line({ t: "notes", id: "c", u: 3 }), line({ t: "notes", id: "a", u: 1 }), line({ t: "notes", id: "b", u: 2 })];
    expect(sortByU(input).map((l) => l.id)).toEqual(["a", "b", "c"]);
    expect(input[0].id).toBe("c");
  });
});
