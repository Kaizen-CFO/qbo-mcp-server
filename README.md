# Kaizen QBO MCP Server

MCP server that connects Claude Code, Cursor, and other AI tools to QuickBooks Online via the Kaizen API.

## Quick Start

```bash
npm install @kaizencfo/qbo-mcp-server
```

Add to your Claude Code settings (`~/.claude/settings.json`):

```json
{
  "mcpServers": {
    "kaizen-qbo": {
      "command": "npx",
      "args": ["@kaizencfo/qbo-mcp-server"],
      "env": {
        "KAIZEN_API_KEY": "kaizen_live_sk_..."
      }
    }
  }
}
```

Or create a `config.json` next to the server:

```json
{
  "apiKey": "kaizen_live_sk_...",
  "baseUrl": "https://api.kaizencfo.com"
}
```

## Tools

### Read
| Tool | Description |
|------|-------------|
| `qbo_query` | Run SOQL queries (`SELECT * FROM Invoice WHERE ...`) |
| `qbo_report` | Pull reports (P&L, Balance Sheet, Cash Flow, etc.) |
| `qbo_get_entity` | Read a single entity by type + ID |
| `qbo_get_attachments` | Get file attachments for an entity |

### Write
| Tool | Description |
|------|-------------|
| `qbo_create_invoice` | Create an invoice |
| `qbo_create_journal_entry` | Create a journal entry |
| `qbo_create_payment` | Create a payment |
| `qbo_create_bill` | Create a bill |
| `qbo_create_purchase` | Create a purchase/expense |
| `qbo_update_entity` | Sparse-update any entity |
| `qbo_void_invoice` | Void an invoice |

## Examples

Once configured, ask Claude:

- "How much revenue did we do last month?"
- "Show me all unpaid invoices over $1,000"
- "Create a journal entry to reclassify $500 from Office Supplies to Marketing"
- "Pull the P&L for Q1 2026"

## Get an API Key

Visit [kaizencfo.com](https://kaizencfo.com) to connect your QuickBooks Online account and get an API key.

## License

MIT
