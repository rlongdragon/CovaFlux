import { describe, expect, it } from "vitest";
import { parseTrustProxy } from "./env.js";

describe("parseTrustProxy", () => {
  it("accepts booleans, hop counts and proxy address lists", () => {
    expect(parseTrustProxy("false")).toBe(false);
    expect(parseTrustProxy("0")).toBe(false);
    expect(parseTrustProxy("true")).toBe(true);
    expect(parseTrustProxy(" TRUE ")).toBe(true);
    expect(parseTrustProxy("1")).toBe(1);
    expect(parseTrustProxy("2")).toBe(2);
    expect(parseTrustProxy("10.0.0.5")).toEqual(["10.0.0.5"]);
    expect(parseTrustProxy("172.16.0.0/12, 127.0.0.1,fd00::/8, ::1")).toEqual(["172.16.0.0/12", "127.0.0.1", "fd00::/8", "::1"]);
  });

  it("rejects anything else", () => {
    for (const value of ["", "yes", "-1", "1.5", "10.0.0.0/33", "fd00::/129", "10.0.0.0/8/8", "10.0.0.1,", "caddy", "10.0.0.256"]) {
      expect(parseTrustProxy(value), value).toBeUndefined();
    }
  });
});
