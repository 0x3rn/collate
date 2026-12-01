import { describe, expect, it } from "vitest";
import { analyzeCsvDataset } from "@/lib/writing/results-data";

describe("Pillar 2 — Chapter 4 dataset parsing (grouped tables, summary tables, raw datasets)", () => {
  it("renders multi-table biochemical CSV (MDA, CAT, SOD) as separate clean Mean ± SEM tables without pooling", () => {
    const beetrootCsv = [
      "table,title,unit,group,treatment,mean,sem,significance",
      'Table 4.1.1,"Effect of 56 days administration of beetroot on MDA levels",nmol/L,Group A,Control (water only),2.37,0.26,a',
      'Table 4.1.1,"Effect of 56 days administration of beetroot on MDA levels",nmol/L,Group B,Local dry gin only,5.84,0.41,b',
      'Table 4.1.1,"Effect of 56 days administration of beetroot on MDA levels",nmol/L,Group C,Gin + 200 mg/kg beetroot,3.92,0.31,c',
      'Table 4.1.1,"Effect of 56 days administration of beetroot on MDA levels",nmol/L,Group D,Gin + 400 mg/kg beetroot,2.85,0.24,a',
      'Table 4.2.1,"Effect of 56 days administration of beetroot on CAT activity",U/mL,Group A,Control (water only),68.40,3.15,a',
      'Table 4.2.1,"Effect of 56 days administration of beetroot on CAT activity",U/mL,Group B,Local dry gin only,41.20,2.80,b',
      'Table 4.2.1,"Effect of 56 days administration of beetroot on CAT activity",U/mL,Group C,Gin + 200 mg/kg beetroot,54.60,2.95,c',
      'Table 4.2.1,"Effect of 56 days administration of beetroot on CAT activity",U/mL,Group D,Gin + 400 mg/kg beetroot,63.90,3.05,a',
      'Table 4.3.1,"Effect of 56 days administration of beetroot on SOD activity",U/mL,Group A,Control (water only),142.50,5.20,a',
      'Table 4.3.1,"Effect of 56 days administration of beetroot on SOD activity",U/mL,Group B,Local dry gin only,94.10,4.75,b',
      'Table 4.3.1,"Effect of 56 days administration of beetroot on SOD activity",U/mL,Group C,Gin + 200 mg/kg beetroot,118.30,4.90,c',
      'Table 4.3.1,"Effect of 56 days administration of beetroot on SOD activity",U/mL,Group D,Gin + 400 mg/kg beetroot,136.80,5.10,a',
    ].join("\n");

    const result = analyzeCsvDataset(beetrootCsv);
    expect(result.rowCount).toBe(12);
    expect(result.columnCount).toBe(8);
    expect(result.datasetMode).toBe("grouped_tables");
    expect(result.tableCount).toBe(3);

    // Captions & units hoisted cleanly per table
    expect(result.markdownTables).toContain(
      "**Table 4.1.1: Effect of 56 days administration of beetroot on MDA levels**"
    );
    expect(result.markdownTables).toContain(
      "**Table 4.2.1: Effect of 56 days administration of beetroot on CAT activity**"
    );
    expect(result.markdownTables).toContain(
      "**Table 4.3.1: Effect of 56 days administration of beetroot on SOD activity**"
    );
    expect(result.markdownTables).toContain("Mean ± SEM (nmol/L)");
    expect(result.markdownTables).toContain("Mean ± SEM (U/mL)");

    // Exact experimental values preserved verbatim
    expect(result.markdownTables).toContain("2.37 ± 0.26");
    expect(result.markdownTables).toContain("5.84 ± 0.41");
    expect(result.markdownTables).toContain("68.40 ± 3.15");
    expect(result.markdownTables).toContain("142.50 ± 5.20");
    expect(result.markdownTables).toContain("Gin + 400 mg/kg beetroot");

    // NEVER pools cross-unit rows or generates metadata frequency tables or "(User-Supplied Dataset)"
    expect(result.markdownTables).not.toContain("User-Supplied Dataset");
    expect(result.markdownTables).not.toContain("Descriptive Statistics");
    expect(result.markdownTables).not.toContain("Distribution of");
  });

  it("renders a single pre-summarized table cleanly with combined Mean ± SD", () => {
    const csv = [
      "group,mean,sd,p_value",
      "Control,12.4,1.1,0.001",
      "Low Dose,15.8,1.3,0.012",
      "High Dose,19.2,1.5,0.001",
    ].join("\n");

    const result = analyzeCsvDataset(csv);
    expect(result.datasetMode).toBe("summary_table");
    expect(result.tableCount).toBe(1);
    expect(result.markdownTables).toContain("Mean ± SD");
    expect(result.markdownTables).toContain("p-value");
    expect(result.markdownTables).toContain("12.4 ± 1.1");
    expect(result.markdownTables).not.toContain("User-Supplied Dataset");
  });

  it("computes clean descriptive stats on raw survey CSV while excluding ID columns and formula injection", () => {
    const rows = [
      "respondent_id,region,satisfaction_score,note",
      ...Array.from(
        { length: 20 },
        (_, i) =>
          `${i + 1},${i % 2 === 0 ? "Lagos" : "Abuja"},${70 + (i % 5) * 5},=HYPERLINK("bad")`
      ),
    ].join("\n");

    const result = analyzeCsvDataset(rows);
    expect(result.datasetMode).toBe("descriptive_summary");
    expect(result.markdownTables).toContain("**Table: Descriptive Statistics**");
    expect(result.markdownTables).not.toContain("User-Supplied Dataset");
    expect(result.markdownTables).not.toContain("| respondent_id |");
    expect(result.markdownTables).not.toContain("Distribution of Note");
    expect(result.markdownTables).toContain("satisfaction_score");
    expect(result.markdownTables).toContain("Distribution of Region");
    expect(result.markdownTables).not.toContain("| =HYPERLINK");
  });
});
