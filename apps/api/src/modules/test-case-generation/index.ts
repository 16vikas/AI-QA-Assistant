import type { TestCase, UserStory } from "@ai-qa-assistant/shared";

export function generateTestCases(story: UserStory): TestCase[] {
  return story.acceptanceCriteria.map((criterion, index) => {
    const number = index + 1;

    return {
      id: `${story.id}-test-${number}`,
      scenarioId: `${story.id}-scenario-${number}`,
      title: `Verify acceptance criterion ${number}`,
      steps: [
        "Open the feature described by the user story.",
        `Perform the behavior described by: ${criterion}`,
      ],
      expectedResult: criterion,
      category: "positive",
      status: "draft",
    };
  });
}
