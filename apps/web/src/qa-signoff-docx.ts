import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";

export interface QaSignOffDocument {
  projectName: string;
  releaseVersion: string;
  releaseType: string;
  environment: string;
  releaseDate: string;
  releaseOwner: string;
  stories: Array<{
    id: string;
    title: string;
    details: string[];
  }>;
  keyEnhancements: string[];
  testAssetsSummary: string;
  testTypesPerformed: string[];
  testEnvironment: string;
  defectsSummary: string;
  totalBugsVerified: string;
  closedBugs: string;
  openBugs: string;
  fixedBugs: string[];
  validations: string[];
  importantScenarios: string[];
  sampleCases: string[];
  uiValidation: string;
  knownIssues: string[];
  qaName: string;
  qaStatus: "Pending" | "Approved";
  qaDate: string;
}

function textCell(text: string, header = false): TableCell {
  return new TableCell({
    children: [new Paragraph({
      children: [new TextRun({ text, bold: header })],
    })],
    shading: header ? { fill: "E9EEF8" } : undefined,
    verticalAlign: "center",
  });
}

function makeTable(headers: string[], rows: string[][]): Table {
  const border = { style: BorderStyle.SINGLE, size: 1, color: "AAB6C8" };
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: border,
      bottom: border,
      left: border,
      right: border,
      insideHorizontal: border,
      insideVertical: border,
    },
    rows: [
      new TableRow({ children: headers.map((header) => textCell(header, true)), tableHeader: true }),
      ...rows.map((row) => new TableRow({ children: row.map((value) => textCell(value)) })),
    ],
  });
}

function sectionHeading(title: string): Paragraph {
  return new Paragraph({
    text: title,
    heading: HeadingLevel.HEADING_1,
    spacing: { before: 240, after: 120 },
  });
}

function textLines(items: string[]): Paragraph[] {
  return items.length > 0
    ? items.map((item) => new Paragraph({ text: item, bullet: { level: 0 } }))
    : [new Paragraph({ text: "No records available." })];
}

export async function createQaSignOffDocx(content: QaSignOffDocument): Promise<Blob> {
  const children: Array<Paragraph | Table> = [
    new Paragraph({
      text: "QA Sign-Off",
      heading: HeadingLevel.TITLE,
      alignment: AlignmentType.CENTER,
      spacing: { after: 240 },
    }),
    sectionHeading("1. Release Overview"),
    makeTable(
      ["Field", "Value"],
      [
        ["Project Name", content.projectName],
        ["Release Version", content.releaseVersion],
        ["Release Type", content.releaseType],
        ["Environment", content.environment],
        ["Release Date", content.releaseDate],
        ["Release Owner", content.releaseOwner],
      ],
    ),
    sectionHeading("2. Scope of Release"),
    makeTable(
      ["User Story ID", "Title", "Story-wise Details"],
      content.stories.map((story) => [story.id, story.title, story.details.join("\n")]),
    ),
    new Paragraph({ text: "Key functional enhancements", heading: HeadingLevel.HEADING_2 }),
    ...textLines(content.keyEnhancements),
    sectionHeading("3. Testing Summary"),
    makeTable(
      ["Summary Item", "Recorded Details"],
      [
        ["Test types performed", content.testTypesPerformed.join("\n")],
        ["Generated scenarios and test cases", content.testAssetsSummary],
        ["Test environment", content.testEnvironment],
        ["Defects Summary", content.defectsSummary],
        ["Total Bugs Verified", content.totalBugsVerified],
        ["Closed Bugs", content.closedBugs],
        ["Open Bugs", content.openBugs],
        ["Fixed Bug IDs and Titles", content.fixedBugs.join("\n")],
      ],
    ),
    sectionHeading("4. Validation Summary"),
    new Paragraph({ text: "Validation performed", heading: HeadingLevel.HEADING_2 }),
    ...textLines(content.validations),
    new Paragraph({ text: "Important validation scenarios", heading: HeadingLevel.HEADING_2 }),
    ...textLines(content.importantScenarios),
    new Paragraph({ text: "Sample validation test cases", heading: HeadingLevel.HEADING_2 }),
    ...textLines(content.sampleCases),
    new Paragraph({ text: `UI validation: ${content.uiValidation}` }),
    sectionHeading("5. Known Issues"),
    ...(content.knownIssues.length > 0
      ? textLines(content.knownIssues)
      : [new Paragraph({ text: "N/A" })]),
    sectionHeading("6. Sign-Off"),
    makeTable(
      ["Role", "Name", "Sign-Off Status", "Date"],
      [
        ["QA", content.qaName, content.qaStatus, content.qaDate],
        ["Dev", "", "Pending", ""],
        ["PM", "", "Pending", ""],
      ],
    ),
  ];

  const document = new Document({
    creator: "AI QA Assistant",
    title: `QA Sign-Off - ${content.releaseVersion || content.projectName || "Release"}`,
    sections: [{ children }],
  });
  return Packer.toBlob(document);
}
