// Review session logic, kept separate from the MCP transport so it can be tested directly.
// The rules come from ../core.js, the same module the browser app uses.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  parseBankCsv,
  parseExpectedCsv,
  eligibleCandidates,
  baselineMatches,
  rejectDecision,
  exportReview,
  tokenScore,
} from "../core.js";

const MAX_BYTES = 5 * 1024 * 1024;

async function readCsv(path) {
  const full = resolve(path);
  const bytes = await readFile(full);
  if (bytes.length > MAX_BYTES)
    throw new Error("Each payment CSV must be 5 MiB or smaller.");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export class Desk {
  constructor() {
    this.reset();
  }

  reset() {
    this.bank = null;
    this.expected = null;
    this.windowDays = 3;
    this.decisions = {};
    this.files = {};
  }

  requireLoaded() {
    if (!this.bank || !this.expected)
      throw new Error("Load both CSV files first with load_payment_files.");
  }

  bankRow(id) {
    this.requireLoaded();
    const row = this.bank.find((x) => x.id === id);
    if (!row) throw new Error(`No bank credit with transaction_id ${id}.`);
    return row;
  }

  expectedRow(id) {
    const row = this.expected.find((x) => x.id === id);
    if (!row) throw new Error(`No expected payment with expected_id ${id}.`);
    return row;
  }

  async load({ bankPath, expectedPath, windowDays = 3 }) {
    const bankText = await readCsv(bankPath);
    const expectedText = await readCsv(expectedPath);
    const bank = parseBankCsv(bankText);
    const expected = parseExpectedCsv(expectedText);
    // Validate the window with the shared rule before keeping any state.
    if (bank.length && expected.length)
      eligibleCandidates(bank[0], [], windowDays);
    else if (!Number.isInteger(windowDays) || windowDays < 0 || windowDays > 7)
      throw new Error("Date window must be between 0 and 7 whole days.");
    this.reset();
    Object.assign(this, { bank, expected, windowDays });
    this.files = { bank: resolve(bankPath), expected: resolve(expectedPath) };
    return this.summary();
  }

  summary() {
    this.requireLoaded();
    const baseline = baselineMatches(this.bank, this.expected, this.windowDays);
    const count = (status) => baseline.filter((x) => x.status === status).length;
    const decided = Object.values(this.decisions);
    return {
      bankCredits: this.bank.length,
      expectedPayments: this.expected.length,
      dateWindowDays: this.windowDays,
      withEligibleCandidates: count("review-required"),
      noEligibleCandidate: count("unresolved"),
      tooManyCandidates: count("manual-many-candidates"),
      proposedMatches: decided.filter((d) => d.state === "proposed_match").length,
      markedOutOfScope: decided.filter((d) => d.state === "out_of_scope").length,
    };
  }

  queue({ status = "all", limit = 25 } = {}) {
    this.requireLoaded();
    const baseline = baselineMatches(this.bank, this.expected, this.windowDays);
    return baseline
      .filter((x) => status === "all" || x.status === status)
      .filter((x) => !this.decisions[x.bankId] || this.decisions[x.bankId].state === "rejected_candidate")
      .slice(0, limit)
      .map((x) => {
        const row = this.bankRow(x.bankId);
        return {
          transactionId: row.id,
          bookingDate: row.date,
          amount: row.amount,
          currency: row.currency,
          description: row.description,
          reference: row.reference,
          eligibleCount: x.eligibleCount,
          status: x.status,
        };
      });
  }

  candidates(transactionId) {
    const row = this.bankRow(transactionId);
    const rejected = new Set(this.decisions[transactionId]?.rejected ?? []);
    const used = this.usedExpected(transactionId);
    return eligibleCandidates(row, this.expected, this.windowDays).map((x) => ({
      expectedId: x.id,
      expectedDate: x.date,
      dateDifferenceDays: x.day - row.day,
      amount: x.amount,
      currency: x.currency,
      counterparty: x.counterparty,
      reference: x.reference,
      exactReference:
        Boolean(row.reference.trim()) &&
        row.reference.trim().toLowerCase() === x.reference.trim().toLowerCase(),
      textOverlap: Number(
        tokenScore(`${row.description} ${row.reference}`, `${x.counterparty} ${x.reference}`).toFixed(3),
      ),
      alreadyRejected: rejected.has(x.id),
      alreadyProposedFor: used.get(x.id) ?? null,
    }));
  }

  usedExpected(exceptTransactionId) {
    const used = new Map();
    for (const [bankId, d] of Object.entries(this.decisions))
      if (d.state === "proposed_match" && bankId !== exceptTransactionId)
        used.set(d.expectedId, bankId);
    return used;
  }

  propose({ transactionId, expectedId, reason }) {
    const row = this.bankRow(transactionId);
    const match = this.expectedRow(expectedId);
    if (!eligibleCandidates(row, [match], this.windowDays).length)
      throw new Error(
        `Refused: ${expectedId} does not meet the exact amount, currency and date-window rules for ${transactionId}.`,
      );
    if (this.decisions[transactionId]?.rejected?.includes(expectedId))
      throw new Error(`Refused: ${expectedId} was already rejected for ${transactionId}.`);
    const other = this.usedExpected(transactionId).get(expectedId);
    if (other)
      throw new Error(`Refused: ${expectedId} is already proposed for ${other}. One expected payment can match one credit.`);
    if (typeof reason !== "string" || !reason.trim())
      throw new Error("Give a short reason a reviewer can check.");
    this.decisions[transactionId] = {
      ...this.decisions[transactionId],
      state: "proposed_match",
      expectedId,
      method: "assistant-proposal",
      reason: reason.trim().slice(0, 2000),
    };
    return { transactionId, expectedId, state: "proposed_match", note: "Proposal only. A person approves it in the exported review." };
  }

  reject({ transactionId, expectedId }) {
    this.bankRow(transactionId);
    this.expectedRow(expectedId);
    this.decisions[transactionId] = rejectDecision(this.decisions[transactionId], expectedId);
    return this.decisions[transactionId];
  }

  outOfScope({ transactionId, reason }) {
    this.bankRow(transactionId);
    this.decisions[transactionId] = { state: "out_of_scope", reason: String(reason ?? "").slice(0, 2000) };
    return this.decisions[transactionId];
  }

  async export({ outputDir }) {
    this.requireLoaded();
    const result = exportReview(this.bank, this.expected, this.decisions, this.windowDays, {
      generatedBy: "payment-exception-desk-mcp",
      generatedAt: new Date().toISOString(),
      sourceFiles: this.files,
    });
    const dir = resolve(outputDir);
    const paths = {
      review: resolve(dir, "payment-review.csv"),
      unresolved: resolve(dir, "payment-unresolved.csv"),
      evidence: resolve(dir, "payment-review-evidence.html"),
    };
    await writeFile(paths.review, result.csv, { flag: "wx" });
    await writeFile(paths.unresolved, result.unresolved, { flag: "wx" });
    await writeFile(paths.evidence, result.html, { flag: "wx" });
    return { files: paths, rows: result.records.length, summary: this.summary() };
  }
}
