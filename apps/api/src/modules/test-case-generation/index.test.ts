import { describe, expect, it } from "vitest";
import type { UserStory } from "@ai-qa-assistant/shared";
import { generateTestCases } from "./index.js";

const story: UserStory = {
  id: "STORY-2",
  title: "Update profile",
  description: "As a user, I can update my profile.",
  acceptanceCriteria: ["Name is required.", "Email must be valid."],
};

describe("generateTestCases", () => {
  it("creates one draft test case for each acceptance criterion", () => {
    const cases = generateTestCases(story);

    expect(cases).toHaveLength(2);
    expect(cases[0]).toMatchObject({
      id: "STORY-2-test-1",
      expectedResult: "Name is required.",
      status: "draft",
    });
    expect(cases[1].expectedResult).toBe("Email must be valid.");
  });

  it("returns no cases when the story has no acceptance criteria", () => {
    expect(generateTestCases({ ...story, acceptanceCriteria: [] })).toEqual([]);
  });
});
