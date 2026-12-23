/**
 * Type definitions for egdb.js
 *
 * These types are structurally compatible with gdb.js types.
 * TypeScript's structural typing means they work interchangeably.
 *
 * Both libraries use the same enum values and interface shapes,
 * allowing seamless data exchange between file and enterprise geodatabases.
 */

/**
 * Field types (matches gdb.js GDBFieldType enum values)
 * @see GDBFieldType alias for gdb.js compatibility
 */
export enum FieldType {
  SMALLINTEGER = 0,
  INTEGER = 1,
  FLOAT = 2,
  DOUBLE = 3,
  STRING = 4,
  DATE = 5,
  OID = 6,
  GEOMETRY = 7,
  BLOB = 8,
  RASTER = 9,
  GUID = 10,
  GLOBALID = 11,
  XML = 12,
  INT64 = 13,
  DATEONLY = 14,
  TIMEONLY = 15,
  DATETIMEWITHOFFSET = 16,
}

/** Geometry types */
export type GeometryType =
  | 'Point'
  | 'MultiPoint'
  | 'LineString'
  | 'MultiLineString'
  | 'Polygon'
  | 'MultiPolygon'
  | 'GeometryCollection'
  // Curve types. SQL Server stores and returns these natively (STAsBinary
  // yields ISO WKB 8/9/10), and a parcel fabric uses them for true arcs.
  | 'CircularString'
  | 'CompoundCurve'
  | 'CurvePolygon';

/** Connection configuration */
export interface ConnectionConfig {
  driver: 'sqlserver' | 'postgresql';
  server: string;
  port?: number;
  database: string;
  user: string;
  password: string;
  options?: {
    encrypt?: boolean;
    trustServerCertificate?: boolean;
    connectionTimeout?: number;
    requestTimeout?: number;
    /**
     * SQL Server only. How long the driver waits for the server to acknowledge a
     * canceled request before tearing the connection down itself. Defaults to
     * 3000, deliberately below the library's own wait for a canceled statement so
     * the driver ends the request properly; raising it past that wait means the
     * library has to drop the connection by hand instead.
     */
    cancelTimeout?: number;
    /**
     * Override the connection pool sizing. Used by the compress exclusive-lock
     * holder, which wants a dedicated single connection ({max:1,min:1}) that is
     * never idle-reaped and never hands out a second session while it holds the
     * lock. Defaults to {max:20, min:0, idleTimeoutMillis:30000}.
     */
    pool?: { max?: number; min?: number; idleTimeoutMillis?: number };
    /**
     * Own a PRIVATE connection pool instead of mssql's process-global one, so
     * closing this connection doesn't tear down every other egdb connection.
     * Used by the compress exclusive-lock holder.
     */
    dedicatedPool?: boolean;
  };
  /**
   * Time zone the DATABASE SERVER writes its naive datetime columns in.
   *
   * ArcSDE stores wall-clock local time in columns like SDE_versions.creation_time
   * with no offset. Drivers hand those back tagged as UTC, so an app that then
   * renders them in local time subtracts the offset a SECOND time -- a version
   * created at 8:11am displays as 3:11am. Setting this makes the server convert
   * to true UTC (`AT TIME ZONE <this> AT TIME ZONE 'UTC'`), which is DST-correct
   * per record: a February row resolves at -05:00, a July row at -04:00.
   *
   * This is a property of the SERVER, not of the organisation's locale, and it
   * cannot be auto-detected reliably -- SQL Server's CURRENT_TIMEZONE() returns a
   * display name that AT TIME ZONE rejects, and resolving by current UTC offset is
   * ambiguous across many zones -- so it is configured per connection.
   *
   * Use the naming the driver expects: a Windows zone id on SQL Server (e.g.
   * 'US Eastern Standard Time', or 'US Mountain Standard Time' for Arizona, which
   * has no DST), an IANA name on PostgreSQL (e.g. 'America/New_York').
   *
   * When unset, timestamps are returned exactly as the driver produced them --
   * today's behaviour -- so existing deployments are unaffected.
   */
  serverTimeZone?: string;
  /**
   * Logger for library warnings and errors. Defaults to `consoleLogger`.
   * See `src/logger.ts`.
   */
  logger?: import('./logger').Logger;
}

