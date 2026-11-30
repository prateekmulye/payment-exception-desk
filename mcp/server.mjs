#!/usr/bin/env node
// Payment Exception Desk as an MCP server (stdio).
// Claude can read the queue, see only rule-eligible candidates, and record proposals.
// It cannot post, settle or move money: the output is a review file a person approves.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Desk } from "./desk.mjs";
import { VERSION } from "../core.js";

const desk = new Desk();
const server = new McpServer({ name: "payment-exception-desk", version: `0.1.0+core.${VERSION}` });

const reply = async (fn) => {
  try {
    const value = await fn();
    return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
};

const tool = (name, title, description, inputSchema, annotations, run) =>
  server.registerTool(name, { title, description, inputSchema, annotations }, (args) => reply(() => run(args)));
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

tool(
  "load_payment_files",
  "Load payment files",
  "Load a bank credits CSV and an expected payments CSV from local paths. Replaces any loaded session. Columns: bank = transaction_id, booking_date, amount, currency, direction, description, optional reference. Expected = expected_id, expected_date, amount, currency, counterparty, optional reference.",
  {
    bank_csv_path: z.string().describe("Path to the bank credits CSV"),
    expected_csv_path: z.string().describe("Path to the expected payments CSV"),
    date_window_days: z.number().int().min(0).max(7).default(3).describe("Allowed days between booking and expected date"),
  },
  WRITE,
  ({ bank_csv_path, expected_csv_path, date_window_days }) =>
    desk.load({ bankPath: bank_csv_path, expectedPath: expected_csv_path, windowDays: date_window_days }),
);

tool("review_summary", "Review summary", "Counts for the loaded session: credits, candidates, proposals.", {}, READ, () => desk.summary());

tool(
  "list_review_queue",
  "List review queue",
  "List bank credits that still need a decision.",
  {
    status: z.enum(["all", "review-required", "unresolved", "manual-many-candidates"]).default("all"),
    limit: z.number().int().min(1).max(100).default(25),
  },
  READ,
  ({ status, limit }) => desk.queue({ status, limit }),
);

tool(
  "get_eligible_candidates",
  "Get eligible candidates",
  "For one bank credit, list only the expected payments that pass the hard rules: same currency, exact same amount, booking date within the window. Includes reference and text-overlap signals to help rank them.",
  { transaction_id: z.string() },
  READ,
  ({ transaction_id }) => desk.candidates(transaction_id),
);

tool(
  "propose_match",
  "Propose a match",
  "Record a proposed match for a person to approve. Refused unless the pair passes the hard rules and the expected payment is not already used. Always give a reason a reviewer can check.",
  { transaction_id: z.string(), expected_id: z.string(), reason: z.string().min(1).max(2000) },
  WRITE,
  ({ transaction_id, expected_id, reason }) => desk.propose({ transactionId: transaction_id, expectedId: expected_id, reason }),
);

tool(
  "reject_candidate",
  "Reject a candidate",
  "Mark one candidate as not a match for a bank credit.",
  { transaction_id: z.string(), expected_id: z.string() },
  WRITE,
  ({ transaction_id, expected_id }) => desk.reject({ transactionId: transaction_id, expectedId: expected_id }),
);

tool(
  "mark_out_of_scope",
  "Mark out of scope",
  "Mark a bank credit as outside this review, for example a split payment or a refund.",
  { transaction_id: z.string(), reason: z.string().max(2000) },
  WRITE,
  ({ transaction_id, reason }) => desk.outOfScope({ transactionId: transaction_id, reason }),
);

tool(
  "export_review",
  "Export review",
  "Write the review CSV, an unresolved CSV and an HTML evidence report into a directory. Refuses to overwrite existing files.",
  { output_dir: z.string() },
  WRITE,
  ({ output_dir }) => desk.export({ outputDir: output_dir }),
);

await server.connect(new StdioServerTransport());
