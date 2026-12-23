import { describe, expect, it } from 'vitest';
import { EnterpriseTable } from '../src/enterprise-table.js';
import { parseWkb } from '../src/parsers/geometry-parser.js';
import { geometryToWkt } from '../src/parsers/geometry-writer.js';

// The hex strings are what SQL Server returns from Shape.AsBinaryZM() for the text in each name.
const read = (hex: string) => parseWkb(Buffer.from(hex, 'hex')) as any;
const POINT_Z = '01E9030000000000000000F03F00000000000000400000000000000840';
const POINT_M = '01D1070000000000000000F03F00000000000000400000000000001040';
const POINT_ZM = '01B90B0000000000000000F03F000000000000004000000000000008400000000000001040';
const LINE_PART_Z = '01EA03000002000000000000000000000000000000000000000000000000000000000000000000F03F000000000000F03F000000000000F87F';
const ARC_Z0 = '01F003000003000000000000000000000000000000000000000000000000000000000000000000144000000000000014400000000000000000000000000000244000000000000000000000000000000000';

describe('Z and M values', () => {
  it.each([
    ['POINT (1 2 3)', POINT_Z, { z: 3 }],
    ['POINT (1 2 NULL 4)', POINT_M, { m: 4 }],
    ['POINT (1 2 3 4)', POINT_ZM, { z: 3, m: 4 }],
    ['CIRCULARSTRING (0 0 0, 5 5 0, 10 0 0)', ARC_Z0, { z: 0 }],
  ])('reads %s with two numbers per vertex and writes it back the same', (wkt, hex, zm) => {
    const g = read(hex);
    expect(g.zm).toEqual(zm);
    expect(JSON.stringify(g.coordinates)).toBe(JSON.stringify(g.coordinates.length === 2 && typeof g.coordinates[0] === 'number'
      ? [1, 2] : [[0, 0], [5, 5], [10, 0]]));
    expect(geometryToWkt(g)).toBe(wkt);
  });

  it('keeps values that differ between vertices', () => {
    const g = read(LINE_PART_Z);
    expect(g.coordinates).toEqual([[0, 0], [1, 1]]);
    expect(geometryToWkt(g)).toBe('LINESTRING (0 0 0, 1 1)');
  });

  it('keeps them through JSON and a rebuilt coordinate list', () => {
    const stored = JSON.parse(JSON.stringify(read(ARC_Z0)));
    expect(geometryToWkt({ type: 'LineString', coordinates: [[7, 7], [0, 0]], zm: stored.zm } as any))
      .toBe('LINESTRING (7 7 0, 0 0 0)');
  });

  it('writes a geometry without Z or M exactly as before', () => {
    const line = { type: 'LineString', coordinates: [[0.5, 1], [2, 3, 99]] } as any;
    expect(geometryToWkt(line)).toBe('LINESTRING (0.5 1, 2 3)');
    const flat = read('010100000000000000000000400000000000000840');
    expect(flat).not.toHaveProperty('zm');
    expect(geometryToWkt(flat)).toBe('POINT (2 3)');
  });

  it('asks SQL Server for Z and M when reading', () => {
    const table = Object.create(EnterpriseTable.prototype);
    Object.assign(table, {
      connection: { driver: 'sqlserver' },
      tableInfo: { name: 't', shapeFieldName: 'Shape' },
      _metadata: { fields: [{ name: 'OBJECTID' }] },
    });
    expect(table.buildSelectClause()).toContain('[Shape].AsBinaryZM() as [Shape_WKB]');
  });
});
