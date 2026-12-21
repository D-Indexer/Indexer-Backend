/** A page of any paginated endpoint. */
export type Page<Item> = { nextCursor: string | null } & ({ items: Item[] } | { versions: Item[] });

/**
 * Yields every item of a paginated endpoint, requesting pages only as needed.
 *
 *     for await (const folder of paginate((page) =>
 *       unwrap(client.GET('/folders', { params: { query: { limit: 100, ...page } } }))
 *     )) { … }
 */
export async function* paginate<Item>(
  fetchPage: (page: { cursor?: string }) => Promise<Page<Item>>
): AsyncGenerator<Item, void, undefined> {
  let cursor: string | null = null;
  do {
    const page: Page<Item> = await fetchPage(cursor === null ? {} : { cursor });
    yield* 'items' in page ? page.items : page.versions;
    // The same cursor twice means the callback ignored it; stop instead of looping forever.
    if (page.nextCursor !== null && page.nextCursor === cursor) {
      throw new Error('paginate: the API returned the same cursor twice');
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
}
