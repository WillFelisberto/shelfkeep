import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { LocationRepository } from '../src/repositories/locationRepository.js';
import { ItemRepository } from '../src/repositories/itemRepository.js';
import { InventoryService } from '../src/services/inventoryService.js';
import { createItemRouter } from '../src/routes/itemRoutes.js';

const columns = 'name,category,quantity,locationId,sku,description\n';

function setup(t: TestContext, hideTransactionState = false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(readFileSync('src/db/schema.sql', 'utf8'));
  const itemDb = hideTransactionState ? new Proxy(db, {
    get(target, property) {
      if (property === 'isTransaction') return undefined;
      const member = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  }) : db;
  const inventory = new InventoryService(new ItemRepository(itemDb), new LocationRepository(db));
  const location = inventory.createLocation({ name: 'Synthetic shelf' });
  return {
    db, inventory, location,
    totals() {
      const items = db.prepare('SELECT COUNT(*) AS items, COALESCE(SUM(quantity), 0) AS quantity FROM items').get()!;
      const audit = db.prepare('SELECT COUNT(*) AS audits FROM item_audit_logs').get()!;
      return { ...items, ...audit };
    },
  };
}

// Each byte is its own chunk, including the BOM, multibyte text, CRLF and quotes.
async function* chunks(text: string) {
  for (const byte of Buffer.from(text)) yield Uint8Array.of(byte);
}

test('validates a mapped preview and commits distinct items and audits', async (t) => {
  const { db, inventory, location, totals } = setup(t);
  const csv = '\uFEFFPart,Kind,Units,Bin,Code,Note\r\n'
    + `"Clé, ""long""",Tools,3,${location.id},0007,"Line 1\r\nLine 2"\r\n`
    + `Spare,Tools,0,${location.id},7,`;
  const mapping = { name: 'Part', category: 'Kind', quantity: 'Units', locationId: 'Bin', sku: 'Code', description: 'Note' };
  const preview = await inventory.importItems(chunks(csv), true, mapping);
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.report.preview, [
    { line: 2, item: { name: 'Clé, "long"', category: 'Tools', quantity: 3, locationId: location.id, sku: '0007', description: 'Line 1\r\nLine 2' } },
    { line: 4, item: { name: 'Spare', category: 'Tools', quantity: 0, locationId: location.id, sku: '7', description: undefined } },
  ]);
  assert.equal(preview.report.imported, 0);
  assert.deepEqual(totals(), { items: 0, quantity: 0, audits: 0 });

  const applied = await inventory.importItems(chunks(csv), false, mapping);
  assert.equal(applied.status, 201);
  assert.equal(applied.report.imported, 2);
  assert.deepEqual(totals(), { items: 2, quantity: 3, audits: 2 });
  const saved = db.prepare(`SELECT i.name, i.sku, i.quantity, i.location_id, a.action
    FROM items i JOIN item_audit_logs a ON a.item_id = i.id ORDER BY i.id`).all();
  assert.deepEqual(saved.map((r) => ({ ...r })), [
    { name: 'Clé, "long"', sku: '0007', quantity: 3, location_id: location.id, action: 'create' },
    { name: 'Spare', sku: '7', quantity: 0, location_id: location.id, action: 'create' },
  ]);
  const retried = await inventory.importItems(chunks(csv), false, mapping);
  assert.equal(retried.status, 422);
  assert.deepEqual(retried.report.errors.map(({ line, field }) => [line, field]), [[2, 'sku'], [4, 'sku']]);
  assert.deepEqual(totals(), { items: 2, quantity: 3, audits: 2 });
});

test('rejects row-specific validation failures without applying an otherwise valid row', async (t) => {
  const { inventory, location, totals } = setup(t);
  inventory.createItem({ name: 'Fixture existing', category: 'Tools', sku: '0001', quantity: 6, locationId: location.id });
  const csv = columns + [
    `Valid,Tools,3,${location.id},0002,`,
    `In file,Tools,1,${location.id},0002,`,
    `In stock,Tools,1,${location.id},0001,`,
    ` ,Tools,1.25,${location.id},0003,`,
    'Wrong shelf,Tools,1,999,0004,',
    `Missing quantity,Tools,,${location.id},0005,`,
    `Negative,Tools,-1,${location.id},0006,`,
    'Invalid shelf,Tools,1,0,0007,',
    'Wrong width,Tools',
  ].join('\n');
  const result = await inventory.importItems(chunks(csv), false);
  assert.equal(result.status, 422);
  assert.deepEqual(result.report.errors.map(({ line, field }) => [line, field]), [
    [3, 'sku'], [4, 'sku'], [5, 'name'], [5, 'quantity'], [6, 'locationId'],
    [7, 'quantity'], [8, 'quantity'], [9, 'locationId'], [10, undefined],
  ]);
  assert.deepEqual(totals(), { items: 1, quantity: 6, audits: 1 });
});

