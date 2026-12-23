/**
 * Z and M values are kept beside the coordinates, not in them: every position
 * in `coordinates` is [x, y], and `geometry.zm` holds the rest. A new geometry
 * can take over another one's `zm` as it is, because it is looked up by x and y.
 */
import type { Geometry, ShapeZM } from '../types';

type Position = number[];

/** A copy of the geometry with every position replaced by fn(position). */
export function mapPositions(geometry: any, fn: (p: Position) => Position): any {
  const walk = (v: any): any => (typeof v?.[0] === 'number' ? fn(v) : v.map(walk));
  const out = { ...geometry };
  if (out.coordinates) out.coordinates = walk(out.coordinates);
  for (const key of ['geometries', 'segments', 'rings']) {
    if (out[key]) out[key] = out[key].map((g: any) => mapPositions(g, fn));
  }
  return out;
}

const value = (v: number | null | undefined): number | null => (Number.isFinite(v) ? (v as number) : null);

/** Move the third and fourth number of each position into `zm`. */
export function splitZM<T extends Geometry>(geometry: T): T {
  const all: [number, number, number | null, number | null][] = [];
  const flat = mapPositions(geometry, (p) => {
    all.push([p[0]!, p[1]!, value(p[2]), value(p[3])]);
    return p.length > 2 ? [p[0]!, p[1]!] : p;
  });
  const [, , z, m] = all[0] ?? [0, 0, null, null];
  if (all.every((p) => p[2] === z && p[3] === m)) {
    if (z !== null || m !== null) flat.zm = { ...(z !== null && { z }), ...(m !== null && { m }) };
  } else {
    flat.zm = { v: all };
  }
  return flat;
}

/** Find the [z, m] of a position. */
export function zmLookup(zm: ShapeZM | undefined): (p: Position) => [number | null, number | null] {
  if (!zm) return () => [null, null];
  if (!('v' in zm)) return () => [value(zm.z), value(zm.m)];
  const byXy = new Map(zm.v.map((p) => [`${p[0]},${p[1]}`, p]));
  // A new position gets a value only when every stored position has the same one.
  const shared = (i: 2 | 3) => (zm.v.every((p) => p[i] === zm.v[0]![i]) ? value(zm.v[0]![i]) : null);
  const other: [number | null, number | null] = [shared(2), shared(3)];
  return (p) => {
    const found = byXy.get(`${p[0]},${p[1]}`);
    return found ? [value(found[2]), value(found[3])] : other;
  };
}

/** The geometry with the Z and M of the one it replaces, unless it brings its own. */
export function carryZM<T extends Geometry | null | undefined>(geometry: T, from: Geometry | null | undefined): T {
  return geometry && !geometry.zm && from?.zm ? { ...geometry, zm: from.zm } : geometry;
}
