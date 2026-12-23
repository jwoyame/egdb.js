/**
 * EnterpriseTable - Read and write features from an enterprise geodatabase table
 */

import type { IDatabaseConnection } from './connections/connection';
import { parseDefinitionXml } from './parsers/gdb-items-parser';
import { parseWkb } from './parsers/geometry-parser';
import { geometryToWkt, isValidGeometry, isWritableGeometry } from './parsers/geometry-writer';
import type {
  TableInfo,
  TableMetadata,
  FieldDefinition,
  Feature,
  Geometry,
  FieldType,
  QueryOptions,
  SpatialQueryOptions,
  SpatialQueryGeometry,
  SpatialRelationship,
} from './types';
import { buildIntegerList } from './utils/sql-helpers';

/** Options for insert operations */
export interface InsertOptions {
  /** SRID to use for geometry (defaults to table's spatial reference) */
  srid?: number;
}

/** Options for update operations */
export interface UpdateOptions {
  /** SRID to use for geometry updates */
  srid?: number;
}

/** Function type for getting version state lineage */
type StateLineageGetter = (versionName: string) => Promise<number[] | null>;

/** Function type for setting version context */
type VersionSetter = (versionName: string) => Promise<void>;

// SDE-internal columns that appear in INFORMATION_SCHEMA but should
// never be exposed as feature attributes. Definition XML omits them
// for the same reason; we filter them at merge time so the
// INFORMATION_SCHEMA augmentation doesn't reintroduce them.
//
//   sde_state_id        - versioning state pointer, only meaningful
//                         to SDE itself
//   gdb_geomattr_data   - varbinary side-table that ArcGIS uses for
//                         supplemental geometry attributes (curves,
//                         z/m where the WKT path doesn't carry them);
//                         not a logical attribute of the row
const SDE_INTERNAL_COLUMNS = new Set(['sde_state_id', 'gdb_geomattr_data']);

/**
 * Merge two field lists. The Definition XML in `sde.GDB_ITEMS` is rich
 * (alias, domain, length, etc.) but frozen at SDE-registration time;
 * any column added by `ALTER TABLE ... ADD COLUMN` after registration
 * is invisible there. INFORMATION_SCHEMA.COLUMNS reflects the live
 * schema. Trust XML where it has a field (richer metadata); for
 * columns INFORMATION_SCHEMA reports but XML doesn't, append them as
 * INFORMATION_SCHEMA-derived `FieldDefinition`s.
 *
 * Excluded from the result:
 *   - the geometry column (`shapeFieldName`) - egdb.js exposes
 *     geometry through `feature.geometry`, not via the field list.
 *   - SDE-internal columns (`sde_state_id`, `gdb_geomattr_data`) -
 *     present in INFORMATION_SCHEMA but never logical attributes.
 *
 * Exported for unit testing.
 */
export function mergeFieldDefinitions(
  xml: FieldDefinition[],
  live: FieldDefinition[],
  shapeFieldName: string | undefined,
): FieldDefinition[] {
  const isShape = (name: string) =>
    !!shapeFieldName && name.toLowerCase() === shapeFieldName.toLowerCase();
  const isSdeInternal = (name: string) =>
    SDE_INTERNAL_COLUMNS.has(name.toLowerCase());
  const drop = (name: string) => isShape(name) || isSdeInternal(name);

  // Single pass: emit the XML fields in order and remember their lower-
  // cased names for membership lookup; then append any
  // INFORMATION_SCHEMA-only columns at the end (ordinal order).
  const out: FieldDefinition[] = [];
  const xmlNamesLower = new Set<string>();
  for (const f of xml) {
    if (drop(f.name)) continue;
    out.push(f);
    xmlNamesLower.add(f.name.toLowerCase());
  }
  for (const f of live) {
    if (drop(f.name)) continue;
    if (xmlNamesLower.has(f.name.toLowerCase())) continue;
    out.push(f);
  }
  return out;
}

export class EnterpriseTable {
  private connection: IDatabaseConnection;
  private tableInfo: TableInfo;
  private _metadata: TableMetadata | null = null;
  private getStateLineage?: StateLineageGetter;
  private setVersionContext?: VersionSetter;

  private constructor(
    connection: IDatabaseConnection,
    tableInfo: TableInfo,
    getStateLineage?: StateLineageGetter,
    setVersionContext?: VersionSetter
  ) {
    this.connection = connection;
    this.tableInfo = tableInfo;
    this.getStateLineage = getStateLineage;
    this.setVersionContext = setVersionContext;
  }

  /**
   * Open a table for reading
   */
  static async open(
    connection: IDatabaseConnection,
    tableInfo: TableInfo,
    getStateLineage?: StateLineageGetter,
    setVersionContext?: VersionSetter
  ): Promise<EnterpriseTable> {
    const table = new EnterpriseTable(connection, tableInfo, getStateLineage, setVersionContext);
    await table.loadMetadata();
    return table;
  }

  /**
   * Get table name
   */
  get name(): string {
    return this.tableInfo.name;
  }

  /**
   * Get table metadata
   */
  get metadata(): TableMetadata {
    if (!this._metadata) {
      throw new Error('Metadata not loaded');
    }
    return this._metadata;
  }

  /**
   * Check if table is versioned
   */
  get isVersioned(): boolean {
    return this.tableInfo.isVersioned ?? false;
  }

  /**
   * Get registration ID (for versioned tables)
   */
  get registrationId(): number | undefined {
    return this.tableInfo.registrationId;
  }

  /**
   * Quote identifier based on database driver
   */
  private quoteId(name: string): string {
    // Escape the closing delimiter. Identifiers reaching here can come from a
    // caller-supplied attribute bag, and an unescaped `]` closes the bracket
    // early -- `execute` runs a batch, so that is statement injection, not
    // just a malformed name.
    return this.connection.driver === 'sqlserver'
      ? `[${name.replace(/]/g, ']]')}]`
      : `"${name.replace(/"/g, '""')}"`;
  }