test('rejects malformed CSV, ambiguous mappings and limit violations', async (t) => {
  const { inventory, location, totals } = setup(t);
  const validLine = `First,Tools,3,${location.id},0007,`;
  const cases = [
    { csv: columns + validLine + '\n"Unclosed', status: 422, line: 3 },
    { csv: columns + validLine + '\n"Closed"x', status: 422, line: 3 },
    { csv: columns + validLine + '\nInvalid"quote', status: 422, line: 3 },
    { csv: 'name,name,quantity,locationId\n', status: 422, line: 1 },
    { csv: columns + validLine, mapping: { name: 'sku' }, status: 422, line: 1 },
    { csv: columns + validLine, mapping: { name: 'Unknown header' }, status: 422, line: 1 },
    { csv: columns, status: 422, line: 1 },
    { csv: columns + (`No SKU,Tools,1,${location.id},,\n`).repeat(1001), status: 413, line: 1002 },
    { csv: columns + '\n' + 'x'.repeat(1024 * 1024), byteLimit: true, status: 413, line: 1 },
  ];
  for (const { csv, mapping, byteLimit, status, line } of cases) {
    const input = byteLimit ? [Buffer.from(csv)] : chunks(csv);
    const result = await inventory.importItems(input, false, mapping);
    assert.equal(result.status, status);
    assert.equal(result.report.errors[0].line, line);
  }
  const invalidEncoding = await inventory.importItems([Uint8Array.of(0xff)], false);
  assert.equal(invalidEncoding.status, 422);
  assert.deepEqual(totals(), { items: 0, quantity: 0, audits: 0 });
});

test('rolls back item and audit changes when a later audit insert aborts', async (t) => {
  const { db, inventory, location, totals } = setup(t);
  inventory.createItem({ name: 'Baseline', category: 'Tools', sku: 'stable', quantity: 5, locationId: location.id });
  const batch = columns + `First,Tools,3,${location.id},first,\nSecond,Tools,8,${location.id},second,`;
  for (const action of ['ABORT', 'ROLLBACK']) {
    db.exec(`CREATE TRIGGER reject_second_audit BEFORE INSERT ON item_audit_logs
      WHEN (SELECT sku FROM items WHERE id = NEW.item_id) = 'second'
      BEGIN SELECT RAISE(${action}, 'Synthetic audit failure'); END;`);
    const result = await inventory.importItems(chunks(batch), false);
    assert.equal(result.status, 500);
    assert.equal(result.report.imported, 0);
    assert.equal(result.report.errors[0].line, 3);
    assert.deepEqual(totals(), { items: 1, quantity: 5, audits: 1 });
    assert.deepEqual(db.prepare('SELECT sku FROM items ORDER BY id').all().map(r => r.sku), ['stable']);
    db.exec('DROP TRIGGER reject_second_audit');
  }
  assert.equal((await inventory.importItems(chunks(batch), false)).status, 201);
  assert.deepEqual(totals(), { items: 3, quantity: 16, audits: 3 });
});

test('compares and stores padded SKU identifiers exactly', async (t) => {
  const { db, inventory, location, totals } = setup(t);
  inventory.createItem({ name: 'Padded existing', category: 'Tools', sku: ' 009 ', quantity: 6, locationId: location.id });
  const rejected = await inventory.importItems(chunks(columns + `Existing,Tools,2,${location.id}, 009 ,`), false);
  assert.equal(rejected.status, 422);
  assert.deepEqual(rejected.report.errors.map(({ line, field }) => [line, field]), [[2, 'sku']]);
  assert.deepEqual(totals(), { items: 1, quantity: 6, audits: 1 });

  const distinct = columns + `Unpadded,Tools,2,${location.id},009,\nNew padded,Tools,4,${location.id}," 010 ",`;
  const imported = await inventory.importItems(chunks(distinct), false);
  assert.equal(imported.status, 201);
  assert.deepEqual(db.prepare('SELECT sku FROM items ORDER BY id').all().map((r) => r.sku),
    [' 009 ', '009', ' 010 ']);
  assert.deepEqual(totals(), { items: 3, quantity: 12, audits: 3 });
});

