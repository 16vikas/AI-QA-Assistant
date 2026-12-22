import type { RequirementGap, UserStory } from "@ai-qa-assistant/shared";

export function analyzeRequirement(story: UserStory): RequirementGap[] {
  if (story.acceptanceCriteria.length > 0) {
    return [];
  }

  return [
    {
      id: `${story.id}-missing-acceptance-criteria`,
      title: "Acceptance criteria are missing",
      description: "Add observable acceptance criteria so the requirement can be verified.",
      severity: "high",
      clarificationQuestion: "What observable acceptance criteria should define completion?",
    },
  ];
}