/** SQL Server specific config */
export interface SqlServerConfig extends Omit<ConnectionConfig, 'driver'> {
  driver: 'sqlserver';
}

/** PostgreSQL specific config */
export interface PostgreSQLConfig extends Omit<ConnectionConfig, 'driver'> {
  driver: 'postgresql';
  ssl?: boolean | object;
}

/** Table information */
export interface TableInfo {
  name: string;
  physicalName: string;
  schema: string;
  isFeatureClass: boolean;
  geometryType?: GeometryType;
  shapeFieldName?: string;
  /** Registration ID for versioned tables (used to find A/D delta tables) */
  registrationId?: number;
  /** Whether the table is registered as versioned */
  isVersioned?: boolean;
  /** Enterprise versioned view name (e.g., "pa.TableName_evw") if one exists */
  evwViewName?: string;
  /** Read-only handle: writes (insert/update/delete) refuse instead of
   * issuing SQL. Set by openView() since SQL views are read-only by
   * contract here, and writes against an updatable view would silently
   * bypass A/D tables, version bookkeeping, and editor tracking. */
  readOnly?: boolean;
}

/** Field definition */
export interface FieldDefinition {
  name: string;
  type: FieldType;
  typeName: string;
  alias?: string;
  nullable: boolean;
  length?: number;
  precision?: number;
  scale?: number;
  defaultValue?: unknown;
}

/** Spatial reference */
export interface SpatialReference {
  srid?: number;
  wkid?: number;
  wkt?: string;
  xOrigin?: number;
  yOrigin?: number;
  xyScale?: number;
  zOrigin?: number;
  zScale?: number;
  mOrigin?: number;
  mScale?: number;
  xyTolerance?: number;
  zTolerance?: number;
  mTolerance?: number;
}

/** Table metadata */
export interface TableMetadata {
  name: string;
  physicalName: string;
  schema: string;
  featureCount: number;
  fields: FieldDefinition[];
  isFeatureClass: boolean;
  geometryType?: GeometryType;
  shapeFieldName?: string;
  spatialReference?: SpatialReference;
}

/**
 * Z and M values of a geometry whose positions are [x, y]. `z` and `m` when
 * every position has the same value, otherwise one [x, y, z, m] per position.
 */
export type ShapeZM =
  | { z?: number; m?: number }
  | { v: [number, number, number | null, number | null][] };

/** Coordinate-based geometry types.
 *
 * CompoundCurve and CurvePolygon are excluded: they carry `segments` / `rings`
 * of nested geometries rather than a flat `coordinates` array, so they are
 * separate members of the `Geometry` union below. CircularString DOES have
 * `coordinates` (an odd-length run of at least 3 positions) and stays here. */
export type CoordinateGeometryType = Exclude<
  GeometryType,
  'GeometryCollection' | 'CompoundCurve' | 'CurvePolygon'
>;

/** Coordinate-based geometry object */
export interface CoordinateGeometry {
  type: CoordinateGeometryType;
  coordinates: unknown;
  bbox?: [number, number, number, number];
  srid?: number;
  zm?: ShapeZM;
}

/** GeometryCollection object */
export interface GeometryCollectionType {
  type: 'GeometryCollection';
  geometries: Geometry[];
  bbox?: [number, number, number, number];
  srid?: number;
  zm?: ShapeZM;
}

/** One run of a CompoundCurve: an arc, or a straight run of positions. */
export type CurveSegment =
  | { type: 'CircularString'; coordinates: [number, number][] }
  | { type: 'LineString'; coordinates: [number, number][] };

