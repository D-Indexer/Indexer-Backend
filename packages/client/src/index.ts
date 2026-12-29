import createFetchClient, { type Client, type ClientOptions } from 'openapi-fetch';
import { ApiError } from './errors.js';
import type { components, paths } from './generated/schema.js';

export { ApiError } from './errors.js';
export { paginate, type Page } from './paginate.js';
export type { components, paths } from './generated/schema.js';

type Schemas = components['schemas'];
export type Folder = Schemas['Folder'];
export type FolderPage = Schemas['FolderPage'];
export type Portfolio = Schemas['Portfolio'];
export type PortfolioPage = Schemas['PortfolioPage'];
export type PortfolioVersion = Schemas['PortfolioVersion'];
export type PortfolioVersionPage = Schemas['PortfolioVersionPage'];
export type PortfoliosByCid = Schemas['PortfoliosByCid'];
export type Template = Schemas['Template'];
export type Upload = Schemas['Upload'];
export type Health = Schemas['Health'];
export type Readiness = Schemas['Readiness'];
export type ErrorBody = Schemas['Error'];
export type ManifestError = Schemas['ManifestError'];

export type DIndexerClient = Client<paths>;

/** Creates a client. `baseUrl` is the API's root URL; other options are openapi-fetch's. */
export function createClient(options: ClientOptions & { baseUrl: string }): DIndexerClient {
  return createFetchClient<paths>(options);
}

/** Awaits a request and returns its data, or throws an {@link ApiError} for an error response. */
export async function unwrap<Data, Body>(
  request: Promise<{ data?: Data; error?: Body; response: Response }>
): Promise<Exclude<Data, undefined>> {
  const { data, error, response } = await request;
  if (!response.ok || data === undefined) throw new ApiError(response, error);
  return data as Exclude<Data, undefined>;
}

/** Uploads and pins a file. Throws an {@link ApiError} for an error response. */
export function uploadFile(client: DIndexerClient, file: Blob, filename = 'file'): Promise<Upload> {
  const form = new FormData();
  form.append('file', file, filename);
  return unwrap(client.POST('/upload', { body: { file: '' }, bodySerializer: () => form }));
}