  /**
   * Whether the table's metadata advertises an OBJECTID column. Views
   * may not have one; getFeature/getFeatures rely on it for the WHERE
   * clause and surface a clear error when missing.
   */
  private hasObjectIdColumn(): boolean {
    return !!this._metadata?.fields.some(f => f.name.toLowerCase() === 'objectid');
  }

  /**
   * Get fully qualified table name
   */
  private get qualifiedTableName(): string {
    return `${this.quoteId(this.tableInfo.schema)}.${this.quoteId(this.tableInfo.name)}`;
  }

  /**
   * Load table metadata. Builds the field list from the union of two
   * sources:
   *
   *   - Definition XML in `sde.GDB_ITEMS`: rich field metadata (alias,
   *     domain, geometry type, etc.) frozen at the moment the table
   *     was SDE-registered. Authoritative for what the SDE catalog
   *     thinks exists.
   *   - INFORMATION_SCHEMA.COLUMNS: authoritative for what currently
   *     exists in the table. Reflects post-registration `ALTER TABLE
   *     ... ADD COLUMN` additions that the Definition XML never knew
   *     about.
   *
   * Strategy: trust XML where it has a field, trust INFORMATION_SCHEMA
   * for the rest. Without this union, columns added after SDE
   * registration silently disappear from `feature.attributes` - we hit
   * this on Putnam where `pa.TAXPARCEL.LOWPARCELID` and
   * `pa.TAXPARCELLINES.Deed_Dimension` were added later and were
   * dropping out of stream() output.
   */
  private async loadMetadata(): Promise<void> {
    // Get Definition XML from GDB_ITEMS
    const sql = this.connection.driver === 'sqlserver'
      ? `SELECT Definition, DatasetSubtype1 FROM sde.GDB_ITEMS WHERE PhysicalName = @p0`
      : `SELECT "definition" as "Definition", "datasetsubtype1" as "DatasetSubtype1" FROM sde.gdb_items WHERE "physicalname" = $1`;

    const rows = await this.connection.query<{
      Definition: string;
      DatasetSubtype1: number;
    }>(sql, [this.tableInfo.physicalName]);

    let xmlFields: FieldDefinition[] = [];
    let geometryType = this.tableInfo.geometryType;

    if (rows.length > 0 && rows[0]?.Definition) {
      const parsed = parseDefinitionXml(rows[0].Definition);
      xmlFields = parsed.fields;
      // Use geometry type from Definition XML if available (more accurate)
      if (parsed.geometryType) {
        geometryType = parsed.geometryType;
      }
    }

    // INFORMATION_SCHEMA augmentation, three cases:
    //
    //   - non-versioned table with XML: union XML + INFORMATION_SCHEMA
    //     so post-registration `ALTER TABLE ADD COLUMN` additions
    //     appear in `feature.attributes`. (This is the bug we're
    //     fixing: cf. pa.TAXPARCEL.LOWPARCELID, pa.TAXPARCELLINES
    //     .Deed_Dimension on Putnam.)
    //
    //   - versioned table with XML: **skip** the union. ArcGIS does
    //     not propagate post-registration columns to the SDE-managed
    //     A/D delta tables or to `*_evw` views; injecting those
    //     columns into `_metadata.fields` would cause
    //     `buildVersionedQuery` and `buildEvwQuery` to emit SELECTs
    //     referencing columns that don't exist on the versioned read
    //     paths. Versioned tables stay XML-only; post-registration
    //     additions on versioned tables require re-registration to
    //     appear in feature attributes.
    //
    //   - no XML at all (e.g. SQL view opened via openView()):
    //     INFORMATION_SCHEMA is the only source. Use it wholesale.
    //     This is also a quiet behavior change vs the previous
    //     fallback path: SDE-internal columns
    //     (`gdb_geomattr_data`, `sde_state_id`) are now filtered
    //     where the prior fallback would have surfaced them.
    let liveFields: FieldDefinition[] = [];
    if (xmlFields.length === 0 || !this.tableInfo.isVersioned) {
      liveFields = await this.getFieldsFromSchema();
    }

    const fields = mergeFieldDefinitions(xmlFields, liveFields, this.tableInfo.shapeFieldName);

    // Get feature count
    const countSql = `SELECT COUNT(*) as cnt FROM ${this.qualifiedTableName}`;
    const countResult = await this.connection.query<{ cnt: number }>(countSql);
    const featureCount = countResult[0]?.cnt ?? 0;

    const srid = await this.lookupSrid();

    this._metadata = {
      name: this.tableInfo.name,
      physicalName: this.tableInfo.physicalName,
      schema: this.tableInfo.schema,
      featureCount,
      fields,
      isFeatureClass: this.tableInfo.isFeatureClass,
      geometryType,
      shapeFieldName: this.tableInfo.shapeFieldName,
      spatialReference: srid !== undefined ? { srid } : undefined,
    };
  }

  /**
   * Find the SRID the shape column is stored in, or undefined if it cannot
   * be determined. Spatial predicates only match geometries with the same
   * SRID, so callers need the real value rather than a guess.
   *
   * SQL Server: SDE keeps its own spatial reference ids, so the catalog id is
   * translated to the real SRID through SDE_spatial_references. Views and
   * tables with no catalog row fall back to reading one stored shape.
   */
  private async lookupSrid(): Promise<number | undefined> {
    const shapeField = this.tableInfo.shapeFieldName;
    if (!shapeField) return undefined;
    const isSqlServer = this.connection.driver === 'sqlserver';

    const catalogSql = isSqlServer
      ? `SELECT TOP 1 sr.auth_srid AS srid
         FROM sde.SDE_geometry_columns gc
         JOIN sde.SDE_spatial_references sr ON sr.srid = gc.srid
         WHERE UPPER(gc.f_table_schema) = UPPER(@p0) AND UPPER(gc.f_table_name) = UPPER(@p1)`
      : `SELECT srid FROM geometry_columns WHERE f_table_schema = $1 AND f_table_name = $2 LIMIT 1`;
    const sampleSql = isSqlServer
      ? `SELECT TOP 1 ${this.quoteId(shapeField)}.STSrid AS srid FROM ${this.qualifiedTableName} WHERE ${this.quoteId(shapeField)} IS NOT NULL`
      : `SELECT ST_SRID(${this.quoteId(shapeField)}) AS srid FROM ${this.qualifiedTableName} WHERE ${this.quoteId(shapeField)} IS NOT NULL LIMIT 1`;

    const attempts: Array<[string, unknown[]?]> = [
      [catalogSql, [this.tableInfo.schema, this.tableInfo.name]],
      [sampleSql],
    ];
    for (const [sql, params] of attempts) {
      try {
        const rows = await this.connection.query<{ srid: number | string | null }>(sql, params);
        const srid = Number(rows[0]?.srid);
        if (Number.isInteger(srid) && srid > 0) return srid;
      } catch {
        // This source is not available here; try the next one.
      }
    }
    return undefined;
  }