/** A curve made of arcs and straight runs joined end to start. */
export interface CompoundCurveType {
  type: 'CompoundCurve';
  segments: CurveSegment[];
  bbox?: [number, number, number, number];
  srid?: number;
  zm?: ShapeZM;
}

/** A polygon whose rings may contain arcs. Ring 0 is the exterior. */
export interface CurvePolygonType {
  type: 'CurvePolygon';
  rings: Array<CompoundCurveType | CurveSegment>;
  bbox?: [number, number, number, number];
  srid?: number;
  zm?: ShapeZM;
}

/** Geometry object (union of coordinate-based, curve and collection types) */
export type Geometry =
  | CoordinateGeometry
  | GeometryCollectionType
  | CompoundCurveType
  | CurvePolygonType;

/** Feature record */
export interface Feature {
  id: number;
  attributes: Record<string, unknown>;
  geometry?: Geometry | null;
}

/** Version information */
export interface VersionInfo {
  name: string;
  owner: string;
  description?: string;
  parentName?: string;
  createTime?: Date;
  /** State ID for this version (used for versioned queries) */
  stateId?: number;
}

/**
 * Query options for filtering and paginating results
 *
 * @warning The `where` clause is NOT parameterized and is vulnerable to SQL injection
 * if user input is included directly. Only use with trusted/sanitized input or
 * for internal queries. Future versions will add parameterized query support.
 */
export interface QueryOptions {
  /**
   * SQL WHERE clause (without the WHERE keyword).
   * WARNING: Not parameterized - do not include untrusted user input directly.
   * @example "Status = 'Active' AND Area > 1000"
   */
  where?: string;
  /** Fields to include in output (default: all fields) */
  outFields?: string[];
  /**
   * ORDER BY clause. Required when using `limit` with SQL Server,
   * otherwise defaults to OBJECTID.
   */
  orderBy?: string;
  /** Maximum number of features to return */
  limit?: number;
  /** Number of features to skip (for pagination) */
  offset?: number;
  /**
   * Version to query from (for versioned tables).
   * Format: "owner.name" (e.g., "sde.DEFAULT") or just "name" for sde-owned versions.
   * If not specified, reads from the base table (state 0).
   */
  version?: string;
}

// ============================================================
// SPATIAL QUERY TYPES
// ============================================================

/**
 * Geometry input for spatial queries.
 * Supports multiple formats for flexibility.
 */
export type SpatialQueryGeometry =
  | Geometry                                                  // GeoJSON geometry
  | { wkt: string; srid?: number }                           // WKT string
  | { wkb: Buffer; srid?: number }                           // WKB buffer
  | { envelope: [number, number, number, number]; srid?: number }; // [minX, minY, maxX, maxY]

/**
 * Spatial relationship types for filtering.
 * Maps to SQL Server ST* methods and PostGIS ST_* functions.
 */
export type SpatialRelationship =
  | 'intersects'   // Features that intersect the query geometry
  | 'contains'     // Features that contain the query geometry
  | 'within'       // Features that are within the query geometry
  | 'touches'      // Features that touch (share boundary) with query geometry
  | 'overlaps'     // Features that overlap the query geometry
  | 'crosses'      // Features that cross the query geometry
  | 'disjoint';    // Features that do not intersect the query geometry

/**
 * Extended query options with spatial support.
 * Extends base QueryOptions with spatial filtering capabilities.
 */
export interface SpatialQueryOptions extends QueryOptions {
  /**
   * Spatial filter geometry.
   * Features will be filtered based on their spatial relationship to this geometry.
   */
  geometry?: SpatialQueryGeometry;

  /**
   * Spatial relationship to test (default: 'intersects').
   * Determines how features relate to the query geometry.
   */
  spatialRelationship?: SpatialRelationship;

  /**
   * Distance for proximity queries (in coordinate system units).
   * When specified, finds features within this distance of the query geometry.
   * Overrides spatialRelationship.
   */
  distance?: number;

