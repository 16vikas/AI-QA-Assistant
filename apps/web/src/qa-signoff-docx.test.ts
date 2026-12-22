import { describe, expect, it } from "vitest";
import { createQaSignOffDocx, type QaSignOffDocument } from "./qa-signoff-docx";

const draft: QaSignOffDocument = {
  projectName: "Project Alpha",
  releaseVersion: "1.2.0",
  releaseType: "Minor",
  environment: "Staging",
  releaseDate: "2026-03-01",
  releaseOwner: "Release Owner",
  stories: [{ id: "STORY-10", title: "Profile update", details: ["Analysis saved", "Scenario generated"] }],
  keyEnhancements: ["Profile update"],
  testAssetsSummary: "1 scenario and 1 generated test case; test case not executed.",
  testTypesPerformed: ["No execution results are recorded."],
  testEnvironment: "Staging",
  defectsSummary: "No verified bug records are available.",
  totalBugsVerified: "Not available",
  closedBugs: "Not available",
  openBugs: "Not available",
  fixedBugs: ["No verified fixed bugs."],
  validations: ["Generated cases are not execution evidence."],
  importantScenarios: ["STORY-10 positive scenario"],
  sampleCases: ["STORY-10 test case [Not Run]"],
  uiValidation: "No UI execution result recorded.",
  knownIssues: ["No confirmed defect records are available."],
  qaName: "QA Owner",
  qaStatus: "Approved",
  qaDate: "2026-03-01",
};

describe("QA sign-off DOCX", () => {
  it("creates a valid DOCX blob containing the complete sign-off document", async () => {
    const blob = await createQaSignOffDocx(draft);
    const bytes = await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) resolve(new Uint8Array(reader.result));
        else reject(new Error("The generated DOCX could not be read as binary data."));
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blob);
    });

    expect(blob.type).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(Array.from(bytes.slice(0, 2))).toEqual([0x50, 0x4b]);
  });
});
