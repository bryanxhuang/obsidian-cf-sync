import { describe, expect, it } from "vitest";
import { threeWayMergeText } from "../index.ts";

describe("3-Way Markdown Merge", () => {
  it("merges non-overlapping edits on separate lines cleanly", () => {
    const base = "# Todo\n- [ ] Milk\n- [ ] Bread\n- [ ] Eggs";
    const local = "# Todo\n- [x] Milk\n- [ ] Bread\n- [ ] Eggs";
    const remote = "# Todo\n- [ ] Milk\n- [ ] Bread\n- [x] Eggs";

    const res = threeWayMergeText(base, local, remote);
    expect(res.hasConflicts).toBe(false);
    expect(res.merged).toBe("# Todo\n- [x] Milk\n- [ ] Bread\n- [x] Eggs");
  });

  it("merges simultaneous appends cleanly", () => {
    const base = "# Daily Note\nMorning thoughts\n";
    const local = "# Daily Note\nMorning thoughts\n- Desktop line\n";
    const remote = "# Daily Note\nMorning thoughts\n- Mobile line\n";

    const res = threeWayMergeText(base, local, remote);
    expect(res.hasConflicts).toBe(false);
    expect(res.merged).toContain("- Desktop line");
    expect(res.merged).toContain("- Mobile line");
  });

  it("preserves both sides with conflict markers on overlapping same-line edits", () => {
    const base = "Meeting at 2pm";
    const local = "Meeting at 3pm";
    const remote = "Meeting at 4pm";

    const res = threeWayMergeText(base, local, remote);
    expect(res.hasConflicts).toBe(true);
    expect(res.merged).toContain("<<<<<<< LOCAL");
    expect(res.merged).toContain("Meeting at 3pm");
    expect(res.merged).toContain("Meeting at 4pm");
    expect(res.merged).toContain(">>>>>>> REMOTE");
  });
});
