import type { Pool } from 'pg';

type Queryable = Pick<Pool, 'query'>;

/**
 * Curated subset of the UTS #39 confusables: prototype -> lookalikes. Covers
 * Latin, Cyrillic, Greek and Armenian letters plus ASCII digits; compatibility
 * forms (fullwidth, mathematical) are folded by NFKC first.
 */
const LOOKALIKES: Record<string, string> = {
  a: 'аɑα',
  b: 'Ьь',
  c: 'сϲ',
  d: 'ԁɗ',
  e: 'еҽ',
  g: 'ɡց',
  h: 'һհ',
  i: 'іıιɩ',
  j: 'јϳ',
  k: 'кκ',
  l: '1ӏ|ǀ',
  n: 'ոп',
  o: '0оοօσ',
  p: 'рρ',
  q: 'ԛզ',
  r: 'гᴦ',
  s: 'ѕꜱ',
  u: 'υսʋ',
  v: 'ѵν',
  w: 'ԝѡա',
  x: 'хχ',
  y: 'уүγ',
  z: 'ᴢ',
  rn: 'm',
};

const PROTOTYPE = new Map<string, string>(
  Object.entries(LOOKALIKES).flatMap(([prototype, chars]) =>
    [...chars].map((char): [string, string] => [char, prototype])
  )
);

/** UTS #39 style skeleton: names with equal skeletons look alike. */
export function nameSkeleton(name: string): string {
  const folded = name
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  return [...folded]
    .map((char) => PROTOTYPE.get(char) ?? char)
    .join('')
    .normalize('NFD');
}

/**
 * Store the skeleton of a claimed name and flag every live folder sharing it.
 * A flag an operator already cleared stays cleared, so a later lookalike can't
 * take the reviewed name out of federation again.
 */
export async function indexFolderSkeleton(db: Queryable, owner: string, name: string): Promise<void> {
  const skeleton = nameSkeleton(name);
  await db.query('UPDATE folders SET name_skeleton = $2 WHERE owner = $1', [owner, skeleton]);
  await db.query(
    `INSERT INTO folder_flags (owner, name, reason)
     SELECT f.owner, f.name, 'confusable' FROM folders f
      WHERE f.name_skeleton = $1
        AND EXISTS (SELECT 1 FROM folders o WHERE o.name_skeleton = $1 AND o.owner <> f.owner)
     ON CONFLICT (owner, name, reason) DO NOTHING`,
    [skeleton]
  );
}

/** Index folders stored before `name_skeleton` existed. Returns how many. */
export async function backfillSkeletons(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ owner: string; name: string }>(
    'SELECT owner, name FROM folders WHERE name_skeleton IS NULL'
  );
  for (const row of rows) await indexFolderSkeleton(db, row.owner, row.name);
  return rows.length;
}

/** Other live folder names that look like `name`. */
export async function findConfusables(db: Queryable, name: string): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    'SELECT name FROM folders WHERE name_skeleton = $1 AND name <> $2 ORDER BY name',
    [nameSkeleton(name), name]
  );
  return rows.map((row) => row.name);
}

/** True while a live folder has a confusable flag no operator has cleared. */
export async function isConfusableFlagged(db: Queryable, name: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM folder_flags g JOIN folders f ON f.owner = g.owner AND f.name = g.name
      WHERE g.name = $1 AND g.reason = 'confusable' AND g.cleared_at IS NULL LIMIT 1`,
    [name]
  );
  return rows.length > 0;
}

export type ConfusableFlag = { owner: string; name: string; confusable_with: string[]; flagged_at: Date };

export async function listConfusables(db: Queryable): Promise<ConfusableFlag[]> {
  const { rows } = await db.query<ConfusableFlag>(
    `SELECT f.owner, f.name, g.flagged_at,
            ARRAY(SELECT o.name FROM folders o
                   WHERE o.name_skeleton = f.name_skeleton AND o.owner <> f.owner ORDER BY o.name) AS confusable_with
       FROM folder_flags g JOIN folders f ON f.owner = g.owner AND f.name = g.name
      WHERE g.reason = 'confusable' AND g.cleared_at IS NULL
      ORDER BY g.flagged_at, f.name`
  );
  return rows;
}

/** Mark a name as reviewed. Returns false when it has no open flag. */
export async function clearConfusable(db: Queryable, name: string, actor: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE folder_flags SET cleared_at = NOW(), cleared_by = $2
      WHERE name = $1 AND reason = 'confusable' AND cleared_at IS NULL`,
    [name, actor]
  );
  return (rowCount ?? 0) > 0;
}
