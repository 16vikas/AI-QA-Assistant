import type { Workbook } from "exceljs";
import type { AssignedUserStory, QaReview } from "@ai-qa-assistant/shared";

export interface ReviewExportEntry {
  story: AssignedUserStory;
  review: QaReview | null;
}

type ExportColumn = {
  header: string;
  key: string;
  width: number;
};

function addWorksheet(
  workbook: Workbook,
  name: string,
  columns: ExportColumn[],
  rows: Record<string, string>[],
): void {
  const worksheet = workbook.addWorksheet(name);
  worksheet.columns = columns;
  worksheet.addRows(rows);
  worksheet.views = [{ state: "frozen", ySplit: 1 }];
  worksheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: columns.length },
  };

  const header = worksheet.getRow(1);
  header.height = 32;
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF4169E1" },
  };
  header.alignment = { vertical: "middle", horizontal: "left", wrapText: true };

  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber > 1) {
      row.alignment = { vertical: "top", wrapText: true };
    }
  });
}

export async function createQaReviewsWorkbook(entries: ReviewExportEntry[]): Promise<Workbook> {
  const { default: ExcelJS } = await import("exceljs");
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "AI QA Assistant";
  workbook.subject = `QA review export for ${entries.length} User Stories`;

  addWorksheet(
    workbook,
    "User Stories",
    [
      { header: "User Story ID", key: "id", width: 20 },
      { header: "Title", key: "title", width: 36 },
      { header: "Description", key: "description", width: 56 },
      { header: "Acceptance Criteria", key: "acceptanceCriteria", width: 52 },
      { header: "State", key: "state", width: 18 },
      { header: "Source", key: "source", width: 18 },
    ],
    entries.map(({ story }) => ({
      id: story.id,
      title: story.title,
      description: story.description,
      acceptanceCriteria: story.acceptanceCriteria.join("\n"),
      state: story.state,
      source: story.source,
    })),
  );

  addWorksheet(
    workbook,
    "Requirement Analysis",
    [
      { header: "User Story ID", key: "storyId", width: 20 },
      { header: "User Story Title", key: "storyTitle", width: 36 },
      { header: "Analysis Summary", key: "summary", width: 52 },
      { header: "Business Rules", key: "businessRules", width: 44 },
      { header: "Dependencies", key: "dependencies", width: 36 },
      { header: "Validations", key: "validations", width: 36 },
      { header: "Missing Requirements", key: "missingRequirements", width: 44 },
      { header: "Ambiguities", key: "ambiguities", width: 44 },
      { header: "Questions", key: "questions", width: 44 },
      { header: "Risks", key: "risks", width: 44 },
      { header: "Recommendations", key: "recommendations", width: 44 },
    ],
    entries.flatMap(({ story, review }) => review?.analysis ? [{
      storyId: story.id,
      storyTitle: story.title,
      summary: review.analysis.summary,
      businessRules: review.analysis.businessRules.join("\n"),
      dependencies: review.analysis.dependencies.join("\n"),
      validations: review.analysis.validations.join("\n"),
      missingRequirements: review.analysis.missingRequirements.join("\n"),
      ambiguities: review.analysis.ambiguities.join("\n"),
      questions: review.analysis.questions.join("\n"),
      risks: review.analysis.risks.join("\n"),
      recommendations: review.analysis.recommendations.join("\n"),
    }] : []),
  );

  addWorksheet(
    workbook,
    "Test Scenarios",
    [
      { header: "User Story ID", key: "storyId", width: 20 },
      { header: "User Story Title", key: "storyTitle", width: 36 },
      { header: "Scenario ID", key: "id", width: 28 },
      { header: "Title", key: "title", width: 38 },
      { header: "Description", key: "description", width: 56 },
      { header: "Category", key: "category", width: 18 },
      { header: "Approval Status", key: "approvalStatus", width: 20 },
      { header: "Requires Clarification", key: "requiresClarification", width: 24 },
      { header: "Requirement Reference", key: "requirementReference", width: 28 },
      { header: "Expected Outcome", key: "expectedOutcome", width: 42 },
    ],
    entries.flatMap(({ story, review }) => (review?.scenarios ?? []).map((scenario) => ({
      storyId: story.id,
      storyTitle: story.title,
      id: scenario.id,
      title: scenario.title,
      description: scenario.description,
      category: scenario.category,
      approvalStatus: scenario.approvalStatus ?? "draft",
      requiresClarification: scenario.requiresClarification ? "Yes" : "No",
      requirementReference: scenario.requirementReference ?? "",
      expectedOutcome: scenario.expectedOutcome ?? "",
    }))),
  );

  addWorksheet(
    workbook,
    "Test Cases",
    [
      { header: "Test Case ID", key: "testCaseId", width: 22 },
      { header: "User Story ID", key: "userStoryId", width: 20 },
      { header: "User Story Title", key: "userStoryTitle", width: 34 },
      { header: "Scenario ID", key: "scenarioId", width: 28 },
      { header: "Scenario", key: "scenario", width: 32 },
      { header: "Test Case Title", key: "testCaseTitle", width: 34 },
      { header: "Test Type", key: "testType", width: 16 },
      { header: "Priority", key: "priority", width: 14 },
      { header: "Preconditions", key: "preconditions", width: 32 },
      { header: "Test Steps", key: "testSteps", width: 48 },
      { header: "Test Data", key: "testData", width: 28 },
      { header: "Expected Result", key: "expectedResult", width: 42 },
      { header: "Actual Result", key: "actualResult", width: 36 },
      { header: "Execution Status", key: "executionStatus", width: 20 },
      { header: "Requirement Reference", key: "requirementReference", width: 28 },
      { header: "QA Comments", key: "qaComments", width: 36 },
    ],
    entries.flatMap(({ story, review }) => {
      if (!review) return [];
      const scenariosById = new Map(review.scenarios.map((scenario) => [scenario.id, scenario.title]));
      return review.testCases.map((testCase) => ({
        testCaseId: testCase.id,
        userStoryId: story.id,
        userStoryTitle: story.title,
        scenarioId: testCase.scenarioId,
        scenario: scenariosById.get(testCase.scenarioId) ?? "",
        testCaseTitle: testCase.title,
        testType: testCase.category,
        priority: testCase.priority ?? "",
        preconditions: (testCase.preconditions ?? []).join("\n"),
        testSteps: testCase.steps.join("\n"),
        testData: (testCase.testData ?? []).join("\n"),
        expectedResult: testCase.expectedResult,
        actualResult: "",
        executionStatus: "Not Run",
        requirementReference: testCase.requirementReference ?? "",
        qaComments: "",
      }));
    }),
  );

  addWorksheet(
    workbook,
    "Requirement Gaps",
    [
      { header: "User Story ID", key: "storyId", width: 20 },
      { header: "User Story Title", key: "storyTitle", width: 36 },
      { header: "Gap ID", key: "id", width: 24 },
      { header: "Title", key: "title", width: 34 },
      { header: "Description", key: "description", width: 54 },
      { header: "Severity", key: "severity", width: 14 },
      { header: "Clarification Question", key: "clarificationQuestion", width: 48 },
    ],
    entries.flatMap(({ story, review }) => (review?.gaps ?? []).map((gap) => ({
      storyId: story.id,
      storyTitle: story.title,
      id: gap.id,
      title: gap.title,
      description: gap.description,
      severity: gap.severity,
      clarificationQuestion: gap.clarificationQuestion,
    }))),
  );

  return workbook;
}

