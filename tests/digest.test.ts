import { describe, it, expect } from "vitest";
import { computeSha256 } from "../src/lib/digest";

describe("computeSha256", () => {
  it("computes the standard SHA-256 of an empty input", () => {
    expect(computeSha256("")).toBe(
      "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
  });

  it("computes the standard SHA-256 of 'abc'", () => {
    expect(computeSha256("abc")).toBe(
      "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });

  it("accepts Uint8Array input", () => {
    const bytes = new TextEncoder().encode("abc");
    expect(computeSha256(bytes)).toBe(
      "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });

  it("returns the sha256:{hex} prefix", () => {
    const result = computeSha256("anything");
    expect(result).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
});