  /**
   * Return the distance from each feature to the query geometry.
   * When true, adds a `_distance` property to feature attributes.
   */
  returnDistance?: boolean;
}

// ============================================================
// RECONCILE/POST TYPES
// ============================================================

/** Represents a change to a single feature */
export interface FeatureChange {
  /** Table name */
  table: string;
  /** Registration ID of the table */
  registrationId: number;
  /** OBJECTID of the changed feature */
  objectId: number;
  /** State ID where the change occurred */
  stateId: number;
  /** Type of change */
  changeType: 'insert' | 'update' | 'delete';
}

/** Changes made in a version since a given state */
export interface VersionChanges {
  /** Features inserted (new OBJECTIDs) */
  inserts: FeatureChange[];
  /** Features updated (exist in base, modified in version) */
  updates: FeatureChange[];
  /** Features deleted */
  deletes: FeatureChange[];
}

/** Conflict at the field level */
export interface FieldConflict {
  /** Field name */
  field: string;
  /** Value in child version */
  childValue: unknown;
  /** Value in parent version */
  parentValue: unknown;
  /** Value at common ancestor (base) */
  baseValue: unknown;
}

/** A conflict between parent and child versions */
export interface Conflict {
  /** Table name */
  table: string;
  /** Registration ID of the table */
  registrationId: number;
  /** OBJECTID of the conflicting feature */
  objectId: number;
  /** Type of change in child version */
  childChangeType: 'insert' | 'update' | 'delete';
  /** Type of change in parent version */
  parentChangeType: 'insert' | 'update' | 'delete';
  /** State ID of child's change */
  childStateId: number;
  /** State ID of parent's change */
  parentStateId: number;
}

/** Detailed conflict with field-level information */
export interface DetailedConflict extends Conflict {
  /** Which fields actually conflict (same field changed to different values) */
  fieldConflicts: FieldConflict[];
  /** Fields changed only in child */
  childOnlyChanges: string[];
  /** Fields changed only in parent */
  parentOnlyChanges: string[];
  /** True if conflicts can be auto-merged (different fields changed) */
  autoMergeable: boolean;
  /** Suggested merged values (when autoMergeable) */
  suggestedMerge?: Record<string, unknown>;
}

/** Resolution choice for a conflict */
export type ConflictResolution = 'favor_edit' | 'favor_target' | 'merge';

/** Callback for custom conflict resolution */
export type ConflictResolver = (
  conflict: DetailedConflict
) => Promise<ConflictResolution> | ConflictResolution;

/** Callback to get merged values when resolution is 'merge' */
export type MergeValueProvider = (
  conflict: DetailedConflict
) => Promise<Record<string, unknown>> | Record<string, unknown>;

/** Reconcile options */
export interface ReconcileOptions {
  /** Default resolution for conflicts (default: 'favor_edit') */
  conflictResolution?: 'favor_edit' | 'favor_target';
  /** Abort if any conflicts detected (default: false) */
  abortOnConflict?: boolean;
  /** Only detect conflicts, don't apply changes (default: false) */
  detectOnly?: boolean;
  /** Auto-merge when possible - different fields changed (default: true) */
  autoMerge?: boolean;
  /** Custom conflict resolver - called for each non-auto-mergeable conflict */
  resolveConflict?: ConflictResolver;
  /** Provide merged values when resolution is 'merge' */
  getMergedValues?: MergeValueProvider;
  /**
   * When true, `resolveConflict` is consulted FIRST for every conflict,
   * including auto-mergeable ones, and `getMergedValues` is consulted
   * BEFORE the conflict's `suggestedMerge`. This lets callers that gate
   * every conflict through a callback (validate-then-apply patterns)
   * stay in full control.
   *
   * Default false to preserve existing behaviour: with `autoMerge: true`
   * the auto-mergeable rows short-circuit to a merge using
   * `suggestedMerge`, and `getMergedValues` is only consulted when no
   * `suggestedMerge` exists on the conflict.
   *
   * When true:
   *   - `resolveConflict` must be supplied. If not, applyParentChanges
   *     throws on the first conflict.
   *   - `autoMerge` is ignored for any conflict the callback handles.
   *   - `getMergedValues` (when present) wins over `suggestedMerge`.
   */
  resolveConflictAuthoritative?: boolean;
}

