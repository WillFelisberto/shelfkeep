import type { CreateItemDTO } from '../models/types.js';

const MAX_BYTES = 1024 * 1024;
const MAX_ROWS = 1000;
const MAX_COLUMNS = 100;
const REQUIRED = ['name', 'category', 'quantity', 'locationId'] as const;
const OPTIONAL = ['sku', 'description'] as const;
const FIELDS = [...REQUIRED, ...OPTIONAL] as const;

type Field = typeof FIELDS[number];
export type CsvMapping = Partial<Record<Field, string>>;
export type CsvStream = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

export interface ImportError {
  line: number;
  field?: Field;
  message: string;
}

export interface ImportRow {
  line: number;
  item: CreateItemDTO;
}

interface ImportFile {
  rowsRead: number;
  rows: ImportRow[];
  errors: ImportError[];
  tooLarge: boolean;
}

interface CsvRecord {
  line: number;
  cells: string[];
}

class CsvError extends Error {
  constructor(message: string, readonly line: number, readonly tooLarge = false) {
    super(message);
  }
}

export function parseMapping(argument: unknown): CsvMapping {
  if (argument === undefined) return {};
  if (typeof argument !== 'string') throw new Error('Supply one mapping object');
  const parsed: unknown = JSON.parse(argument);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Mapping must be an object');
  }
  const mapping: CsvMapping = {};
  for (const [field, value] of Object.entries(parsed)) {
    if (!FIELDS.some(known => known === field) || typeof value !== 'string' || !value.trim()) {
      throw new Error('Mapping keys must be supported item fields with non-blank header names');
    }
    mapping[field as Field] = value.trim();
  }
  return mapping;
}

async function* records(input: CsvStream): AsyncGenerator<CsvRecord> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytesRead = 0;
  let line = 1;
  let recordLine = 1;
  let cells: string[] = [];
  let field = '';
  let state: 'plain' | 'quoted' | 'closed' = 'plain';
  let previousCR = false;

  function finishField() {
    if (cells.length === MAX_COLUMNS) throw new CsvError('CSV exceeds 100 columns', recordLine, true);
    cells.push(field);
    field = '';
    state = 'plain';
  }

  function finishRecord(): CsvRecord {
    finishField();
    const row = { line: recordLine, cells };
    cells = [];
    return row;
  }

  function* scan(text: string): Generator<CsvRecord> {
    for (const char of text) {
      if (previousCR) {
        previousCR = false;
        if (char === '\n') {
          if (state === 'quoted') field += char;
          continue;
        }
      }
      if (char === '\r' || char === '\n') {
        if (state === 'quoted') {
          field += char;
        } else {
          if (state === 'closed' || cells.length || field) yield finishRecord();
          recordLine = line + 1;
        }
        previousCR = char === '\r';
        line++;
      } else if (state === 'quoted') {
        if (char === '"') state = 'closed';
        else field += char;
      } else if (char === ',') {
        finishField();
      } else if (char === '"') {
        if (state === 'closed') field += '"';
        else if (field) throw new CsvError('Unexpected quote in an unquoted field', recordLine);
        state = 'quoted';
      } else {
        if (state === 'closed') throw new CsvError('Unexpected character after a closing quote', recordLine);
        field += char;
      }
    }
  }

  function decode(chunk?: Uint8Array) {
    try {
      return decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      throw new CsvError('CSV must be valid UTF-8', recordLine);
    }
  }

  function finalRecord() {
    if (state === 'quoted') throw new CsvError('Unclosed quoted field', recordLine);
    if (state === 'closed' || cells.length || field) return finishRecord();
  }

  for await (const chunk of input) {
    bytesRead += chunk.byteLength;
    if (bytesRead > MAX_BYTES) throw new CsvError('CSV exceeds 1 MiB', recordLine, true);
    // Advance through preceding lines before decoding a later invalid byte.
    // Neither CR nor LF can occur inside a valid UTF-8 multibyte sequence.
    let start = 0;
    for (let end = 0; end < chunk.length; end++) {
      if (chunk[end] === 0x0a || chunk[end] === 0x0d) {
        yield* scan(decode(chunk.subarray(start, end + 1)));
        start = end + 1;
      }
    }
    if (start < chunk.length) yield* scan(decode(chunk.subarray(start)));
  }
  yield* scan(decode());
  const last = finalRecord();
  if (last) yield last;
}

function integer(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function mapHeaders(header: CsvRecord, mapping: CsvMapping): Map<Field, number> {
  const names = header.cells.map(value => value.trim());
  if (names.includes('') || new Set(names).size !== names.length) {
    throw new CsvError('CSV headers must be non-blank and unique', header.line);
  }
  const indexes = new Map<Field, number>();
  for (const field of FIELDS) {
    const source = mapping[field] ?? field;
    const index = names.indexOf(source);
    if (index >= 0) indexes.set(field, index);
    else if (mapping[field] !== undefined || REQUIRED.some(required => required === field)) {
      throw new CsvError(`Missing CSV header "${source}" for ${field}`, header.line);
    }
  }
  if (new Set(indexes.values()).size !== indexes.size) {
    throw new CsvError('One CSV column cannot be mapped to multiple item fields', header.line);
  }
  return indexes;
}

export async function readImport(input: CsvStream, mapping: CsvMapping): Promise<ImportFile> {
  const file: ImportFile = { rowsRead: 0, rows: [], errors: [], tooLarge: false };
  let width = 0;
  let indexes: Map<Field, number> | undefined;
  let headerLine = 1;
  try {
    for await (const row of records(input)) {
      if (!indexes) {
        indexes = mapHeaders(row, mapping);
        width = row.cells.length;
        headerLine = row.line;
        continue;
      }
      if (file.rowsRead === MAX_ROWS) throw new CsvError('CSV exceeds 1000 data rows', row.line, true);
      file.rowsRead++;
      if (row.cells.length !== width) {
        file.errors.push({ line: row.line, message: `Expected ${width} columns, got ${row.cells.length}` });
        continue;
      }
      const headerIndexes = indexes;
      const cell = (field: Field) => row.cells[headerIndexes.get(field) ?? -1] ?? '';
      const name = cell('name').trim();
      const category = cell('category').trim();
      const quantity = integer(cell('quantity').trim());
      const locationId = integer(cell('locationId').trim());
      const sku = cell('sku') || undefined;
      const description = cell('description');

      if (!name) file.errors.push({ line: row.line, field: 'name', message: 'Item name is required' });
      if (!category) file.errors.push({ line: row.line, field: 'category', message: 'Category is required' });
      if (quantity === undefined) {
        file.errors.push({ line: row.line, field: 'quantity', message: 'Quantity must be a non-negative safe integer' });
      }
      if (!locationId) {
        file.errors.push({ line: row.line, field: 'locationId', message: 'Location ID must be a positive safe integer' });
      }
      if (name && category && quantity !== undefined && locationId) {
        file.rows.push({ line: row.line, item: {
          name, category, quantity, locationId, sku, description: description.trim() ? description : undefined,
        } });
      }
    }
    if (file.rowsRead === 0) throw new CsvError('CSV must contain a header and at least one data row', headerLine);
  } catch (cause) {
    if (!(cause instanceof CsvError)) throw cause;
    file.errors.push({ line: cause.line, message: cause.message });
    file.tooLarge = cause.tooLarge;
  }
  return file;
}
