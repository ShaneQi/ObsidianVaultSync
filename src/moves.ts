// Recognising moves. A sync run sees a move only as a path that is gone and a
// new path that holds the same bytes; pairing the two lets the run move the
// file on the other side instead of sending its contents again.

export interface Move {
  from: string;
  to: string;
}

/** A path and what identifies its contents (a hash or a server etag). */
export interface Candidate {
  path: string;
  key: string;
}

/** The last `n` parts of a path, or null if it has fewer. */
function tail(path: string, n: number): string | null {
  const parts = path.split("/");
  return parts.length < n ? null : parts.slice(parts.length - n).join("/");
}

/**
 * Pairs each gone path with at most one new path that has the same contents.
 * When several files share the same contents, the pair whose paths end alike
 * goes first (the same name in the same subfolder, then the same name, then
 * any). A wrong guess among identical files is harmless: every pairing leaves
 * the same bytes at the same paths. Paths without a partner are left out.
 */
export function pairMoves(gone: Candidate[], fresh: Candidate[]): Move[] {
  const byKey = new Map<string, { gone: string[]; fresh: string[] }>();
  for (const g of gone) {
    const group = byKey.get(g.key) ?? { gone: [], fresh: [] };
    group.gone.push(g.path);
    byKey.set(g.key, group);
  }
  for (const f of fresh) byKey.get(f.key)?.fresh.push(f.path);

  const moves: Move[] = [];
  for (const group of byKey.values()) {
    if (!group.fresh.length) continue;
    const left = new Set([...group.gone].sort());
    let open = [...group.fresh].sort();
    for (let n = Math.max(...open.map((p) => p.split("/").length)); n >= 0 && left.size && open.length; n--) {
      const byTail = new Map<string, string[]>();
      for (const from of left) {
        const t = tail(from, n);
        if (t !== null) byTail.set(t, [...(byTail.get(t) ?? []), from]);
      }
      open = open.filter((to) => {
        const t = tail(to, n);
        const from = t === null ? undefined : byTail.get(t)?.shift();
        if (from === undefined) return true;
        left.delete(from);
        moves.push({ from, to });
        return false;
      });
    }
  }
  return moves.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
}