/** Reconcile result */
export interface ReconcileResult {
  /** Whether any conflicts were found */
  hasConflicts: boolean;
  /** Number of conflicts */
  conflictCount: number;
  /** Detailed conflict information */
  conflicts: DetailedConflict[];
  /** Whether changes were applied */
  applied: boolean;
  /** Common ancestor state ID */
  commonAncestorStateId: number;
  /** Number of parent changes applied */
  parentChangesApplied: number;
  /** Number of conflicts auto-merged */
  mergedCount: number;
}

/** Post options */
export interface PostOptions {
  /** Delete the child version after posting (default: false) */
  deleteVersionAfterPost?: boolean;
  /**
   * Use the ArcMap-style trim post: create a NEW DEFAULT-lineage state via
   * SDE_state_new_edit and replay the version's deltas into it, instead of
   * repointing DEFAULT onto the child's tip. This keeps DEFAULT's
   * SDE_state_lineages closure == its parent_state_id ancestry, so Esri
   * *_evw views / the publish ETL / ArcGIS (all closure readers) see posted
   * edits. Default false during rollout; see handoff/DURABLE_CLOSURE_FIX_PLAN.md.
   */
  trimPost?: boolean;
}

/** Post result */
export interface PostResult {
  /** Number of changes posted */
  changesPosted: number;
  /** New state ID of parent version */
  newParentStateId: number;
}

/** Compression options */
export interface CompressOptions {
  /**
   * Only compress specific tables (default: all versioned tables).
   *
   * WARNING: this currently scopes prune/collapse too, which silently corrupts
   * excluded tables (rows left tagged with a deleted state). Until that is
   * fixed, only pass this with a single-table fabric. See
   * openparcels/handoff/COMPRESS_HARDENING_PLAN.md item N2.
   */
  tables?: string[];
  /**
   * REQUIRED to run. compress() is a from-scratch reimplementation of Esri's
   * compress with known-unfixed defects (data-loss vectors under a divergent
   * SDE_state_lineages closure; see COMPRESS_HARDENING_PLAN.md). It must never be
   * wired to a route or a cron until that hardening lands, so it refuses to do
   * anything unless the caller explicitly acknowledges the risk here. A `dryRun`
   * is exempt (read-only) and does not require this.
   */
  acknowledgeExperimentalUnsafe?: boolean;
  /**
   * Which phases to run. When provided, ONLY the phases set to `true` run
   * (`{ prune: true }` = prune only). When OMITTED, defaults to PRUNE-ONLY — the
   * safe default: prune only removes states/deltas the authoritative parent-walk
   * already ignores, whereas graduation writes the base table irreversibly and
   * collapse rewrites the state tree. The incremental rollout (prune-only first,
   * then +collapse, then +graduation once closure repair is in) is expressed by
   * passing explicit `phases`. See openparcels/handoff/NIGHTLY_COMPRESS_ROADMAP.md.
   */
  phases?: { prune?: boolean; graduate?: boolean; collapse?: boolean };
  /**
   * Scope the verify self-check to these versions (by `owner.name`). The full
   * self-check over every version x geometry x both read paths is very heavy on a
   * real fabric; a caller that only needs to prove specific versions survive (e.g.
   * a rebased version + DEFAULT) can scope it. Omitted = all versions (the default,
   * correct for an unattended nightly).
   */
  verifyVersions?: string[];
  /**
   * Run the post-run SELF-CHECK (NIGHTLY_COMPRESS_ROADMAP.md Step C): snapshot
   * every version's visible data (both the egdb parent-walk read AND the Esri
   * closure read) before and after, and compare. Populates `CompressResult.selfCheck`
   * and logs. A parent-walk diff is real data corruption (fails loud). Off by
   * default — it is exhaustive (a table scan per version); enable it for
   * unattended nightly runs.
   */
  verify?: boolean;
  /**
   * Bypass the Step D closure-safety gate (closure-gate.ts) that normally refuses
   * graduate/collapse when the SDE_state_lineages closure diverges from the
   * parent-walk. DANGEROUS — graduation is irreversible and a divergent closure is
   * exactly where it can flip a version invisible to the public map. This exists
   * ONLY for tests that exercise phase MECHANICS on deliberately-divergent synthetic
   * fabrics (the op-model generates them on purpose) and assert the walk-visible
   * result; the gate's own behaviour is covered by closure-gate.test.ts. NEVER set
   * this on a real/nightly run.
   */
  bypassClosureGateUnsafe?: boolean;
}

