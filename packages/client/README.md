# @d-indexer/client

Typed TypeScript client for the [D-Indexer API](https://github.com/D-Indexer/Indexer-Backend/blob/main/docs/api.md).
Its types are generated from the API's OpenAPI document, and its version matches the API's.
It is an ES module and needs `fetch` (browsers, Node 20+).

```bash
npm install @d-indexer/client
```

```ts
import { ApiError, createClient, paginate, unwrap, uploadFile } from '@d-indexer/client';

const client = createClient({ baseUrl: 'http://localhost:3000' });

// `unwrap` returns the data, or throws an ApiError.
try {
  const folder = await unwrap(client.GET('/folders/{address}', { params: { path: { address } } }));
  console.log(folder.name);
} catch (err) {
  if (err instanceof ApiError && err.status === 404) console.log('No folder');
  else throw err;
}

// Without `unwrap` you get `{ data, error, response }`, with `error` typed per endpoint.
const { data, error } = await client.GET('/templates');

// `paginate` requests the next page only when it is needed.
for await (const folder of paginate((page) =>
  unwrap(client.GET('/folders', { params: { query: { limit: 100, ...page } } }))
)) {
  console.log(folder.owner);
}

const { cid } = await uploadFile(client, file, 'avatar.png');
```

`ApiError` has `status`, `body`, `requestId` and `retryAfter` (seconds, or `null`).

`createClient` takes all [openapi-fetch](https://openapi-ts.dev/openapi-fetch/) options, such as
`headers` and `fetch`.
