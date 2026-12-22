import { describe, expect, it } from 'vitest';
import { EnterpriseTable } from '../src/enterprise-table.js';

describe('rowToFeature', () => {
  it('keeps stored columns whose names start with the shape column name', () => {
    const table = Object.create(EnterpriseTable.prototype);
    const feature = table.rowToFeature(
      {
        OBJECTID: 7,
        ShapeStdErrorE: 0.03,
        ShapeStdErrorN: null,
        Shape: Buffer.alloc(4),
        Shape_WKB: null,
        Shape_SRID: 2881,
      },
      'Shape'
    );
    expect(feature.id).toBe(7);
    expect(feature.attributes).toEqual({ ShapeStdErrorE: 0.03, ShapeStdErrorN: null });
  });
});