/** Compression result */
export interface CompressResult {
  /** Number of redundant A table rows removed */
  addsRemoved: number;
  /** Number of redundant D table rows removed */
  deletesRemoved: number;
  /** Number of orphaned states removed */
  statesRemoved: number;
  /** A-rows graduated into base tables as UPSERTs */
  graduatedUpserts?: number;
  /** Rows deleted from base tables via D-row graduation */
  graduatedDeletes?: number;
  /** Per-table graduation results */
  graduationByTable?: Array<{
    table: string;
    status: 'graduated' | 'skipped-version-set-changed' | 'no-graduable-rows';
    upserts: number;
    deletes: number;
    aRowsRemoved: number;
    dRowsRemoved: number;
    warnings: string[];
  }>;
  /** Linear state chains collapsed (child-into-parent) */
  lineagesCollapsed?: number;
  /** Delta rows rewritten during state collapse */
  rowsRewritten?: number;
  /** Prune candidates that were re-checked out under concurrent locks */
  statesSkippedByPrune?: number;
  /** True iff every graduation table skipped with status='skipped-version-set-changed'.
   *  Indicates the version set changed during compress (e.g. a concurrent createVersion).
   *  Operators should re-run compress.
   */
  allTablesSkippedDueToConcurrentVersionChange?: boolean;
  /**
   * Set when compress DID NOT RUN because it deferred to editing activity (N9):
   * `'editors-active'` = the pre-flight found open edit sessions; `'lock-contended'`
   * = the exclusive run lock could not be acquired (another compress, or editors
   * holding the shared lock past the timeout). All other fields are 0. A nightly
   * caller logs this and tries again next window.
   */
  deferred?: 'editors-active' | 'lock-contended';
  /**
   * Result of the post-run self-check (only present when `options.verify` was set
   * and compress actually ran). `passed` is false iff any version's egdb-visible
   * (parent-walk) data changed — real corruption. (A closure-aware / publish-ETL
   * check lands with Step D closure repair.)
   */
  selfCheck?: { passed: boolean; diffs: string[] };
  /**
   * Result of the CLOSURE (Esri public read) self-check: false iff a row visible to
   * the public FeatureServer before compress vanished after (a data-loss / C0
   * vector). Only present when verify is set. Closure GAINS are allowed; only
   * losses fail.
   */
  closureCheck?: { passed: boolean; diffs: string[] };
  /**
   * Result of the Step D closure-safety gate (only present when graduate or collapse
   * was requested). `safe` is false iff the SDE_state_lineages closure diverges from
   * the parent-walk in a way an irreversible graduate/collapse could weaponise
   * (divergent shared lineage_name, or a stored OVER state) — see closure-gate.ts.
   * When unsafe, graduate/collapse were REFUSED: the run downgraded to prune-only if
   * prune was requested, else it threw ClosureUnsafeError. `reasons` names offenders.
   */
  closureGate?: { safe: boolean; reasons: string[] };
}

/**
 * Alias for gdb.js compatibility
 * @see FieldType
 */
export { FieldType as GDBFieldType };