test('reports invalid UTF-8 at the same record line across input chunk sizes', async (t) => {
  const { inventory, location, totals } = setup(t);
  const header = columns.replace('\n', '\r\n');
  const valid = `First,Tools,3,${location.id},0007,\r\n`;
  for (const prefix of ['', 'Second,Tools,1,1,0008,"Line one\r\n']) {
    const invalid = Buffer.concat([Buffer.from(header + valid + prefix), Buffer.of(0xff)]);
    for (const input of [[invalid], Array.from(invalid, (byte) => Uint8Array.of(byte))]) {
      const result = await inventory.importItems(input, false);
      assert.equal(result.status, 422);
      assert.equal(result.report.rowsRead, 1);
      assert.deepEqual(result.report.errors, [{ line: 3, message: 'CSV must be valid UTF-8' }]);
      assert.deepEqual(totals(), { items: 0, quantity: 0, audits: 0 });
    }
  }
});

test('keeps the row error when SQLite rolls back and the transaction getter is unavailable', async (t) => {
  const { db, inventory, location, totals } = setup(t, true);
  db.exec(`CREATE TRIGGER reject_second_audit BEFORE INSERT ON item_audit_logs
    WHEN (SELECT sku FROM items WHERE id = NEW.item_id) = 'second'
    BEGIN SELECT RAISE(ROLLBACK, 'Synthetic audit failure'); END;`);
  const batch = columns + `First,Tools,3,${location.id},first,\nSecond,Tools,8,${location.id},second,`;
  const result = await inventory.importItems(chunks(batch), false);
  assert.equal(result.status, 500);
  assert.equal(result.report.imported, 0);
  assert.deepEqual(result.report.errors, [{ line: 3, message: 'Could not save the item and its audit entry' }]);
  assert.deepEqual(totals(), { items: 0, quantity: 0, audits: 0 });
  db.exec('DROP TRIGGER reject_second_audit');
  assert.equal((await inventory.importItems(chunks(batch), false)).status, 201);
  assert.deepEqual(totals(), { items: 2, quantity: 11, audits: 2 });
});

test('HTTP creates a single item, previews CSV by default and requires explicit commit', async (t) => {
  const { inventory, location, totals } = setup(t);
  const app = express();
  app.use(express.json());
  app.use('/api/items', createItemRouter(inventory));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;

  async function post(path: string, mediaType: string, body: string) {
    return new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method: 'POST',
        headers: { 'Content-Type': mediaType, 'Content-Length': Buffer.byteLength(body) } }, (res) => {
        res.setEncoding('utf8');
        let text = '';
        res.on('data', part => { text += part; });
        res.on('end', () => resolve({ status: res.statusCode!, text }));
        res.on('error', reject);
      });
      req.setTimeout(2000, () => req.destroy(new Error('Synthetic HTTP request timed out')));
      req.on('error', reject);
      req.end(body);
    });
  }
  const single = await post('/api/items', 'application/json', JSON.stringify({
    name: 'Existing asset', category: 'Tools', sku: '001', quantity: 6, locationId: location.id,
  }));
  assert.equal(single.status, 201);
  assert.deepEqual(totals(), { items: 1, quantity: 6, audits: 1 });
  const batch = `Label,category,quantity,locationId,sku\nSecond asset,Tools,4,${location.id},002`;
  const path = '/api/items/import';
  const params = '?mapping=' + encodeURIComponent(JSON.stringify({ name: 'Label' }));
  const preview = await post(path + params, 'text/csv; charset=utf-8', batch);
  assert.equal(preview.status, 200);
  assert.equal(JSON.parse(preview.text).preview[0].item.sku, '002');
  assert.deepEqual(totals(), { items: 1, quantity: 6, audits: 1 });

  assert.equal((await post(path + '?dryRun=maybe', 'text/csv', batch)).status, 400);
  assert.equal((await post(path + '?mapping=broken', 'text/csv', batch)).status, 400);
  assert.equal((await post(path, 'application/json', '{}')).status, 415);
  assert.equal((await post(path + '?dryRun=false', 'text/csv', 'x'.repeat(1024 * 1024 + 1))).status, 413);
  assert.deepEqual(totals(), { items: 1, quantity: 6, audits: 1 });
  assert.equal((await post(path + params + '&dryRun=false', 'text/csv', batch)).status, 201);
  assert.deepEqual(totals(), { items: 2, quantity: 10, audits: 2 });
});
