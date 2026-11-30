# Payment Exception Desk MCP server

Review incoming payments with Claude, using the same rules as the [Payment Exception Desk](https://payments.prateekmulye.dev/) web app. Claude reads the queue, sees only candidates that pass the hard rules, and records proposed matches with a reason. A person approves them in the exported review. Nothing is posted, settled or moved.

## How it divides the work

| Step | Who decides |
|---|---|
| Which expected payments are even possible for a credit (exact amount, same currency, date within the window) | Deterministic rules in `../core.js` |
| Which eligible candidate is most likely, and why | Claude, using reference and text-overlap signals |
| Whether a proposal is accepted | A person, from the exported CSV and evidence report |

The server refuses a proposal that breaks a rule, reuses an expected payment, or repeats a rejected candidate. Export never overwrites existing files.

## Install

Node.js 22 or later. From this directory:

```sh
npm ci
node checks.mjs
```

Checks print `PASS session rules` and `PASS mcp server over stdio`.

### Claude Code

```sh
claude mcp add payment-desk -- node /absolute/path/to/payment-exception-desk/mcp/server.mjs
```

### Claude Desktop

Add this to `claude_desktop_config.json`, then restart Claude Desktop:

```json
{
  "mcpServers": {
    "payment-desk": {
      "command": "node",
      "args": ["/absolute/path/to/payment-exception-desk/mcp/server.mjs"]
    }
  }
}
```

## Try it

Ask Claude:

> Load examples/bank-credits.csv and examples/expected-payments.csv from the payment desk folder, propose matches you can justify, mark anything that is clearly not an invoice payment as out of scope, then export the review to my Desktop.

The examples are synthetic. In them, one credit has an exact invoice reference, two credits share an amount and need the payer name to tell them apart, one is in EUR, and one has no expected payment at all.

## Tools

| Tool | What it does |
|---|---|
| `load_payment_files` | Loads two local CSVs and starts a fresh session |
| `review_summary` | Counts of credits, candidates and proposals |
| `list_review_queue` | Credits that still need a decision |
| `get_eligible_candidates` | Rule-eligible expected payments for one credit, with signals |
| `propose_match` | Records a proposal with a reason, or refuses it |
| `reject_candidate` | Rules out one candidate for a credit |
| `mark_out_of_scope` | Sets a credit aside, for example a split payment |
| `export_review` | Writes review CSV, unresolved CSV and HTML evidence report |

## Limits

Same scope as the web app: equal-amount, one-to-one incoming credits in USD, EUR, GBP, CAD and INR, up to 5 MiB and 5,000 rows per file. No split payments, FX, ledger posting or money movement. Files are read from local paths on the machine running the server; the server makes no network calls. When used with a hosted model, the rows Claude reads are sent to that model provider. Matching accuracy on real operations has not been measured.
