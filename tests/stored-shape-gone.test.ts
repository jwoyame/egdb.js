/**
 * The row a shape is copied from can be moved or deleted before the write runs.
 * The write must then fail instead of storing an empty shape. No server needed:
 * the fake connection reports the row counts SQL Server would.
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

function setup(opts: { inAdds: boolean; goneBeforeLookup?: boolean }) {
  const writes: string[] = [];
  const connection = {
    driver: 'sqlserver' as const,
    async query(sql: string) {
      if (/INFORMATION_SCHEMA/.test(sql)) return [{ COLUMN_NAME: 'GDB_GEOMATTR_DATA', DATA_TYPE: 'varbinary' }];
      if (/parent_state_id/.test(sql)) return [{ state_id: 1 }];
      if (/SELECT 1 FROM/.test(sql)) return opts.inAdds ? [{}] : [];
      if (opts.goneBeforeLookup) return [];
      // The lookup finds an earlier row in the base table.
      return /FROM \[dbo\]\.\[shp\]/.test(sql) ? [{ OBJECTID: 1, wkb: wkb(), srid: 2236 }] : [];
    },
    async execute(sql: string) {
      writes.push(sql);
      // A statement that reads its row from the source writes nothing once that row is gone.
      // One that reads the source in a subquery writes the row anyway, with NULL.
      return { rowsAffected: /AS src\b/.test(sql) ? 0 : 1 };
    },
  };
  const table = { metadata: { fields: [{ name: 'VAL', type: 1 }, { name: 'Shape', type: 7 }] } };
  const session = Object.create(EditSession.prototype);
  Object.assign(session, {
    connection, stateId: 1, versionInfo: { owner: 'sde', name: 'v' }, sessionState: 'open',
    tableCache: new Map([['shp', table]]), tableInfoCache: new Map([['shp', info]]),
    undoStack: [], redoStack: [], modifiedTables: new Set(),
    getVersionedFeature: async () => ({ id: 1, attributes: { VAL: 1 }, geometry: undefined }),
  });
  return { session: session as EditSession, writes };
}

describe('copying a shape from a row that is no longer there', () => {
  it('fails an update that writes a new row, and marks nothing as deleted', async () => {
    const { session, writes } = setup({ inAdds: false });
    await expect(session.update('shp', 1, { VAL: 2 })).rejects.toThrow(/shape/i);
    expect(writes.filter((sql) => /\[D31\]/.test(sql))).toEqual([]);
    expect(session.undoCount).toBe(0);
  });

  it('fails an update of a row already in this state', async () => {
    const { session } = setup({ inAdds: true });
    await expect(session.update('shp', 1, { VAL: 2, Shape: shape })).rejects.toThrow(/shape/i);
    expect(session.undoCount).toBe(0);
  });

  it('fails when the row is gone before it is looked up', async () => {
    const { session, writes } = setup({ inAdds: false, goneBeforeLookup: true });
    await expect(session.update('shp', 1, { VAL: 2 })).rejects.toThrow(/shape/i);
    expect(writes).toEqual([]);
  });
});
