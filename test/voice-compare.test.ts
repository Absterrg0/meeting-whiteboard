/** How much the live and the final transcript of a call differ (src/voice/compare.ts). */
import { describe, expect, it } from "vitest";
import { transcriptChange } from "../src/voice/compare.js";

describe("live against final transcript", () => {
  it("counts changed words per speaker, ignoring case, punctuation and where lines break", () => {
    const live = [
      { speaker: "Tamsin", text: "Then 4.2 moves to next Monday." },
      { speaker: "Okello", text: "will do today" },
      { speaker: "Tamsin", text: "Okello, can you update the release calendar?" },
    ];
    // The same words in two lines instead of three, with other punctuation: no change.
    const same = [
      { speaker: "Tamsin", text: "Then 4.2 moves to next Monday, Okello can you update the release calendar" },
      { speaker: "Okello", text: "Will do, today." },
    ];
    expect(transcriptChange(live, same)).toEqual({ words: 16, otherWords: 16, changed: 0, rate: 0 });
    // One word heard differently and one dropped.
    const other = [
      { speaker: "Tamsin", text: "Then 4.2 moves to next Sunday. Okello, can you update the calendar?" },
      { speaker: "Okello", text: "Will do, today." },
    ];
    expect(transcriptChange(live, other)).toMatchObject({ words: 16, otherWords: 15, changed: 2, rate: 2 / 16 });
  });

  it("a speaker missing from one side counts in full; Hindi is compared word by word", () => {
    expect(transcriptChange([{ speaker: "Tamsin", text: "one two three" }], [])).toEqual({ words: 3, otherWords: 0, changed: 3, rate: 1 });
    expect(transcriptChange([], [])).toEqual({ words: 0, otherWords: 0, changed: 0, rate: 0 });
    const c = transcriptChange([{ speaker: "A", text: "हम अगले सोमवार को रिलीज़ करेंगे" }], [{ speaker: "A", text: "हम अगले मंगलवार को रिलीज़ करेंगे।" }]);
    expect(c).toMatchObject({ words: 6, changed: 1 });
  });
});