  /**
   * Get fields from INFORMATION_SCHEMA (fallback)
   */
  private async getFieldsFromSchema(): Promise<FieldDefinition[]> {
    const sql = this.connection.driver === 'sqlserver'
      ? `
        SELECT
          COLUMN_NAME,
          DATA_TYPE,
          CHARACTER_MAXIMUM_LENGTH,
          NUMERIC_PRECISION,
          NUMERIC_SCALE,
          IS_NULLABLE
        FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = @p0 AND TABLE_NAME = @p1
        ORDER BY ORDINAL_POSITION
      `
      : `
        SELECT
          column_name as "COLUMN_NAME",
          data_type as "DATA_TYPE",
          character_maximum_length as "CHARACTER_MAXIMUM_LENGTH",
          numeric_precision as "NUMERIC_PRECISION",
          numeric_scale as "NUMERIC_SCALE",
          is_nullable as "IS_NULLABLE"
        FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2
        ORDER BY ordinal_position
      `;

    const rows = await this.connection.query<{
      COLUMN_NAME: string;
      DATA_TYPE: string;
      CHARACTER_MAXIMUM_LENGTH?: number;
      NUMERIC_PRECISION?: number;
      NUMERIC_SCALE?: number;
      IS_NULLABLE: string;
    }>(sql, [this.tableInfo.schema, this.tableInfo.name]);

    return rows.map((row) => ({
      name: row.COLUMN_NAME,
      type: this.mapSqlType(row.DATA_TYPE),
      typeName: row.DATA_TYPE,
      nullable: row.IS_NULLABLE === 'YES',
      length: row.CHARACTER_MAXIMUM_LENGTH,
      precision: row.NUMERIC_PRECISION,
      scale: row.NUMERIC_SCALE,
    }));
  }

  /**
   * Map SQL Server data type to FieldType
   */
  private mapSqlType(sqlType: string): FieldType {
    const typeMap: Record<string, FieldType> = {
      int: 1, // INTEGER
      smallint: 0, // SMALLINTEGER
      bigint: 13, // INT64
      float: 3, // DOUBLE
      real: 2, // FLOAT
      decimal: 3,
      numeric: 3,
      varchar: 4, // STRING
      nvarchar: 4,
      char: 4,
      nchar: 4,
      text: 4,
      ntext: 4,
      datetime: 5, // DATE
      datetime2: 5,
      date: 14, // DATEONLY
      time: 15, // TIMEONLY
      uniqueidentifier: 10, // GUID
      geometry: 7, // GEOMETRY
      geography: 7,
      varbinary: 8, // BLOB
      image: 8,
    };
    return (typeMap[sqlType.toLowerCase()] ?? 4) as FieldType; // Default to STRING
  }

