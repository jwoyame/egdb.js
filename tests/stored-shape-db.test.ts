/**
 * A rewritten row keeps its stored Z/M values and GDB_GEOMATTR_DATA.
 * Needs a scratch SQL Server; see tests/compress/db.ts for the EGDB_COMPRESS_* variables.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditSession } from '../src/edit-session.js';
import { EnterpriseTable } from '../src/enterprise-table.js';
import { getStatesInRange } from '../src/reconcile/find-ancestor.js';
import { connectScratch, HAVE_DB } from './compress/db.js';

const info = {
  name: 'shp', physicalName: 'dbo.shp', schema: 'dbo', isFeatureClass: true,
  registrationId: 31, isVersioned: true, shapeFieldName: 'Shape',
};
const LINE = 'LINESTRING (0 0 0, 10.125 0 0)';
const ATTR = '0x3200009001020304';

describe.skipIf(!HAVE_DB)('versioned rewrite of a stored shape', () => {
  let db: Awaited<ReturnType<typeof connectScratch>>;

  beforeAll(async () => {
    db = await connectScratch('egdb_stored_shape_test');
    for (const t of ['shp', 'a31', 'D31']) await db.execute(`DROP TABLE IF EXISTS dbo.${t};`);
    const cols = 'VAL INT NULL, Shape geometry NULL, GDB_GEOMATTR_DATA varbinary(max) NULL';
    await db.execute(`CREATE TABLE dbo.shp (OBJECTID INT PRIMARY KEY, ${cols});`);
    await db.execute(`CREATE TABLE dbo.a31 (OBJECTID INT, SDE_STATE_ID BIGINT, ${cols});`);
    await db.execute('CREATE TABLE dbo.D31 (SDE_DELETES_ROW_ID INT, SDE_STATE_ID BIGINT, DELETED_AT BIGINT);');
  }, 60000);

  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    for (const t of ['dbo.shp', 'dbo.a31', 'dbo.D31', 'sde.SDE_states']) await db.execute(`DELETE FROM ${t};`);
    for (const s of [0, 1, 2, 3]) {
      await db.execute(`INSERT INTO sde.SDE_states (state_id, lineage_name, parent_state_id) VALUES (${s}, ${s + 1}, ${Math.max(s - 1, 0)});`);
    }
    await db.execute(`INSERT INTO dbo.shp VALUES (1, 1, geometry::STGeomFromText('${LINE}', 2236), ${ATTR});`);
  });

  /** An edit session at one state, without the version and lock bookkeeping. */
  async function session(state: number) {
    const states = await getStatesInRange(db, state, 0);
    const table = new (EnterpriseTable as any)(db, info, async () => states);
    table._metadata = { fields: [{ name: 'OBJECTID', type: 6 }, { name: 'VAL', type: 1 }, { name: 'Shape', type: 7 }] };
    const s = Object.create(EditSession.prototype);
    Object.assign(s, {
      connection: db, stateId: state, versionInfo: { owner: 'sde', name: 'v' }, sessionState: 'open',
      tableCache: new Map([['shp', table]]), tableInfoCache: new Map([['shp', info]]),
      undoStack: [], redoStack: [], modifiedTables: new Set(),
    });
    return { s: s as EditSession, table };
  }
  const read = async (table: any) => {
    for await (const f of table.stream({ version: 'sde.v', where: 'OBJECTID = 1' })) return f;
    throw new Error('row missing');
  };
  const stored = async (state: number) => (await db.query<{ wkt: string | null; attr: string | null }>(
    `SELECT Shape.AsTextZM() AS wkt, CONVERT(varchar(max), GDB_GEOMATTR_DATA, 1) AS attr FROM dbo.a31 WHERE SDE_STATE_ID = ${state}`))[0]!;
  const line = (coordinates: number[][]) => ({ type: 'LineString', coordinates, srid: 2236 });

  it('copies the shape and its extra data when only attributes change', async () => {
    const { s } = await session(1);
    await s.update('shp', 1, { VAL: 2 });
    expect(await stored(1)).toEqual({ wkt: LINE, attr: ATTR });
  });

  it('keeps Z on a changed shape and drops the extra data that described the old one', async () => {
    const { s } = await session(1);
    await s.update('shp', 1, { Shape: line([[0, 0], [12, 0]]) });
    expect(await stored(1)).toEqual({ wkt: 'LINESTRING (0 0 0, 12 0 0)', attr: null });
  });

  it('gets the earlier row back when a replay writes the earlier shape', async () => {
    await (await session(1)).s.update('shp', 1, { Shape: line([[0, 0], [12, 0]]) });
    await (await session(2)).s.update('shp', 1, { Shape: line([[0, 0], [10.125, 1e-11]]) });
    expect(await stored(2)).toEqual({ wkt: LINE, attr: ATTR });
  });

  it('drops the extra data when a row already written in this state changes shape', async () => {
    const { s } = await session(1);
    await s.update('shp', 1, { VAL: 2 });
    await s.update('shp', 1, { VAL: 3 });
    expect(await stored(1)).toEqual({ wkt: LINE, attr: ATTR });
    await s.update('shp', 1, { Shape: line([[0, 0], [12, 0]]) });
    expect(await stored(1)).toEqual({ wkt: 'LINESTRING (0 0 0, 12 0 0)', attr: null });
  });

  it('restores the shape and extra data on session undo and redo', async () => {
    const { s } = await session(1);
    await s.update('shp', 1, { VAL: 2 });
    await s.update('shp', 1, { Shape: line([[0, 0], [12, 0]]) });
    await s.undo();
    expect(await stored(1)).toEqual({ wkt: LINE, attr: ATTR });
    await s.redo();
    expect(await stored(1)).toEqual({ wkt: 'LINESTRING (0 0 0, 12 0 0)', attr: null });
  });

  it('looks up the states of a session once', async () => {
    const { s } = await session(1);
    const query = vi.spyOn(db, 'query');
    await s.update('shp', 1, { Shape: line([[0, 0], [12, 0]]) });
    await s.update('shp', 1, { Shape: line([[0, 0], [13, 0]]) });
    // Reads of the row walk the states with the table's own lookup, stubbed per session here.
    const walks = query.mock.calls.filter(([sql]) => /parent_state_id/.test(sql)).length;
    query.mockRestore();
    expect(walks).toBe(1);
  });

  it('leaves an empty shape empty', async () => {
    await db.execute(`UPDATE dbo.shp SET Shape = geometry::STGeomFromText('LINESTRING EMPTY', 2236);`);
    const { s, table } = await session(1);
    expect((await read(table)).geometry.coordinates).toEqual([]);
    await s.update('shp', 1, { VAL: 2 });
    expect((await stored(1)).wkt).toBe('LINESTRING EMPTY');
  });

  describe('when the source row goes away before the write', () => {
    const tables = ['a31', 'D31'];
    const rows = async () => Promise.all(tables.map(async (t) => (await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM dbo.${t};`))[0]!.n));

    /** Run `change` just before the next statement that writes a row of a31. */
    function beforeWrite(change: string) {
      const execute = db.execute.bind(db);
      const spy = vi.spyOn(db, 'execute').mockImplementation(async (sql, params) => {
        if (/(INSERT INTO|UPDATE)\s+(\[dbo\]\.\[a31\]|t\b)/.test(sql)) {
          spy.mockRestore();
          await execute(change);
        }
        return execute(sql, params);
      });
      return spy;
    }
    afterEach(() => { vi.restoreAllMocks(); });

    it('fails a new row when the base row is deleted', async () => {
      const { s } = await session(1);
      beforeWrite('DELETE FROM dbo.shp;');
      await expect(s.update('shp', 1, { VAL: 2 })).rejects.toThrow(/shape/i);
      expect(await rows()).toEqual([0, 0]);
    });

    it('fails when a compress moves the row to the base table', async () => {
      await (await session(1)).s.update('shp', 1, { Shape: line([[0, 0], [12, 0]]) });
      await db.execute('DELETE FROM dbo.D31;');
      const { s } = await session(2);
      const table = (s as any).tableCache.get('shp');
      const current = await read(table);
      (s as any).getVersionedFeature = async () => current;
      beforeWrite('DELETE FROM dbo.shp; INSERT INTO dbo.shp SELECT OBJECTID, VAL, Shape, GDB_GEOMATTR_DATA FROM dbo.a31; DELETE FROM dbo.a31;');
      await expect(s.update('shp', 1, { VAL: 2 })).rejects.toThrow(/shape/i);
      expect(await rows()).toEqual([0, 0]);
    });

    it('leaves a row of this state unchanged when its source is deleted', async () => {
      const { s } = await session(1);
      await s.update('shp', 1, { Shape: line([[0, 0], [12, 0]]) });
      beforeWrite('DELETE FROM dbo.shp;');
      await expect(s.update('shp', 1, { VAL: 3, Shape: line([[0, 0], [10.125, 0]]) })).rejects.toThrow(/shape/i);
      expect((await stored(1)).wkt).toBe('LINESTRING (0 0 0, 12 0 0)');
    });

    it('fails an undo and a redo whose source is deleted', async () => {
      const { s } = await session(1);
      await s.update('shp', 1, { VAL: 2 });
      await s.update('shp', 1, { Shape: line([[0, 0], [12, 0]]) });
      beforeWrite('DELETE FROM dbo.shp;');
      await expect(s.undo()).rejects.toThrow(/shape/i);
      expect((await stored(1)).wkt).toBe('LINESTRING (0 0 0, 12 0 0)');

      await db.execute(`DELETE FROM dbo.a31; DELETE FROM dbo.D31; INSERT INTO dbo.shp VALUES (1, 1, geometry::STGeomFromText('${LINE}', 2236), ${ATTR});`);
      const other = (await session(1)).s;
      await other.update('shp', 1, { VAL: 2 });
      await other.undo();
      beforeWrite('DELETE FROM dbo.shp;');
      await expect(other.redo()).rejects.toThrow(/shape/i);
      expect(await rows()).toEqual([0, 0]);
    });

    it('writes nothing inside a transaction the caller keeps open and commits', async () => {
      const { s } = await session(1);
      await db.withTransaction(async () => {
        beforeWrite('DELETE FROM dbo.shp;');
        await expect(s.update('shp', 1, { VAL: 2 })).rejects.toThrow(/shape/i);
      });
      expect(await rows()).toEqual([0, 0]);
    });
  });

});
