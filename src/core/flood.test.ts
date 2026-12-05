import { describe, expect, it } from "vitest";
import { floodedWindow } from "./flood.ts";

const windows = [
  { seconds: 60, maxMessages: 10 },
  { seconds: 600, maxMessages: 30 },
];

describe("floodedWindow", () => {
  it("lets a person typing quickly through", () => {
    expect(floodedWindow([10, 30], windows)).toBeNull();
  });
  it("catches a burst inside a minute", () => {
    expect(floodedWindow([11, 11], windows)).toEqual(windows[0]);
  });
  it("catches a slower loop over ten minutes", () => {
    expect(floodedWindow([4, 31], windows)).toEqual(windows[1]);
  });
});
