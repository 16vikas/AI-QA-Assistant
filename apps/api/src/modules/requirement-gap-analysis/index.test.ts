import { describe, expect, it } from "vitest";
import type { UserStory } from "@ai-qa-assistant/shared";
import { analyzeRequirement } from "./index.js";

const story: UserStory = {
  id: "STORY-1",
  title: "Update profile",
  description: "As a user, I can update my profile.",
  acceptanceCriteria: [],
};

describe("analyzeRequirement", () => {
  it("reports missing acceptance criteria", () => {
    expect(analyzeRequirement(story)).toEqual([
      expect.objectContaining({
        id: "STORY-1-missing-acceptance-criteria",
        severity: "high",
      }),
    ]);
  });

  it("does not report a gap when acceptance criteria exist", () => {
    expect(
      analyzeRequirement({ ...story, acceptanceCriteria: ["Name is required."] }),
    ).toEqual([]);
  });
});