  /**
   * Build SELECT clause with geometry as WKB
   * @param outFields Specific fields to include (optional)
   * @param forVersionedQuery If true, always uses explicit column names (no *)
   */
  private buildSelectClause(outFields?: string[], forVersionedQuery = false): string {
    const shapeField = this.tableInfo.shapeFieldName;
    const driver = this.connection.driver;

    // Get non-geometry columns, filtering out computed/virtual columns
    const isValidColumn = (name: string) => {
      // Exclude geometry field (handled separately)
      if (shapeField && name.toLowerCase() === shapeField.toLowerCase()) return false;
      // Exclude computed columns (contain parentheses or dots followed by function names)
      if (name.includes('(') || name.includes(')')) return false;
      if (/\.\w+\(/.test(name)) return false;
      // Belt-and-suspenders: SDE-internal columns (sde_state_id,
      // gdb_geomattr_data) are also filtered by mergeFieldDefinitions
      // so they should never reach _metadata.fields. Kept here in case
      // a future code path constructs the field list bypassing the
      // merge - sde_state_id in particular only exists on A tables and
      // would error against the base table.
      if (name.toLowerCase() === 'sde_state_id') return false;
      return true;
    };

    let columns: string;
    if (outFields && outFields.length > 0) {
      columns = outFields
        .filter(isValidColumn)
        .map((f) => this.quoteId(f))
        .join(', ');
    } else if (this._metadata?.fields && this._metadata.fields.length > 0) {
      columns = this._metadata.fields
        .filter((f) => isValidColumn(f.name))
        .map((f) => this.quoteId(f.name))
        .join(', ');
    } else if (forVersionedQuery) {
      // For versioned queries, we MUST have explicit columns
      // This should not happen if metadata is loaded properly
      throw new Error('Cannot build versioned query without field metadata');
    } else {
      // Fallback to * if no field info available (non-versioned only)
      columns = '*';
    }

    if (!shapeField) {
      // No geometry - return just the columns
      return columns;
    }

    // Add geometry as WKB
    const qShape = this.quoteId(shapeField);
    const qWkb = this.quoteId(`${shapeField}_WKB`);
    const qSrid = this.quoteId(`${shapeField}_SRID`);

    const geomColumns = driver === 'sqlserver'
      ? `${qShape}.AsBinaryZM() as ${qWkb}, ${qShape}.STSrid as ${qSrid}`
      : `ST_AsBinary(${qShape}) as ${qWkb}, ST_SRID(${qShape}) as ${qSrid}`;

    // Handle case where columns is * (can't combine with explicit geometry columns easily)
    if (columns === '*') {
      return `*, ${geomColumns}`;
    }

    return `${columns}, ${geomColumns}`;
  }

  /**
   * Build a query using the enterprise versioned view (*_evw).
   * Assumes setVersionContext has already been called.
   */
  private buildEvwQuery(whereClause?: string, outFields?: string[]): string {
    const evwViewName = this.tableInfo.evwViewName!;
    const selectFields = this.buildSelectClause(outFields);

    let sql = `SELECT ${selectFields} FROM ${evwViewName}`;

    if (whereClause) {
      sql += ` WHERE ${whereClause}`;
    }

    return sql;
  }

  /**
   * Build a versioned query that combines base table with A/D delta tables
   */
  private buildVersionedQuery(
    stateIds: number[],
    whereClause?: string,
    outFields?: string[]
  ): string {
    const regId = this.tableInfo.registrationId;
    const schema = this.quoteId(this.tableInfo.schema);
    const driver = this.connection.driver;

    // Build SELECT clause with explicit columns (required for UNION)
    const selectFields = this.buildSelectClause(outFields, true);

    // A and D table names (e.g., a18, D18)
    const addsTable = `${schema}.${this.quoteId(`a${regId}`)}`;
    const deletesTable = `${schema}.${this.quoteId(`D${regId}`)}`;

    // Build state ID list for IN clause
    const stateIdList = buildIntegerList(stateIds, 'versionedQuery');

    // Base WHERE clause
    const baseWhere = whereClause ? ` AND (${whereClause})` : '';

    // Quote OBJECTID based on driver
    const qObjectId = driver === 'sqlserver' ? '[OBJECTID]' : '"objectid"';

    // Query: base rows (not deleted, not superseded by an add) UNION the FRESHEST
    // add row per OBJECTID.
    //
    // A feature edited N times across a version's lineage has N a-rows (one per
    // child state -- each editTransaction commits a new state). Returning all of
    // them (the old `UNION ALL` of every a-row) yields duplicates, and a bare
    // `LIMIT 1` then picks fresh-or-stale nondeterministically. Resolve per
    // OBJECTID to the a-row at the greatest lineage state (freshest edit; SDE
    // state ids increase with creation, and the lineage is the linear ancestry).
    //
    // The freshest-state derived table (`m`) is computed over ALL a-rows for the
    // OBJECTID in the lineage -- the caller's `baseWhere` is applied only in the
    // OUTER query, never inside `m`. Otherwise a filter like `Historical IS NULL`
    // would make MAX pick a stale row that happens to match the filter instead of
    // the true freshest row. `m` exposes `moid`/`ms` (not `OBJECTID`) so the
    // unqualified `selectFields`/`baseWhere` columns resolve to `a` unambiguously.
    //
    // A pure delete after the freshest add (D row at a state > that add's state,
    // with no paired add) suppresses it. Update writes D+A at the SAME state, so
    // `> a.SDE_STATE_ID` does not suppress an update.
    //
    // The BASE-row delete shadow keys on DELETED_AT (the edit state a row was
    // superseded in), NOT SDE_STATE_ID. DELETED_AT is always one of the lineage's
    // edit states, so it catches both Esri/ArcMap base markers (SDE_STATE_ID=0)
    // and egdb's (SDE_STATE_ID=edit-state) WITHOUT needing state 0 in the lineage,
    // and stays scoped to THIS version — a sibling-branch delete has DELETED_AT
    // outside the lineage, so it is not over-shadowed. (Assumes DELETED_AT is
    // populated: verified 0 NULLs across the Putnam D-tables d17/d18/d19.) The
    // adds-side delete-after-add check above keeps SDE_STATE_ID, which for egdb
    // markers equals DELETED_AT.
    const sql = `
      SELECT ${selectFields}
      FROM ${this.qualifiedTableName} b
      WHERE b.${qObjectId} NOT IN (
        SELECT SDE_DELETES_ROW_ID FROM ${deletesTable}
        WHERE DELETED_AT IN (${stateIdList})
      )
      AND b.${qObjectId} NOT IN (
        SELECT ${qObjectId} FROM ${addsTable}
        WHERE SDE_STATE_ID IN (${stateIdList})
      )${baseWhere}
      UNION ALL
      SELECT ${selectFields}
      FROM ${addsTable} a
      INNER JOIN (
        SELECT ${qObjectId} AS moid, MAX(SDE_STATE_ID) AS ms
        FROM ${addsTable}
        WHERE SDE_STATE_ID IN (${stateIdList})
        GROUP BY ${qObjectId}
      ) m ON m.moid = a.${qObjectId} AND m.ms = a.SDE_STATE_ID
      WHERE a.SDE_STATE_ID IN (${stateIdList})
      AND NOT EXISTS (
        SELECT 1 FROM ${deletesTable} d
        WHERE d.SDE_DELETES_ROW_ID = a.${qObjectId}
          AND d.SDE_STATE_ID IN (${stateIdList})
          AND d.SDE_STATE_ID > a.SDE_STATE_ID
      )${baseWhere}
    `;

    return sql;
  }

  // ============================================================
  // SPATIAL QUERY SUPPORT
  // ============================================================

  /**
   * Pick the SRID for a spatial query geometry. A geometry with a different
   * SRID than the shape column never matches (SQL Server returns NULL, so the
   * query returns nothing with no error), so a wrong or unknown SRID is an
   * error instead of a silent empty result.
   */
  private resolveQuerySrid(requested: number | undefined): number {
    const tableSrid = this._metadata?.spatialReference?.srid;
    const srid = requested ?? tableSrid;
    if (srid === undefined) {
      throw new Error(
        `Cannot perform spatial query on table ${this.name}: the table's SRID could not be determined. `
        + 'Pass an srid with the query geometry.'
      );
    }
    if (!Number.isInteger(srid) || srid <= 0) {
      throw new Error(`Cannot perform spatial query on table ${this.name}: invalid srid ${srid}.`);
    }
    if (tableSrid !== undefined && srid !== tableSrid) {
      throw new Error(
        `Cannot perform spatial query on table ${this.name}: query geometry srid ${srid} `
        + `does not match the table's srid ${tableSrid}.`
      );
    }
    return srid;
  }

  /**
   * Convert a spatial query geometry to SQL expression
   */
  private geometryToSqlExpr(geom: SpatialQueryGeometry): string {
    const driver = this.connection.driver;
    const srid = this.resolveQuerySrid(geom.srid);

    // Handle WKT input
    if ('wkt' in geom) {
      return driver === 'sqlserver'
        ? `geometry::STGeomFromText('${geom.wkt}', ${srid})`
        : `ST_GeomFromText('${geom.wkt}', ${srid})`;
    }

    // Handle envelope (bounding box) input
    if ('envelope' in geom) {
      const [minX, minY, maxX, maxY] = geom.envelope;
      const wkt = `POLYGON((${minX} ${minY}, ${maxX} ${minY}, ${maxX} ${maxY}, ${minX} ${maxY}, ${minX} ${minY}))`;
      return driver === 'sqlserver'
        ? `geometry::STGeomFromText('${wkt}', ${srid})`
        : `ST_GeomFromText('${wkt}', ${srid})`;
    }

    // Handle WKB input
    if ('wkb' in geom) {
      const hex = geom.wkb.toString('hex');
      return driver === 'sqlserver'
        ? `geometry::STGeomFromWKB(0x${hex}, ${srid})`
        : `ST_GeomFromWKB('\\x${hex}', ${srid})`;
    }

    // Handle GeoJSON geometry
    // Note: WKT is safe to embed directly since geometryToWkt only outputs
    // numeric coordinates - no user strings that could contain SQL injection
    const wkt = geometryToWkt(geom);
    return driver === 'sqlserver'
      ? `geometry::STGeomFromText('${wkt}', ${srid})`
      : `ST_GeomFromText('${wkt}', ${srid})`;
  }

  /**
   * Build SQL Server spatial WHERE clause
   */
  private buildSqlServerSpatialClause(
    shapeField: string,
    geomExpr: string,
    relationship: SpatialRelationship,
    distance?: number
  ): string {
    const qShape = this.quoteId(shapeField);

    // Distance query
    if (distance !== undefined) {
      return `${qShape}.STDistance(${geomExpr}) <= ${distance}`;
    }

    // Spatial relationship methods
    const methods: Record<SpatialRelationship, string> = {
      intersects: 'STIntersects',
      contains: 'STContains',
      within: 'STWithin',
      touches: 'STTouches',
      overlaps: 'STOverlaps',
      crosses: 'STCrosses',
      disjoint: 'STDisjoint',
    };

    const method = methods[relationship];
    return `${qShape}.${method}(${geomExpr}) = 1`;
  }

  /**
   * Build PostgreSQL/PostGIS spatial WHERE clause
   */
  private buildPostgreSpatialClause(
    shapeField: string,
    geomExpr: string,
    relationship: SpatialRelationship,
    distance?: number
  ): string {
    const qShape = this.quoteId(shapeField);

    // Distance query (uses ST_DWithin for efficiency)
    if (distance !== undefined) {
      return `ST_DWithin(${qShape}, ${geomExpr}, ${distance})`;
    }

    // Spatial relationship functions
    const functions: Record<SpatialRelationship, string> = {
      intersects: 'ST_Intersects',
      contains: 'ST_Contains',
      within: 'ST_Within',
      touches: 'ST_Touches',
      overlaps: 'ST_Overlaps',
      crosses: 'ST_Crosses',
      disjoint: 'ST_Disjoint',
    };

    const func = functions[relationship];
    return `${func}(${qShape}, ${geomExpr})`;
  }

  /**
   * Build spatial WHERE clause based on query options
   */
  private buildSpatialClause(options: SpatialQueryOptions): string | null {
    if (!options.geometry) return null;

    const shapeField = this.tableInfo.shapeFieldName;
    if (!shapeField) {
      throw new Error(`Cannot perform spatial query on table ${this.name}: no geometry field`);
    }

    const geomExpr = this.geometryToSqlExpr(options.geometry);
    const relationship = options.spatialRelationship ?? 'intersects';
    const distance = options.distance;

    if (this.connection.driver === 'sqlserver') {
      return this.buildSqlServerSpatialClause(shapeField, geomExpr, relationship, distance);
    } else {
      return this.buildPostgreSpatialClause(shapeField, geomExpr, relationship, distance);
    }
  }

  /**
   * Build distance SELECT expression for returnDistance option
   */
  private buildDistanceSelect(options: SpatialQueryOptions): string | null {
    if (!options.returnDistance || !options.geometry) return null;

    const shapeField = this.tableInfo.shapeFieldName;
    if (!shapeField) return null;

    const geomExpr = this.geometryToSqlExpr(options.geometry);
    const qShape = this.quoteId(shapeField);

    if (this.connection.driver === 'sqlserver') {
      return `${qShape}.STDistance(${geomExpr}) as _distance`;
    } else {
      return `ST_Distance(${qShape}, ${geomExpr}) as _distance`;
    }
  }

  /**
   * Stream all features from the table
   */
  async *stream(options?: SpatialQueryOptions): AsyncIterable<Feature> {
    const shapeField = this.tableInfo.shapeFieldName;
    const driver = this.connection.driver;

    let sql: string;

    // Spatial predicate (envelope / geometry intersects, etc). It references
    // the shape column, which exists on the base table, the evw view, and the
    // A/D delta tables alike - so it MUST be applied to versioned reads too,
    // not just the non-versioned path. Otherwise a versioned bbox query drops
    // the spatial filter and returns unfiltered rows up to the limit.
    const spatialClause = options ? this.buildSpatialClause(options) : null;

    // Caller's attribute WHERE combined with the spatial predicate.
    // WARNING: options.where is embedded directly - vulnerable to SQL
    // injection. In production use parameterized queries.
    const combinedWhere = [options?.where, spatialClause]
      .filter((c): c is string => !!c)
      .map(c => `(${c})`)
      .join(' AND ') || undefined;

    // Check if this is a versioned query
    if (options?.version && this.tableInfo.isVersioned) {
      // Prefer using enterprise versioned view (*_evw) if available
      if (this.tableInfo.evwViewName && this.setVersionContext) {
        // Set version context for the session, then query the evw view
        await this.setVersionContext(options.version);
        sql = this.buildEvwQuery(combinedWhere, options.outFields);
      } else if (this.tableInfo.registrationId && this.getStateLineage) {
        // Fall back to manual UNION query using A/D tables
        const stateIds = await this.getStateLineage(options.version);
        if (!stateIds || stateIds.length === 0) {
          throw new Error(`Version not found or has no state lineage: ${options.version}`);
        }
        sql = this.buildVersionedQuery(stateIds, combinedWhere, options.outFields);
      } else {
        throw new Error(`Cannot query version: table ${this.name} missing evw view and state lineage`);
      }
    } else {
      // Non-versioned query (base table only)
      let selectFields = this.buildSelectClause(options?.outFields);

      // Add distance column if requested
      const distanceSelect = options ? this.buildDistanceSelect(options) : null;
      if (distanceSelect) {
        selectFields += `, ${distanceSelect}`;
      }

      sql = `SELECT ${selectFields} FROM ${this.qualifiedTableName}`;
      if (combinedWhere) {
        sql += ` WHERE ${combinedWhere}`;
      }
    }

    if (options?.orderBy) {
      sql += ` ORDER BY ${options.orderBy}`;
    }

    if (options?.limit) {
      if (driver === 'sqlserver') {
        // SQL Server requires ORDER BY for OFFSET/FETCH syntax
        // If no orderBy specified, default to OBJECTID for deterministic results
        if (!options?.orderBy) {
          sql += ' ORDER BY OBJECTID';
        }
        sql += ` OFFSET ${options.offset ?? 0} ROWS FETCH NEXT ${options.limit} ROWS ONLY`;
      } else {
        // PostgreSQL uses LIMIT/OFFSET (ORDER BY optional but recommended)
        sql += ` LIMIT ${options.limit}`;
        if (options.offset) {
          sql += ` OFFSET ${options.offset}`;
        }
      }
    }

    for await (const row of this.connection.stream(sql)) {
      yield this.rowToFeature(row, shapeField);
    }
  }

  /**
   * Get a single feature by ID
   */
  async getFeature(id: number): Promise<Feature | null> {
    if (!this.hasObjectIdColumn()) {
      throw new Error(`Table ${this.name} has no OBJECTID column; getFeature(id) is not supported. Use stream({ where: '...' }) to query by another key.`);
    }
    const selectFields = this.buildSelectClause();
    const shapeField = this.tableInfo.shapeFieldName;
    const driver = this.connection.driver;

    const param = driver === 'sqlserver' ? '@p0' : '$1';
    const sql = `SELECT ${selectFields} FROM ${this.qualifiedTableName} WHERE ${this.quoteId('OBJECTID')} = ${param}`;

    const rows = await this.connection.query(sql, [id]);

    if (rows.length === 0) return null;

    return this.rowToFeature(rows[0]!, shapeField);
  }

  /**
   * Get multiple features by IDs
   */
  async getFeatures(ids: number[]): Promise<Feature[]> {
    if (ids.length === 0) return [];
    if (!this.hasObjectIdColumn()) {
      throw new Error(`Table ${this.name} has no OBJECTID column; getFeatures(ids) is not supported. Use stream({ where: '...' }) to query by another key.`);
    }

    const selectFields = this.buildSelectClause();
    const shapeField = this.tableInfo.shapeFieldName;
    const driver = this.connection.driver;

    // Build parameterized query
    const params = ids.map((_, i) => driver === 'sqlserver' ? `@p${i}` : `$${i + 1}`).join(', ');
    const sql = `SELECT ${selectFields} FROM ${this.qualifiedTableName} WHERE ${this.quoteId('OBJECTID')} IN (${params})`;

    const rows = await this.connection.query(sql, ids);

    return rows.map((row) => this.rowToFeature(row, shapeField));
  }

  /**
   * Read a feature as it appeared at or before a specific ancestor
   * state. Looks up the most recent A-table row whose SDE_STATE_ID is
   * in the supplied state list; falls back to the base table when no
   * A-table row matches.
   *
   * Useful for "before/after" displays: pass the common ancestor and
   * the list of states from there back through the version's lineage
   * to recover the pre-edit snapshot of a feature that was later
   * updated or deleted.
   *
   * @param objectId OBJECTID to look up.
   * @param ancestorStateId Ancestor state ID. A-table rows in states
   *   strictly greater than this are ignored.
   * @param stateIds All state IDs back through the lineage. Only those
   *   <= ancestorStateId are scanned.
   */
  async readFeatureAtState(
    objectId: number,
    ancestorStateId: number,
    stateIds: number[],
  ): Promise<Feature | null> {
    if (!this.hasObjectIdColumn()) {
      throw new Error(
        `Table ${this.name} has no OBJECTID column; readFeatureAtState is not supported.`,
      );
    }
    const regId = this.tableInfo.registrationId;
    if (!regId) {
      throw new Error(`Table ${this.name} is not registered (no registrationId)`);
    }

    const driver = this.connection.driver;
    const selectFields = this.buildSelectClause();
    const shapeField = this.tableInfo.shapeFieldName;

    // First, look for an A-table row at or before the ancestor state.
    // Take the most recent one so updates that happened along the
    // lineage are respected.
    const statesUpToAncestor = stateIds.filter(s => s <= ancestorStateId);
    if (statesUpToAncestor.length > 0) {
      const stateList = statesUpToAncestor.join(',');
      const schema = this.quoteId(this.tableInfo.schema);
      const aTable = `${schema}.${this.quoteId(`a${regId}`)}`;
      const oidCol = this.quoteId('OBJECTID');
      const stateCol = this.quoteId('SDE_STATE_ID');
      const param = driver === 'sqlserver' ? '@p0' : '$1';

      const sql = driver === 'sqlserver'
        ? `SELECT TOP 1 ${selectFields} FROM ${aTable} WHERE ${oidCol} = ${param} AND ${stateCol} IN (${stateList}) ORDER BY ${stateCol} DESC`
        : `SELECT ${selectFields} FROM ${aTable} WHERE ${oidCol} = ${param} AND ${stateCol} IN (${stateList}) ORDER BY ${stateCol} DESC LIMIT 1`;

      const rows = await this.connection.query<Record<string, unknown>>(sql, [objectId]);
      if (rows.length > 0) {
        return this.rowToFeature(rows[0]!, shapeField);
      }
    }

    // Fall back to the base table. getFeature uses the same select
    // clause and parsing pipeline so the returned shape stays
    // consistent with the A-table path.
    return this.getFeature(objectId);
  }

  /**
   * Count features (optionally with WHERE clause)
   */
  async count(where?: string): Promise<number> {
    let sql = `SELECT COUNT(*) as cnt FROM ${this.qualifiedTableName}`;

    if (where) {
      sql += ` WHERE ${where}`;
    }

    const result = await this.connection.query<{ cnt: number }>(sql);
    return result[0]?.cnt ?? 0;
  }

  /**
   * Convert a database row to a Feature
   */
  private rowToFeature(row: Record<string, unknown>, shapeField?: string): Feature {
    const id = (row.OBJECTID ?? row.objectid ?? 0) as number;
    const attributes: Record<string, unknown> = {};
    let geometry: Geometry | null = null;

    for (const [key, value] of Object.entries(row)) {
      // Skip the shape column and its WKB/SRID columns. Other stored columns
      // can start with the same name (ShapeStdErrorE) and must be kept.
      const shape = shapeField?.toLowerCase();
      if (shape && [shape, `${shape}_wkb`, `${shape}_srid`].includes(key.toLowerCase())) {
        if (key.endsWith('_WKB') && value) {
          const sridKey = key.replace('_WKB', '_SRID');
          const srid = row[sridKey] as number | undefined;
          geometry = parseWkb(value as Buffer, srid) ?? null;
        }
        continue;
      }

      // Skip OBJECTID from attributes (it's the id)
      if (key.toLowerCase() === 'objectid') continue;

      attributes[key] = value;
    }

    return { id, attributes, geometry };
  }

  /**
   * Query features with a WHERE clause
   *
   * @deprecated Use stream({ where: '...' }) instead
   */
  async *query(where: string): AsyncIterable<Feature> {
    yield* this.stream({ where });
  }

  // ============================================================
  // WRITE OPERATIONS
  // ============================================================

  /**
   * Allocate the next OBJECTID from the i-table (index table)
   * Enterprise geodatabases use i-tables to track OBJECTID sequences
   */
  private async allocateNextObjectId(): Promise<number> {
    const regId = this.tableInfo.registrationId;
    if (!regId) {
      throw new Error(`Table ${this.name} is not registered (no registrationId)`);
    }

    const driver = this.connection.driver;
    const schema = this.tableInfo.schema;
    const iTable = `${this.quoteId(schema)}.${this.quoteId(`i${regId}`)}`;

    if (driver === 'sqlserver') {
      // Atomic update and return of next ID
      // The i-table has: id_type, base_id, num_ids, last_id
      // base_id is the next available ID to allocate
      const sql = `
        UPDATE ${iTable}
        SET base_id = base_id + 1
        OUTPUT DELETED.base_id
        WHERE id_type = 2
      `;
      const result = await this.connection.query<{ base_id: number }>(sql);
      if (result.length === 0 || result[0]?.base_id === undefined) {
        throw new Error(`Failed to allocate OBJECTID from ${iTable}`);
      }
      return result[0].base_id;
    } else {
      // PostgreSQL version
      const sql = `
        UPDATE ${iTable}
        SET base_id = base_id + 1
        WHERE id_type = 2
        RETURNING base_id - 1 as allocated_id
      `;
      const result = await this.connection.query<{ allocated_id: number }>(sql);
      if (result.length === 0) {
        throw new Error(`Failed to allocate OBJECTID from ${iTable}`);
      }
      return result[0]!.allocated_id;
    }
  }

  /**
   * Insert a new feature into the table
   * @param feature Feature to insert (id is ignored, will be auto-generated)
   * @param options Insert options
   * @returns The new OBJECTID
   */
  async insert(
    feature: Omit<Feature, 'id'> | { attributes: Record<string, unknown>; geometry?: Geometry | null },
    options?: InsertOptions
  ): Promise<number> {
    if (!this._metadata) {
      throw new Error('Metadata not loaded');
    }
    if (this.tableInfo.readOnly) {
      throw new Error(`Table ${this.name} is read-only (opened via openView); insert is not supported`);
    }

    const driver = this.connection.driver;
    const shapeField = this.tableInfo.shapeFieldName;

    // Allocate next OBJECTID from i-table
    const newObjectId = await this.allocateNextObjectId();

    // Get writable fields (exclude OBJECTID and computed fields)
    const writableFields = this._metadata.fields.filter(f =>
      f.type !== 6 && // OID
      f.name.toLowerCase() !== 'objectid' &&
      f.name.toLowerCase() !== 'globalid' &&
      f.type !== 7 // GEOMETRY (handled separately)
    );

    // Build column names and parameter placeholders
    const columns: string[] = [this.quoteId('OBJECTID')];
    const params: string[] = [driver === 'sqlserver' ? '@p0' : '$1'];
    const values: unknown[] = [newObjectId];
    let paramIndex = 1;

    for (const field of writableFields) {
      const value = feature.attributes[field.name];
      if (value !== undefined) {
        columns.push(this.quoteId(field.name));
        params.push(driver === 'sqlserver' ? `@p${paramIndex}` : `$${paramIndex + 1}`);
        values.push(value);
        paramIndex++;
      }
    }

    // Handle geometry
    if (shapeField && feature.geometry && isWritableGeometry(feature.geometry, 'EnterpriseTable.insert')) {
      const srid = options?.srid ?? feature.geometry.srid ?? 0;
      const wkt = geometryToWkt(feature.geometry);

      columns.push(this.quoteId(shapeField));
      if (driver === 'sqlserver') {
        params.push(`geometry::STGeomFromText(@p${paramIndex}, ${srid})`);
        values.push(wkt);
      } else {
        params.push(`ST_GeomFromText($${paramIndex + 1}, ${srid})`);
        values.push(wkt);
      }
      paramIndex++;
    }

    // Build INSERT statement
    const sql = `
      INSERT INTO ${this.qualifiedTableName} (${columns.join(', ')})
      VALUES (${params.join(', ')})
    `;

    await this.connection.execute(sql, values);
    return newObjectId;
  }

  /**
   * Insert multiple features in a batch
   * @param features Features to insert
   * @param options Insert options
   * @returns Array of new OBJECTIDs
   */
  async insertMany(
    features: Array<Omit<Feature, 'id'> | { attributes: Record<string, unknown>; geometry?: Geometry | null }>,
    options?: InsertOptions
  ): Promise<number[]> {
    const ids: number[] = [];

    // For now, insert one at a time
    // Future optimization: batch INSERT with multiple VALUE rows
    for (const feature of features) {
      const id = await this.insert(feature, options);
      ids.push(id);
    }

    return ids;
  }

  /**
   * Update an existing feature
   * @param id OBJECTID of the feature to update
   * @param attributes Attributes to update (partial update)
   * @param options Update options
   * @returns true if updated, false if not found
   */
  async update(
    id: number,
    attributes: Partial<Record<string, unknown>>,
    options?: UpdateOptions
  ): Promise<boolean> {
    if (!this._metadata) {
      throw new Error('Metadata not loaded');
    }
    if (this.tableInfo.readOnly) {
      throw new Error(`Table ${this.name} is read-only (opened via openView); update is not supported`);
    }

    const driver = this.connection.driver;
    const shapeField = this.tableInfo.shapeFieldName;

    // Build SET clauses
    const setClauses: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 0;

    for (const [key, value] of Object.entries(attributes)) {
      // Skip OBJECTID and geometry (geometry handled separately)
      if (key.toLowerCase() === 'objectid') continue;
      if (shapeField && key.toLowerCase() === shapeField.toLowerCase()) continue;

      setClauses.push(
        `${this.quoteId(key)} = ${driver === 'sqlserver' ? `@p${paramIndex}` : `$${paramIndex + 1}`}`
      );
      values.push(value);
      paramIndex++;
    }

    // Handle geometry update if present
    if (shapeField && attributes[shapeField]) {
      const geometry = attributes[shapeField] as Geometry;
      if (isWritableGeometry(geometry, 'EnterpriseTable.update')) {
        const srid = options?.srid ?? geometry.srid ?? 0;
        const wkt = geometryToWkt(geometry);

        if (driver === 'sqlserver') {
          setClauses.push(`${this.quoteId(shapeField)} = geometry::STGeomFromText(@p${paramIndex}, ${srid})`);
        } else {
          setClauses.push(`${this.quoteId(shapeField)} = ST_GeomFromText($${paramIndex + 1}, ${srid})`);
        }
        values.push(wkt);
        paramIndex++;
      }
    }

    if (setClauses.length === 0) {
      return false; // Nothing to update
    }

    // Add OBJECTID parameter
    values.push(id);
    const idParam = driver === 'sqlserver' ? `@p${paramIndex}` : `$${paramIndex + 1}`;

    const sql = `
      UPDATE ${this.qualifiedTableName}
      SET ${setClauses.join(', ')}
      WHERE ${this.quoteId('OBJECTID')} = ${idParam}
    `;

    const result = await this.connection.execute(sql, values);
    return result.rowsAffected > 0;
  }

  /**
   * Delete a feature by OBJECTID
   * @param id OBJECTID of the feature to delete
   * @returns true if deleted, false if not found
   */
  async delete(id: number): Promise<boolean> {
    if (this.tableInfo.readOnly) {
      throw new Error(`Table ${this.name} is read-only (opened via openView); delete is not supported`);
    }
    const driver = this.connection.driver;
    const param = driver === 'sqlserver' ? '@p0' : '$1';

    const sql = `DELETE FROM ${this.qualifiedTableName} WHERE ${this.quoteId('OBJECTID')} = ${param}`;
    const result = await this.connection.execute(sql, [id]);

    return result.rowsAffected > 0;
  }

  /**
   * Delete multiple features by OBJECTID
   * @param ids OBJECTIDs of features to delete
   * @returns Number of features deleted
   */
  async deleteMany(ids: number[]): Promise<number> {
    if (this.tableInfo.readOnly) {
      throw new Error(`Table ${this.name} is read-only (opened via openView); deleteMany is not supported`);
    }
    if (ids.length === 0) return 0;

    const driver = this.connection.driver;

    // Build IN clause with parameters
    const params = ids.map((_, i) =>
      driver === 'sqlserver' ? `@p${i}` : `$${i + 1}`
    ).join(', ');

    const sql = `DELETE FROM ${this.qualifiedTableName} WHERE ${this.quoteId('OBJECTID')} IN (${params})`;
    const result = await this.connection.execute(sql, ids);

    return result.rowsAffected;
  }

  /**
   * Close the table (no-op for enterprise, connection is shared)
   */
  async close(): Promise<void> {
    // Nothing to do - connection is managed by EnterpriseGeodatabase
  }
}
