/**
 * Find an earlier row of a feature whose shape can be copied inside the
 * database. A copy keeps what the Geometry object cannot carry exactly: the
 * stored bytes of the shape and GDB_GEOMATTR_DATA (Esri's own copy of the shape,
 * with vertex ids and curves). SQL Server only.
 */
import type { IDatabaseConnection } from './connections/connection';
import { parseWkb } from './parsers/geometry-parser';
import { mapPositions, zmLookup } from './parsers/shape-zm';
import { getTableColumnsCached } from './reconcile/set-copy';
import type { Geometry, TableInfo } from './types';
import { buildIntegerList, validatePositiveInteger } from './utils/sql-helpers';

export const SHAPE_DATA_COLUMN = 'GDB_GEOMATTR_DATA';

/** Positions closer than this are the same; a rewrite through WKT can move one by about 1e-10. */
const SAME_XY = 1e-8;

export async function hasShapeData(connection: IDatabaseConnection, tableInfo: TableInfo): Promise<boolean> {
  if (connection.driver !== 'sqlserver') return false;
  const columns = await getTableColumnsCached(connection, tableInfo.schema, `a${tableInfo.registrationId}`);
  return columns.some((c) => c.name.toUpperCase() === SHAPE_DATA_COLUMN);
}

/** True when `stored` has the positions of `wanted`, and its Z and M if `wanted` has any. */
export function sameShape(stored: Geometry, wanted: Geometry): boolean {
  const read = (geometry: Geometry) => {
    const positions: number[][] = [];
    const layout = mapPositions(geometry, (p) => { positions.push(p); return []; });
    return { layout: JSON.stringify([layout.type, layout.coordinates, layout.geometries, layout.segments, layout.rings], (k, v) => (k === 'srid' || k === 'zm' ? undefined : v)), positions };
  };
  const a = read(stored);
  const b = read(wanted);
  if (a.layout !== b.layout) return false;
  const zmA = zmLookup(stored.zm);
  const zmB = zmLookup(wanted.zm);
  return a.positions.every((p, i) => {
    const q = b.positions[i]!;
    if (Math.abs(p[0]! - q[0]!) > SAME_XY || Math.abs(p[1]! - q[1]!) > SAME_XY) return false;
    if (!wanted.zm) return true;
    const [z1, m1] = zmA(p);
    const [z2, m2] = zmB(q);
    return z1 === z2 && m1 === m2;
  });
}

/**
 * The row to copy from. The write statement must read it as a table named `src`,
 * so that it writes nothing if the row has been moved or deleted by then. A
 * subquery would write NULL instead.
 */
export interface SourceRow {
  from: string;
  where: string;
}

export interface StoredShape extends SourceRow {
  /** True when the row found is the one already written at `stateId`. */
  isCurrentState: boolean;
}

/**
 * The newest row of the feature, in `states` (the ones leading to `stateId`) or
 * in the base table, whose shape matches `wanted`. Without `wanted`, the newest row.
 */
export async function findStoredShape(
  connection: IDatabaseConnection,
  tableInfo: TableInfo,
  objectId: number,
  stateId: number,
  states: number[],
  wanted?: Geometry,
  srid?: number,
): Promise<StoredShape | null> {
  if (connection.driver !== 'sqlserver' || !tableInfo.shapeFieldName) return null;
  validatePositiveInteger(objectId, 'OBJECTID');
  const quote = (name: string) => `[${name.replace(/]/g, ']]')}]`;
  const schema = quote(tableInfo.schema);
  const shape = quote(tableInfo.shapeFieldName);
  const read = wanted ? `, ${shape}.AsBinaryZM() AS wkb, ${shape}.STSrid AS srid` : '';
  const matches = (row: { wkb?: Buffer | null; srid?: number }) => {
    if (!wanted) return true;
    const geometry = row.wkb ? parseWkb(row.wkb) : null;
    return !!geometry && (!srid || row.srid === srid) && sameShape(geometry, wanted);
  };
  const found = (table: string, state: number | null): StoredShape => ({
    isCurrentState: state === stateId,
    from: `${table} AS src`,
    where: `src.OBJECTID = ${objectId}${state === null ? '' : ` AND src.SDE_STATE_ID = ${state}`}`,
  });

  if (states.length > 0) {
    const adds = `${schema}.${quote(`a${tableInfo.registrationId}`)}`;
    const rows = await connection.query<{ state: number; wkb?: Buffer | null; srid?: number }>(
      `SELECT SDE_STATE_ID AS state${read} FROM ${adds} WHERE OBJECTID = @p0 `
      + `AND SDE_STATE_ID IN (${buildIntegerList(states, 'findStoredShape')}) ORDER BY SDE_STATE_ID DESC`,
      [objectId],
    );
    const row = rows.find(matches);
    if (row) return found(adds, Number(row.state));
  }
  const base = `${schema}.${quote(tableInfo.physicalName.split('.').pop()!)}`;
  const rows = await connection.query<{ wkb?: Buffer | null; srid?: number }>(
    `SELECT OBJECTID${read} FROM ${base} WHERE OBJECTID = @p0`,
    [objectId],
  );
  return rows.some(matches) ? found(base, null) : null;
}
