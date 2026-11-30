// Run with: node checks.mjs
// Covers the session rules directly, then drives the real server over stdio as an MCP client would.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Desk } from "./desk.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const bankPath = join(here, "examples/bank-credits.csv");
const expectedPath = join(here, "examples/expected-payments.csv");

// Session rules
const desk = new Desk();
assert.throws(() => desk.summary(), /Load both CSV files/);
const summary = await desk.load({ bankPath, expectedPath, windowDays: 3 });
assert.equal(summary.bankCredits, 5);
assert.equal(summary.noEligibleCandidate, 1); // B-1005 has no expected payment
const c1 = desk.candidates("B-1001");
assert.deepEqual(c1.map((x) => x.expectedId), ["E-01"]); // E-05 is outside the window
assert.equal(c1[0].exactReference, true);
assert.deepEqual(desk.candidates("B-1002").map((x) => x.expectedId).sort(), ["E-02", "E-03"]);
assert.throws(() => desk.propose({ transactionId: "B-1001", expectedId: "E-05", reason: "same customer" }), /Refused/);
assert.throws(() => desk.propose({ transactionId: "B-1004", expectedId: "E-02", reason: "x" }), /Refused/);
assert.throws(() => desk.propose({ transactionId: "B-1001", expectedId: "E-01", reason: " " }), /reason/);
desk.propose({ transactionId: "B-1001", expectedId: "E-01", reason: "Exact invoice reference INV-4471" });
desk.propose({ transactionId: "B-1002", expectedId: "E-02", reason: "Payer name Contoso matches" });
assert.throws(() => desk.propose({ transactionId: "B-1003", expectedId: "E-02", reason: "same amount" }), /already proposed/);
desk.reject({ transactionId: "B-1003", expectedId: "E-02" });
assert.throws(() => desk.propose({ transactionId: "B-1003", expectedId: "E-02", reason: "x" }), /already/);
desk.propose({ transactionId: "B-1003", expectedId: "E-03", reason: "Payer name Fabrikam matches" });
desk.outOfScope({ transactionId: "B-1005", reason: "Personal transfer, no invoice" });
assert.equal(desk.summary().proposedMatches, 3);
const out = await mkdtemp(join(tmpdir(), "ped-mcp-"));
const exported = await desk.export({ outputDir: out });
assert.equal(exported.rows, 5);
const csv = await readFile(exported.files.review, "utf8");
assert.match(csv, /"B-1001","E-01","proposed_match"/);
assert.match(csv, /"B-1004","","unresolved"/);
await assert.rejects(() => desk.export({ outputDir: out }), /EEXIST/); // never overwrites
console.log("PASS session rules");

// Real server over stdio
const client = new Client({ name: "checks", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(here, "server.mjs")] }));
const { tools } = await client.listTools();
assert.deepEqual(
  tools.map((t) => t.name).sort(),
  ["export_review", "get_eligible_candidates", "list_review_queue", "load_payment_files", "mark_out_of_scope", "propose_match", "reject_candidate", "review_summary"],
);
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { error: Boolean(r.isError), text: r.content[0].text };
};
assert.equal((await call("review_summary")).error, true);
assert.equal((await call("load_payment_files", { bank_csv_path: bankPath, expected_csv_path: expectedPath })).error, false);
const queue = JSON.parse((await call("list_review_queue", { status: "review-required" })).text);
assert.equal(queue.length, 4);
const bad = await call("propose_match", { transaction_id: "B-1001", expected_id: "E-05", reason: "guess" });
assert.equal(bad.error, true);
assert.match(bad.text, /Refused/);
const good = await call("propose_match", { transaction_id: "B-1001", expected_id: "E-01", reason: "Exact invoice reference" });
assert.equal(good.error, false);
await client.close();
console.log("PASS mcp server over stdio");
