# ShelfKeep 📦

A lightweight, self-hosted personal inventory and physical asset manager built with TypeScript, Node.js, and SQLite.

Designed for makers, collectors, and hobbyists who want to keep track of their tools, components, electronics, books, and collectibles across physical locations (rooms, shelves, bins, and boxes) without relying on cloud subscriptions or heavy enterprise software.

---

## Features

- **Storage Hierarchy:** Organize items into hierarchical locations (e.g. *Workshop → Shelf B → Bin 04*).
- **Asset Metadata:** Track item quantities, conditions, serial numbers, estimated values, purchase dates, and custom tags.
- **Audit Logging:** Every quantity change and location transfer is tracked.
- **Fast Search & Filtering:** Filter by location, category, tag, or full-text query.
- **Zero-Dependency SQLite Backend:** Utilizes Node.js native `node:sqlite` for high performance with zero native compilation overhead.
- **RESTful API:** Clean, documented JSON API ready for web or mobile clients.

---

## Tech Stack

- **Runtime:** [Node.js](https://nodejs.org/) (v22+)
- **Language:** [TypeScript](https://www.typescriptlang.org/)
- **Server Framework:** [Express](https://expressjs.com/)
- **Database:** [SQLite](https://www.sqlite.org/) (via native `node:sqlite`)
- **Execution & Dev Tools:** `tsx` for high-speed TypeScript execution and watch mode

---

## Getting Started

### Prerequisites

- Node.js `v22.0.0` or later (or any version with built-in `node:sqlite`)
- npm `v10.0.0` or later

### Installation

1. **Clone the repository:**
   ```bash
   git clone https://github.com/WillFelisberto/shelfkeep.git
   cd shelfkeep
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Configure environment (optional):**
   ```bash
   cp .env.example .env
   ```

4. **Seed mock data (optional but recommended):**
   ```bash
   npm run seed
   ```

5. **Start in development mode:**
   ```bash
   npm run dev
   ```
   The API will be running at `http://localhost:3000`.

### Running Tests

```bash
npm run test
```

### Production Build

```bash
npm run build
npm start
```

---

## API Overview

### Locations
- `GET /api/locations` - List all physical locations (hierarchical)
- `POST /api/locations` - Create a new location (e.g., room, shelf, bin)
- `GET /api/locations/:id` - Get location details and items stored inside

### Items
- `GET /api/items` - List items with optional query filters (`search`, `category`, `locationId`, `tag`)
- `POST /api/items` - Register a new inventory item
- `GET /api/items/:id` - Get item details with location and audit history
- `PATCH /api/items/:id` - Update item properties or move location
- `DELETE /api/items/:id` - Remove an item from inventory

### CSV item import

Send an uncompressed UTF-8 CSV to `POST /api/items/import` with `Content-Type: text/csv`. Preview is the default. Add `?dryRun=false` to import once the input passes validation.

```csv
name,category,quantity,locationId,sku,description
"Clamp, large",Tools,3,1,0007,"Top shelf"
Spare jaws,Tools,0,1,0008,
```

Use existing numeric location IDs. Quantity is a non-negative integer. The required headers are `name`, `category`, `quantity` and `locationId`. Optional fields are `sku` and `description`. SKUs stay exact text, including leading zeros and surrounding spaces. An empty SKU cell is omitted. Provide a URL-encoded JSON object as the `mapping` query parameter to name different headers, for example `{"name":"Item name","sku":"Item code"}`. Unmapped fields use their standard header names. Extra source columns are ignored.

```sh
curl -H "Content-Type: text/csv" --data-binary @items.csv http://localhost:3000/api/items/import
curl -H "Content-Type: text/csv" --data-binary @items.csv "http://localhost:3000/api/items/import?dryRun=false"
```

A valid preview returns 200 with the first 20 mapped rows and writes nothing. A successful import returns 201 with the number of items created. Each item and its creation audit entry commit in one SQLite transaction for the entire file. Imports create items only. Existing SKUs and repeated non-blank SKUs within a file are reported as errors. Validation is repeated against the database when committing, since inventory can change after preview.

The import accepts quoted commas, doubled quotes, multiline fields, and LF or CRLF line endings. Empty physical lines between records are skipped. Limits are 1 MiB, 1,000 data records, and 100 columns. Invalid CSV or rows return 422 with errors labelled by the starting physical line, with an item field when applicable. Imports exceeding a limit return 413. If an item or audit write fails, the batch rolls back and reports the affected line with status 500. The report includes the dry-run flag, the number of data records read and the number of items imported.

### System Health
- `GET /health` - Service health and database status check

---

## Planned Work & Roadmap

See [ROADMAP.md](./ROADMAP.md) for detailed descriptions of upcoming milestones (~25+ hours of work ahead), including:
- CSV/JSON bulk import/export engine
- Printable QR code & barcode label generation
- Automated depreciation and low-stock alerting
- Comprehensive test coverage and migration framework
- Lightweight web interface and mobile scanner support

---

## License

This project is licensed under the [MIT License](./LICENSE).
