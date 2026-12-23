/**
 * A write that fails part way must leave the rows right and the step able to
 * run again, on a real server. Triggers make the chosen statement fail.
 * Needs a scratch SQL Server; see tests/compress/db.ts for the EGDB_COMPRESS_* variables.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EditSession } from '../src/edit-session.js';
import { EnterpriseTable } from '../src/enterprise-table.js';
import { getStatesInRange } from '../src/reconcile/find-ancestor.js';
import { connectScratch, HAVE_DB } from './compress/db.js';

const info = {
  name: 'shp', physicalName: 'dbo.shp', schema: 'dbo', isFeatureClass: true,
  registrationId: 31, isVersioned: true, shapeFieldName: 'Shape',
};

describe.skipIf(!HAVE_DB)('versioned edits that fail part way', () => {
  let db: Awaited<ReturnType<typeof connectScratch>>;

  beforeAll(async () => {
    db = await connectScratch('egdb_retry_test');
    for (const t of ['shp', 'a31', 'D31']) await db.execute(`DROP TABLE IF EXISTS dbo.${t};`);
    const cols = 'VAL INT NULL, Shape geometry NULL, GDB_GEOMATTR_DATA varbinary(max) NULL';
    await db.execute(`CREATE TABLE dbo.shp (OBJECTID INT PRIMARY KEY, ${cols});`);
    await db.execute(`CREATE TABLE dbo.a31 (OBJECTID INT, SDE_STATE_ID BIGINT, ${cols}, PRIMARY KEY (OBJECTID, SDE_STATE_ID));`);
    await db.execute('CREATE TABLE dbo.D31 (SDE_DELETES_ROW_ID INT, SDE_STATE_ID BIGINT, DELETED_AT BIGINT, PRIMARY KEY (SDE_DELETES_ROW_ID, SDE_STATE_ID));');
  }, 60000);

  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    await db.execute('DROP TRIGGER IF EXISTS dbo.fail_mark;');
    await db.execute('DROP TRIGGER IF EXISTS dbo.fail_row;');
    for (const t of ['dbo.shp', 'dbo.a31', 'dbo.D31', 'sde.SDE_states']) await db.execute(`DELETE FROM ${t};`);
    for (const s of [0, 1]) {
      await db.execute(`INSERT INTO sde.SDE_states (state_id, lineage_name, parent_state_id) VALUES (${s}, ${s + 1}, 0);`);
    }
    await db.execute(`INSERT INTO dbo.shp VALUES (1, 1, geometry::STGeomFromText('LINESTRING (0 0, 10 0)', 2236), 0x32);`);
  });

  /** An edit session at state 1, without the version and lock bookkeeping. */
  async function session() {
    const states = await getStatesInRange(db, 1, 0);
    const table = new (EnterpriseTable as any)(db, info, async () => states);
    table._metadata = { fields: [{ name: 'OBJECTID', type: 6 }, { name: 'VAL', type: 1 }, { name: 'Shape', type: 7 }] };
    const s = Object.create(EditSession.prototype);
    // The saved version does not see this session's edits, so lookups return the base row.
    let saved: unknown;
    for await (const f of table.stream({ version: 'sde.v', where: 'OBJECTID = 1' })) saved = f;
    Object.assign(s, {
      connection: db, stateId: 1, versionInfo: { owner: 'sde', name: 'v' }, sessionState: 'open',
      tableCache: new Map([['shp', table]]), tableInfoCache: new Map([['shp', info]]),
      undoStack: [], redoStack: [], modifiedTables: new Set(), geodatabase: { logger: { warn: () => {} } },
      getVersionedFeature: async () => saved,
    });
    return s as EditSession;
  }

  const fail = (name: string, table: string, event: 'INSERT' | 'DELETE') =>
    db.execute(`CREATE TRIGGER dbo.${name} ON dbo.${table} AFTER ${event} AS THROW 50001, 'write failed', 1;`);
  const allow = (name: string) => db.execute(`DROP TRIGGER dbo.${name};`);
  const count = async (table: string) =>
    (await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM dbo.${table};`))[0]!.n;
  const rows = async () => [await count('a31'), await count('D31')];
  const stacks = (s: EditSession) => [s.undoCount, s.redoCount];

  it('writes the new row and its mark, then undoes and redoes them', async () => {
    const s = await session();
    expect(await s.update('shp', 1, { VAL: 2 })).toBe(true);
    expect(await rows()).toEqual([1, 1]);
    await s.undo();
    expect(await rows()).toEqual([0, 0]);
    await s.redo();
    expect(await rows()).toEqual([1, 1]);
  });

  it('takes the new row out when the mark fails, and the retry works', async () => {
    const s = await session();
    await fail('fail_mark', 'D31', 'INSERT');
    await expect(s.update('shp', 1, { VAL: 2 })).rejects.toThrow('write failed');
    expect(await rows()).toEqual([0, 0]);
    expect(stacks(s)).toEqual([0, 0]);
    await allow('fail_mark');
    await s.update('shp', 1, { VAL: 2 });
    expect(await rows()).toEqual([1, 1]);
  });

  it('keeps an undo that failed half way, and the retry finishes it', async () => {
    const s = await session();
    await s.update('shp', 1, { VAL: 2 });
    await fail('fail_mark', 'D31', 'DELETE');
    await expect(s.undo()).rejects.toThrow('write failed');
    expect(await rows()).toEqual([0, 1]);
    expect(stacks(s)).toEqual([1, 0]);
    // A mark with no new row reads as deleted until the undo is finished.
    expect(await s.update('shp', 1, { VAL: 3 })).toBe(false);
    await allow('fail_mark');
    await s.undo();
    expect(await rows()).toEqual([0, 0]);
    expect(stacks(s)).toEqual([0, 1]);
  });

  it('keeps a redo whose mark failed, and the retry works', async () => {
    const s = await session();
    await s.update('shp', 1, { VAL: 2 });
    await s.undo();
    await fail('fail_mark', 'D31', 'INSERT');
    await expect(s.redo()).rejects.toThrow('write failed');
    expect(await rows()).toEqual([0, 0]);
    expect(stacks(s)).toEqual([0, 1]);
    await allow('fail_mark');
    await s.redo();
    expect(await rows()).toEqual([1, 1]);
  });

  it('keeps an undo of a second edit that failed', async () => {
    const s = await session();
    await s.update('shp', 1, { VAL: 2 });
    await s.update('shp', 1, { VAL: 3 });
    await db.execute("CREATE TRIGGER dbo.fail_row ON dbo.a31 AFTER UPDATE AS THROW 50001, 'write failed', 1;");
    await expect(s.undo()).rejects.toThrow('write failed');
    expect(stacks(s)).toEqual([2, 0]);
    await allow('fail_row');
    await s.undo();
    expect(stacks(s)).toEqual([1, 1]);
  });

  it('does not update a feature this session deleted, and undo brings it back', async () => {
    const s = await session();
    await s.delete('shp', 1);
    expect(await s.update('shp', 1, { VAL: 2 })).toBe(false);
    expect(await rows()).toEqual([0, 1]);
    await s.undo();
    expect(await rows()).toEqual([0, 0]);
    expect(await s.update('shp', 1, { VAL: 2 })).toBe(true);
  });

  it('leaves nothing behind when the mark fails inside a transaction', async () => {
    const s = await session();
    await fail('fail_mark', 'D31', 'INSERT');
    await expect(db.withTransaction(async () => { await s.update('shp', 1, { VAL: 2 }); })).rejects.toThrow('write failed');
    expect(await rows()).toEqual([0, 0]);
  });
});
