import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssignedUserStory, QaReview } from "@ai-qa-assistant/shared";
import { createQaReviewWorkbook, createQaReviewsWorkbook, exportQaReviewToExcel } from "./excel-export";

const review: QaReview = {
  userStory: {
    id: "STORY-12",
    title: "Update profile",
    description: "As a user, I can update my profile.",
    acceptanceCriteria: ["Name is required."],
  },
  gaps: [
    {
      id: "STORY-12-gap-1",
      title: "Name length is unspecified",
      description: "No minimum or maximum name length is stated.",
      severity: "medium",
      clarificationQuestion: "What name length limits should apply?",
    },
  ],
  scenarios: [
    {
      id: "STORY-12-scenario-1",
      title: "Valid profile update",
      description: "Update a profile with a valid name.",
      category: "positive",
      requiresClarification: false,
    },
  ],
  testCases: [
    {
      id: "STORY-12-test-1",
      scenarioId: "STORY-12-scenario-1",
      title: "Save a profile with a name",
      steps: ["Enter a name.", "Save the profile."],
      expectedResult: "The profile is saved.",
      category: "positive",
      status: "draft",
    },
  ],
  analysis: {
    summary: "Profiles can be updated with a name.",
    gaps: [],
    businessRules: ["Name is required."],
    dependencies: [],
    validations: [],
    missingRequirements: [],
    ambiguities: [],
    questions: [],
    risks: [],
    recommendations: [],
  },
  status: "draft",
};

const testCaseHeaders = [
  "Test Case ID",
  "User Story ID",
  "User Story Title",
  "Scenario ID",
  "Scenario",
  "Test Case Title",
  "Test Type",
  "Priority",
  "Preconditions",
  "Test Steps",
  "Test Data",
  "Expected Result",
  "Actual Result",
  "Execution Status",
  "Requirement Reference",
  "QA Comments",
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Excel export", () => {
  it("exports the current review with required worksheets, test fields, and formatting", async () => {
    const workbook = await createQaReviewWorkbook(review);
    const testCases = workbook.getWorksheet("Test Cases");
    const gaps = workbook.getWorksheet("Requirement Gaps");
    const scenarios = workbook.getWorksheet("Test Scenarios");
    const analysis = workbook.getWorksheet("Requirement Analysis");

    expect(workbook.worksheets.map((worksheet) => worksheet.name)).toEqual([
      "User Stories",
      "Requirement Analysis",
      "Test Scenarios",
      "Test Cases",
      "Requirement Gaps",
    ]);
    expect(testCaseHeaders.map((_, index) => testCases?.getRow(1).getCell(index + 1).value)).toEqual(
      testCaseHeaders,
    );
    expect(
      testCaseHeaders.map((_, index) => testCases?.getRow(2).getCell(index + 1).value),
    ).toEqual([
      "STORY-12-test-1",
      "STORY-12",
      "Update profile",
      "STORY-12-scenario-1",
      "Valid profile update",
      "Save a profile with a name",
      "positive",
      "",
      "",
      "Enter a name.\nSave the profile.",
      "",
      "The profile is saved.",
      "",
      "Not Run",
      "",
      "",
    ]);
    expect(gaps?.getCell(2, 7).value).toBe("What name length limits should apply?");
    expect(scenarios?.getCell(2, 1).value).toBe("STORY-12");
    expect(scenarios?.getCell(2, 4).value).toBe("Valid profile update");
    expect(analysis?.getCell(2, 1).value).toBe("STORY-12");
    expect(analysis?.getCell(2, 4).value).toBe("Name is required.");

    expect(testCases?.autoFilter).toBeTruthy();
    expect(testCases?.views[0]).toMatchObject({ state: "frozen", ySplit: 1 });
    expect(testCases?.getColumn(9).width).toBeGreaterThan(30);
    expect(testCases?.getCell(1, 1).font.bold).toBe(true);

    const bytes = await workbook.xlsx.writeBuffer();
    expect(bytes.byteLength).toBeGreaterThan(0);
  });

  it("creates header-only sheets when the current review contains no generated rows", async () => {
    const emptyReview: QaReview = { ...review, gaps: [], scenarios: [], testCases: [] };
    const workbook = await createQaReviewWorkbook(emptyReview);

    expect(workbook.worksheets.map((worksheet) => worksheet.rowCount)).toEqual([2, 2, 1, 1, 1]);
    await expect(workbook.xlsx.writeBuffer()).resolves.toBeTruthy();
  });

  it("keeps bulk records story-scoped and includes selected stories with missing review data", async () => {
    const story: AssignedUserStory = {
      ...review.userStory,
      assignedTo: null,
      state: "Active",
      priority: null,
      iterationPath: null,
      workItemUrl: null,
      source: "mock",
      lastSyncedAt: null,
      metadata: {},
    };
    const secondStory: AssignedUserStory = {
      ...story,
      id: "STORY-13",
      title: "Delete profile",
    };
    const secondReview = {
      ...review,
      userStory: {
        ...review.userStory,
        id: "STORY-13",
        title: "Delete profile",
      },
      gaps: [],
      scenarios: review.scenarios.map((scenario) => ({
        ...scenario,
        id: "STORY-13-scenario-1",
      })),
      testCases: review.testCases.map((testCase) => ({
        ...testCase,
        id: "STORY-13-test-1",
        scenarioId: "STORY-13-scenario-1",
      })),
    };
    const workbook = await createQaReviewsWorkbook([
      { story, review },
      { story: secondStory, review: secondReview },
      { story: { ...secondStory, id: "STORY-14" }, review: null },
    ]);

    expect(workbook.getWorksheet("User Stories")?.getColumn(1).values).toContain("STORY-14");
    expect(workbook.getWorksheet("Test Cases")?.getColumn(2).values).toEqual([
      , "User Story ID", "STORY-12", "STORY-13",
    ]);
    expect(workbook.getWorksheet("Test Scenarios")?.getColumn(1).values).toEqual([
      , "User Story ID", "STORY-12", "STORY-13",
    ]);
    expect(workbook.getWorksheet("Requirement Gaps")?.getColumn(1).values).toEqual([
      , "User Story ID", "STORY-12",
    ]);
  });

  it("downloads an Excel file named for the current story", async () => {
    const createObjectURL = vi.fn(() => "blob:qa-review");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        expect(this.download).toBe("qa-review-STORY-12.xlsx");
      });

    await exportQaReviewToExcel(review);

    expect(createObjectURL).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
    );
    expect(click).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:qa-review");
  });
});