export async function createQaReviewWorkbook(review: QaReview): Promise<Workbook> {
  const story: AssignedUserStory = {
    ...review.userStory,
    assignedTo: null,
    state: "",
    priority: null,
    iterationPath: null,
    workItemUrl: null,
    source: "mock",
    lastSyncedAt: null,
    metadata: {},
  };
  return createQaReviewsWorkbook([{ story, review }]);
}

async function downloadWorkbook(workbook: Workbook, fileName: string): Promise<void> {
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const downloadUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = downloadUrl;
  link.download = fileName;
  link.hidden = true;
  document.body.appendChild(link);

  try {
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(downloadUrl);
  }
}

export async function exportQaReviewsToExcel(entries: ReviewExportEntry[]): Promise<void> {
  const workbook = await createQaReviewsWorkbook(entries);
  const storyIds = entries.map(({ story }) => story.id).join("-");
  const safeStoryIds = storyIds.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 100);
  await downloadWorkbook(workbook, `qa-reviews-${safeStoryIds}.xlsx`);
}

export async function exportQaReviewToExcel(review: QaReview): Promise<void> {
  const workbook = await createQaReviewWorkbook(review);
  await downloadWorkbook(
    workbook,
    `qa-review-${review.userStory.id.replace(/[^a-zA-Z0-9_-]+/g, "-")}.xlsx`,
  );
}
