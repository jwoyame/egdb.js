/**
 * A write that fails part way must leave the edit session able to try again.
 * No server needed: the fake connection fails the statements a test names.
 */
import { describe, expect, it } from 'vitest';
import { EditSession } from '../src/edit-session';

const info = {
  name: 'shp', physicalName: 'dbo.shp', schema: 'dbo', isFeatureClass: true,
  registrationId: 31, isVersioned: true, shapeFieldName: 'Shape',
};
const shape = { type: 'LineString', coordinates: [[0, 0], [10, 0]], srid: 2236 };

/** `shape` as the well-known binary a lookup reads back. */
function wkb(): Buffer {
  const b = Buffer.alloc(9 + shape.coordinates.length * 16);
  b.writeUInt8(1, 0);
  b.writeUInt32LE(2, 1);
  b.writeUInt32LE(shape.coordinates.length, 5);
  shape.coordinates.flat().forEach((v, i) => b.writeDoubleLE(v, 9 + i * 8));
  return b;
}

function setup(opts: { inAdds: boolean; failOn?: RegExp[]; deleted?: boolean }) {
  const failOn = [...(opts.failOn ?? [])];
  const writes: string[] = [];
  const connection = {
    driver: 'sqlserver' as const,
    async query(sql: string) {
      if (/INFORMATION_SCHEMA/.test(sql)) return [{ COLUMN_NAME: 'GDB_GEOMATTR_DATA', DATA_TYPE: 'varbinary' }];
      if (/parent_state_id/.test(sql)) return [{ state_id: 1 }];
      if (/SELECT 1 FROM \[dbo\]\.\[D31\]/.test(sql)) return opts.deleted ? [{}] : [];
      if (/SELECT 1 FROM/.test(sql)) return opts.inAdds ? [{}] : [];
      // The lookup finds an earlier row in the base table.
      return /FROM \[dbo\]\.\[shp\]/.test(sql) ? [{ OBJECTID: 1, wkb: wkb(), srid: 2236 }] : [];
    },
    async execute(sql: string) {
      writes.push(sql);
      if (failOn[0]?.test(sql)) {
        failOn.shift();
        throw new Error('write failed');
      }
      return { rowsAffected: 1 };
    },
  };
  const table = { metadata: { fields: [{ name: 'VAL', type: 1 }, { name: 'Shape', type: 7 }] } };
  const session = Object.create(EditSession.prototype);
  Object.assign(session, {
    connection, stateId: 1, versionInfo: { owner: 'sde', name: 'v' }, sessionState: 'open',
    tableCache: new Map([['shp', table]]), tableInfoCache: new Map([['shp', info]]),
    undoStack: [], redoStack: [], modifiedTables: new Set(), geodatabase: { logger: { warn: () => {} } },
    getVersionedFeature: async () => ({ id: 1, attributes: { VAL: 1 }, geometry: undefined }),
  });
  return { session: session as EditSession, writes };
}

describe('a write that fails part way', () => {
  it('takes the new row out again when the earlier row cannot be marked deleted', async () => {
    const { session, writes } = setup({ inAdds: false, failOn: [/^INSERT INTO \[dbo\]\.\[D31\]/] });
    await expect(session.update('shp', 1, { VAL: 2 })).rejects.toThrow('write failed');
    expect(writes.slice(-2)).toEqual([
      expect.stringMatching(/^DELETE FROM \[dbo\]\.\[D31\]/),
      expect.stringMatching(/^DELETE FROM \[dbo\]\.\[a31\]/),
    ]);
    expect(session.undoCount).toBe(0);
  });

  it('does not update a feature this session deleted', async () => {
    const { session, writes } = setup({ inAdds: false, deleted: true });
    expect(await session.update('shp', 1, { VAL: 2 })).toBe(false);
    expect(writes).toEqual([]);
  });

  it('reports the first error when the cleanup fails too', async () => {
    const { session } = setup({ inAdds: false, failOn: [/^INSERT INTO \[dbo\]\.\[D31\]/, /^DELETE/] });
    await expect(session.update('shp', 1, { VAL: 2 })).rejects.toThrow('write failed');
  });

  it('keeps an undo that failed, so it can be run again', async () => {
    const { session } = setup({ inAdds: false, failOn: [/^DELETE FROM \[dbo\]\.\[D31\]/] });
    await session.update('shp', 1, { VAL: 2 });
    await expect(session.undo()).rejects.toThrow('write failed');
    expect([session.undoCount, session.redoCount]).toEqual([1, 0]);
    await session.undo();
    expect([session.undoCount, session.redoCount]).toEqual([0, 1]);
  });

  it('keeps a redo that failed, and leaves no extra row behind', async () => {
    const { session, writes } = setup({ inAdds: false });
    await session.update('shp', 1, { VAL: 2 });
    await session.undo();
    const connection = (session as unknown as { connection: { execute: (sql: string) => Promise<unknown> } }).connection;
    const run = connection.execute;
    connection.execute = async (sql) => {
      if (/^INSERT INTO \[dbo\]\.\[D31\]/.test(sql)) throw new Error('write failed');
      return run(sql);
    };
    await expect(session.redo()).rejects.toThrow('write failed');
    expect(writes.at(-1)).toMatch(/^DELETE FROM \[dbo\]\.\[a31\]/);
    expect([session.undoCount, session.redoCount]).toEqual([0, 1]);
    connection.execute = run;
    await session.redo();
    expect([session.undoCount, session.redoCount]).toEqual([1, 0]);
  });
});
