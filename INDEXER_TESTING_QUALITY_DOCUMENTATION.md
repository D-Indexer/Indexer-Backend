# Indexer-Backend Testing Quality Issues Documentation

This document provides comprehensive implementation guidance for testing quality improvements in the Indexer-Backend project.

---

## Issue #401: Golden-file snapshot tests for every API response shape

### Overview
Establish golden-file snapshot testing for all API endpoints to catch unintended response shape changes before they break frontend consumers.

### Context
- Response shapes are currently validated piecemeal in controller tests
- Each test asserts specific fields but doesn't verify the complete shape
- Frontend breaks when field names change, types shift, or internal fields leak

### Problem Statement
Accidental API contract changes ship to production unnoticed:
1. **Renamed fields** - `userId` → `user_id` breaks frontend without warning
2. **Type changes** - Numbers becoming strings (`123` → `"123"`) 
3. **Internal field leakage** - Database internals like `_id`, `created_at_raw` exposed
4. **Missing fields** - Required fields removed from responses

### Proposed Implementation

#### 1. Golden File Structure

**Directory layout:**
```
__golden__/
├── events/
│   ├── get-event-200.json
│   ├── get-event-404.json
│   ├── list-events-200.json
│   └── list-events-empty-200.json
├── folders/
│   ├── get-folder-200.json
│   ├── create-folder-201.json
│   └── list-folders-200.json
├── metadata/
│   ├── get-metadata-200.json
│   └── metadata-headers.json
└── _headers/
    ├── cache-headers.json
    └── cors-headers.json
```

#### 2. Golden Test Implementation

**Main golden test suite:**
```typescript
// src/__tests__/golden/api-shapes.test.ts

import { TestApp } from '../helpers/test-app';
import { seedFixtures } from '../helpers/fixtures';
import { normalizeResponse } from '../helpers/normalize';
import { readGoldenFile, writeGoldenFile } from '../helpers/golden';
import { resolve } from 'path';

const GOLDEN_DIR = resolve(__dirname, '../../../__golden__');
const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === 'true';

describe('API Golden Snapshot Tests', () => {
  let app: TestApp;
  
  beforeAll(async () => {
    app = await TestApp.create();
    
    // Seed deterministic fixture data
    await seedFixtures(app.db, {
      events: [
        { id: 'evt_1', type: 'FolderClaim', ledger: 100, owner: 'GABC...', name: 'test-folder' },
        { id: 'evt_2', type: 'Transfer', ledger: 101, from: 'GABC...', to: 'GDEF...', amount: 1000 }
      ],
      folders: [
        { id: 'fld_1', owner: 'GABC...', name: 'test-folder', createdAt: '2024-01-01T00:00:00Z' }
      ]
    });
  });
  
  afterAll(async () => {
    await app.close();
  });
  
  describe('GET /api/events/:id', () => {
    it('should match golden snapshot for 200 response', async () => {
      const response = await app.request()
        .get('/api/events/evt_1')
        .expect(200);
      
      const normalized = normalizeResponse(response.body, {
        timestamps: ['createdAt', 'updatedAt'],
        ids: ['id'],
        stableDate: '2024-01-01T00:00:00.000Z'
      });
      
      const goldenPath = `${GOLDEN_DIR}/events/get-event-200.json`;
      
      if (UPDATE_GOLDEN) {
        writeGoldenFile(goldenPath, normalized);
      } else {
        const golden = readGoldenFile(goldenPath);
        expect(normalized).toEqual(golden);
      }
    });
    
    it('should match golden snapshot for 404 response', async () => {
      const response = await app.request()
        .get('/api/events/evt_nonexistent')
        .expect(404);
      
      const normalized = normalizeResponse(response.body);
      
      const goldenPath = `${GOLDEN_DIR}/events/get-event-404.json`;
      
      if (UPDATE_GOLDEN) {
        writeGoldenFile(goldenPath, normalized);
      } else {
        const golden = readGoldenFile(goldenPath);
        expect(normalized).toEqual(golden);
      }
    });
    
    it('should match golden headers', async () => {
      const response = await app.request()
        .get('/api/events/evt_1')
        .expect(200);
      
      const headers = {
        'content-type': response.headers['content-type'],
        'cache-control': response.headers['cache-control'],
        'etag': response.headers['etag'] ? 'PRESENT' : undefined,
        'x-ratelimit-limit': response.headers['x-ratelimit-limit']
      };
      
      const goldenPath = `${GOLDEN_DIR}/events/get-event-headers.json`;
      
      if (UPDATE_GOLDEN) {
        writeGoldenFile(goldenPath, headers);
      } else {
        const golden = readGoldenFile(goldenPath);
        expect(headers).toEqual(golden);
      }
    });
  });
  
  describe('GET /api/events', () => {
    it('should match golden snapshot for list response', async () => {
      const response = await app.request()
        .get('/api/events?limit=10&offset=0')
        .expect(200);
      
      const normalized = normalizeResponse(response.body, {
        timestamps: ['createdAt', 'updatedAt'],
        ids: ['id'],
        arrays: ['events'],
        stableDate: '2024-01-01T00:00:00.000Z'
      });
      
      const goldenPath = `${GOLDEN_DIR}/events/list-events-200.json`;
      
      if (UPDATE_GOLDEN) {
        writeGoldenFile(goldenPath, normalized);
      } else {
        const golden = readGoldenFile(goldenPath);
        expect(normalized).toEqual(golden);
      }
    });
    
    it('should match golden snapshot for empty list', async () => {
      // Query with filter that returns no results
      const response = await app.request()
        .get('/api/events?owner=GXYZ_NONEXISTENT')
        .expect(200);
      
      const normalized = normalizeResponse(response.body);
      
      const goldenPath = `${GOLDEN_DIR}/events/list-events-empty-200.json`;
      
      if (UPDATE_GOLDEN) {
        writeGoldenFile(goldenPath, normalized);
      } else {
        const golden = readGoldenFile(goldenPath);
        expect(normalized).toEqual(golden);
      }
    });
  });
  
  describe('POST /api/folders', () => {
    it('should match golden snapshot for 201 response', async () => {
      const response = await app.request()
        .post('/api/folders')
        .send({
          owner: 'GABC123...',
          name: 'new-folder'
        })
        .expect(201);
      
      const normalized = normalizeResponse(response.body, {
        timestamps: ['createdAt'],
        ids: ['id'],
        stableDate: '2024-01-01T00:00:00.000Z'
      });
      
      const goldenPath = `${GOLDEN_DIR}/folders/create-folder-201.json`;
      
      if (UPDATE_GOLDEN) {
        writeGoldenFile(goldenPath, normalized);
      } else {
        const golden = readGoldenFile(goldenPath);
        expect(normalized).toEqual(golden);
      }
    });
  });
});
```

#### 3. Response Normalization Helper

**Normalize timestamps, IDs, and other dynamic values:**
```typescript
// src/__tests__/helpers/normalize.ts

interface NormalizeOptions {
  timestamps?: string[];
  ids?: string[];
  arrays?: string[];
  stableDate?: string;
}

export function normalizeResponse(
  data: any,
  options: NormalizeOptions = {}
): any {
  const {
    timestamps = [],
    ids = [],
    arrays = [],
    stableDate = '2024-01-01T00:00:00.000Z'
  } = options;
  
  if (Array.isArray(data)) {
    return data.map((item, index) => normalizeResponse(item, {
      ...options,
      stableDate: new Date(new Date(stableDate).getTime() + index * 1000).toISOString()
    }));
  }
  
  if (typeof data !== 'object' || data === null) {
    return data;
  }
  
  const normalized: any = {};
  
  for (const [key, value] of Object.entries(data)) {
    // Normalize timestamps to stable date
    if (timestamps.includes(key) && typeof value === 'string') {
      normalized[key] = stableDate;
      continue;
    }
    
    // Normalize IDs to predictable values
    if (ids.includes(key) && typeof value === 'string') {
      normalized[key] = `NORMALIZED_${key.toUpperCase()}`;
      continue;
    }
    
    // Recursively normalize arrays
    if (arrays.includes(key) && Array.isArray(value)) {
      normalized[key] = value.map((item, index) => 
        normalizeResponse(item, {
          ...options,
          stableDate: new Date(new Date(stableDate).getTime() + index * 1000).toISOString()
        })
      );
      continue;
    }
    
    // Recursively normalize nested objects
    if (typeof value === 'object' && value !== null) {
      normalized[key] = normalizeResponse(value, options);
    } else {
      normalized[key] = value;
    }
  }
  
  return normalized;
}
```

#### 4. Golden File Helpers

**Read and write golden files:**
```typescript
// src/__tests__/helpers/golden.ts

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname } from 'path';

export function readGoldenFile(path: string): any {
  try {
    const content = readFileSync(path, 'utf-8');
    return JSON.parse(content);
  } catch (error) {
    throw new Error(
      `Failed to read golden file at ${path}. ` +
      `Run 'npm run test:update-golden' to create it.`
    );
  }
}

export function writeGoldenFile(path: string, data: any): void {
  // Ensure directory exists
  mkdirSync(dirname(path), { recursive: true });
  
  // Write with consistent formatting
  const content = JSON.stringify(data, null, 2) + '\n';
  writeFileSync(path, content, 'utf-8');
  
  console.log(`✓ Updated golden file: ${path}`);
}
```

#### 5. Deterministic Fixture Seeding

**Seed database with predictable data:**
```typescript
// src/__tests__/helpers/fixtures.ts

import { Database } from '../../db';

interface FixtureData {
  events?: Array<{
    id: string;
    type: string;
    ledger: number;
    [key: string]: any;
  }>;
  folders?: Array<{
    id: string;
    owner: string;
    name: string;
    createdAt: string;
  }>;
}

export async function seedFixtures(db: Database, data: FixtureData): Promise<void> {
  // Clear existing data
  await db.query('TRUNCATE events, folders, metadata CASCADE');
  
  // Seed events
  if (data.events) {
    for (const event of data.events) {
      await db.query(
        `INSERT INTO events (id, type, ledger, data, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          event.id,
          event.type,
          event.ledger,
          JSON.stringify(event),
          '2024-01-01T00:00:00Z'
        ]
      );
    }
  }
  
  // Seed folders
  if (data.folders) {
    for (const folder of data.folders) {
      await db.query(
        `INSERT INTO folders (id, owner, name, created_at)
         VALUES ($1, $2, $3, $4)`,
        [folder.id, folder.owner, folder.name, folder.createdAt]
      );
    }
  }
}
```

#### 6. NPM Scripts

**Add to package.json:**
```json
{
  "scripts": {
    "test:golden": "jest --testMatch='**/__tests__/golden/**/*.test.ts'",
    "test:update-golden": "UPDATE_GOLDEN=true npm run test:golden",
    "test:golden:watch": "npm run test:golden -- --watch"
  }
}
```

#### 7. CODEOWNERS Configuration

**Require review for golden file changes:**
```
# .github/CODEOWNERS

# Golden files must be reviewed by API maintainers
__golden__/**/*.json @backend-team @api-owners
```

#### 8. CI Integration

**Add to CI workflow:**
```yaml
# .github/workflows/ci.yml

- name: Run golden snapshot tests
  run: npm run test:golden
  
- name: Check for uncommitted golden files
  run: |
    if [ -n "$(git status --porcelain __golden__/)" ]; then
      echo "Error: Golden files have uncommitted changes"
      echo "Run 'npm run test:update-golden' and commit the changes"
      git status __golden__/
      exit 1
    fi
```

#### 9. Example Golden Files

**GET /api/events/evt_1 - 200 response:**
```json
{
  "id": "NORMALIZED_ID",
  "type": "FolderClaim",
  "ledger": 100,
  "owner": "GABC...",
  "name": "test-folder",
  "createdAt": "2024-01-01T00:00:00.000Z",
  "data": {
    "owner": "GABC...",
    "name": "test-folder"
  }
}
```

**GET /api/events - 200 response:**
```json
{
  "events": [
    {
      "id": "NORMALIZED_ID",
      "type": "FolderClaim",
      "ledger": 100,
      "createdAt": "2024-01-01T00:00:00.000Z"
    },
    {
      "id": "NORMALIZED_ID",
      "type": "Transfer",
      "ledger": 101,
      "createdAt": "2024-01-01T00:00:01.000Z"
    }
  ],
  "pagination": {
    "offset": 0,
    "limit": 10,
    "total": 2
  }
}
```

**Cache headers golden:**
```json
{
  "content-type": "application/json; charset=utf-8",
  "cache-control": "public, max-age=60",
  "etag": "PRESENT",
  "x-ratelimit-limit": "100"
}
```

### Files to Create/Modify

1. **`src/__tests__/golden/api-shapes.test.ts`** (new)
   - Golden snapshot tests for all endpoints

2. **`src/__tests__/helpers/normalize.ts`** (new)
   - Response normalization utilities

3. **`src/__tests__/helpers/golden.ts`** (new)
   - Golden file read/write helpers

4. **`src/__tests__/helpers/fixtures.ts`** (new)
   - Deterministic fixture seeding

5. **`__golden__/**/*.json`** (new)
   - Golden snapshot files for each endpoint

6. **`.github/CODEOWNERS`** (modify)
   - Require review for golden file changes

7. **`package.json`** (modify)
   - Add golden test scripts

8. **`.github/workflows/ci.yml`** (modify)
   - Add golden test verification

### Testing Strategy

1. **Route Discovery**: Enumerate all routes from Express router
2. **Representative Inputs**: Cover happy path, edge cases, and error conditions
3. **Normalization**: Stable timestamps, IDs, and dynamic values
4. **Headers**: Verify cache headers, CORS, rate limits
5. **Review Process**: CODEOWNERS ensures API changes are intentional

### Success Criteria

- [ ] Golden files exist for every API endpoint
- [ ] Tests fail when response shapes change unintentionally
- [ ] `npm run test:update-golden` regenerates all golden files
- [ ] CODEOWNERS enforces review of golden file changes
- [ ] Headers (cache-control, etag) are validated
- [ ] CI fails on uncommitted golden file changes

### Rollback Plan

If golden tests cause issues:
1. Temporarily disable golden tests in CI
2. Review normalization logic for over-aggressive normalization
3. Add exclusions for genuinely dynamic fields
4. Adjust CODEOWNERS if too restrictive

---

## Issue #402: Reusable test data builders for events, rows and requests

### Overview
Create typed test data builders to reduce boilerplate and encourage comprehensive test coverage of edge cases.

### Context
- Tests currently hand-construct XDR, raw events, and DB rows
- Different files use different approaches (fixtures, inline objects, JSON files)
- Writing a new test requires 20-50 lines of setup code

### Problem Statement
High boilerplate cost for test authoring leads to:
1. **Skipped edge cases** - contributors avoid comprehensive tests
2. **Copy-paste errors** - duplicated setup code with subtle bugs
3. **Brittle tests** - hardcoded values break when schema changes
4. **Inconsistent fixtures** - same conceptual data constructed differently

### Proposed Implementation

#### 1. Event Builder

**Fluent API for building events:**
```typescript
// src/__tests__/builders/event-builder.ts

import { v4 as uuid } from 'uuid';
import { EventType, RawEvent, DecodedEvent } from '../../types';
import { encodeTOID } from '../../utils/toid';
import { generateXDR } from './xdr-generator';

export class EventBuilder {
  private _type: EventType = 'FolderClaim';
  private _ledger: number = 100;
  private _data: Record<string, any> = {};
  
  type(type: EventType): this {
    this._type = type;
    return this;
  }
  
  atLedger(ledger: number): this {
    this._ledger = ledger;
    return this;
  }
  
  folderClaim(params: { owner: string; name: string }): this {
    this._type = 'FolderClaim';
    this._data = params;
    return this;
  }
  
  transfer(params: { from: string; to: string; amount: number }): this {
    this._type = 'Transfer';
    this._data = params;
    return this;
  }
  
  mint(params: { to: string; amount: number }): this {
    this._type = 'Mint';
    this._data = params;
    return this;
  }
  
  burn(params: { from: string; amount: number }): this {
    this._type = 'Burn';
    this._data = params;
    return this;
  }
  
  withData(data: Record<string, any>): this {
    this._data = { ...this._data, ...data };
    return this;
  }
  
  build(): { raw: RawEvent; decoded: DecodedEvent } {
    // Generate TOID-consistent ID
    const id = encodeTOID(this._ledger, 0);
    
    // Generate valid XDR for this event
    const xdr = generateXDR(this._type, this._data);
    
    const raw: RawEvent = {
      id,
      ledger: this._ledger,
      envelope_xdr: xdr,
      result_xdr: xdr,
      result_meta_xdr: xdr
    };
    
    const decoded: DecodedEvent = {
      id,
      type: this._type,
      ledger: this._ledger,
      data: this._data,
      createdAt: new Date().toISOString()
    };
    
    return { raw, decoded };
  }
}

export function anEvent(): EventBuilder {
  return new EventBuilder();
}
```

#### 2. Usage Examples

**Simple event creation:**
```typescript
import { anEvent } from './builders/event-builder';

describe('Folder claim handler', () => {
  it('should create a folder record', async () => {
    const { decoded } = anEvent()
      .folderClaim({ owner: 'GABC...', name: 'my-folder' })
      .atLedger(150)
      .build();
    
    await handleEvent(decoded);
    
    const folder = await db.query('SELECT * FROM folders WHERE name = $1', ['my-folder']);
    expect(folder.rows[0].owner).toBe('GABC...');
  });
  
  it('should reject duplicate folder names', async () => {
    const { decoded: event1 } = anEvent()
      .folderClaim({ owner: 'GABC...', name: 'duplicate' })
      .atLedger(100)
      .build();
    
    const { decoded: event2 } = anEvent()
      .folderClaim({ owner: 'GDEF...', name: 'duplicate' })
      .atLedger(101)
      .build();
    
    await handleEvent(event1);
    
    await expect(handleEvent(event2)).rejects.toThrow('Folder name already claimed');
  });
});
```

**Complex scenarios:**
```typescript
it('should handle transfer between accounts', async () => {
  const { decoded } = anEvent()
    .transfer({
      from: 'GABC...',
      to: 'GDEF...',
      amount: 1000
    })
    .atLedger(200)
    .build();
  
  await handleEvent(decoded);
  
  const fromBalance = await getBalance('GABC...');
  const toBalance = await getBalance('GDEF...');
  
  expect(fromBalance).toBe(-1000);
  expect(toBalance).toBe(1000);
});
```

#### 3. Page Builder

**Build pages of events:**
```typescript
// src/__tests__/builders/page-builder.ts

import { EventBuilder, anEvent } from './event-builder';
import { StellarPage } from '../../types';

export class PageBuilder {
  private _events: EventBuilder[] = [];
  private _cursor: string = 'cursor_0';
  private _latestLedger: number = 100;
  
  withEvents(builders: EventBuilder[]): this {
    this._events = builders;
    return this;
  }
  
  cursor(cursor: string): this {
    this._cursor = cursor;
    return this;
  }
  
  latestLedger(ledger: number): this {
    this._latestLedger = ledger;
    return this;
  }
  
  build(): StellarPage {
    const records = this._events.map(builder => builder.build().raw);
    
    return {
      _embedded: { records },
      _links: {
        self: { href: `/transactions?cursor=${this._cursor}` },
        next: { href: `/transactions?cursor=${this._cursor}_next` }
      },
      cursor: this._cursor,
      latest_ledger: this._latestLedger
    };
  }
}

export function aPage(events: EventBuilder[]): PageBuilder {
  return new PageBuilder().withEvents(events);
}
```

**Usage:**
```typescript
import { anEvent, aPage } from './builders';

describe('Page processor', () => {
  it('should process a page of mixed events', async () => {
    const page = aPage([
      anEvent().folderClaim({ owner: 'GABC...', name: 'folder1' }).atLedger(100),
      anEvent().transfer({ from: 'GABC...', to: 'GDEF...', amount: 500 }).atLedger(101),
      anEvent().mint({ to: 'GXYZ...', amount: 1000 }).atLedger(102)
    ])
      .latestLedger(102)
      .cursor('page_1')
      .build();
    
    await processPage(page);
    
    const events = await db.query('SELECT * FROM events ORDER BY ledger');
    expect(events.rows).toHaveLength(3);
  });
});
```

#### 4. Row Builder for Direct DB Seeding

**Build database rows directly:**
```typescript
// src/__tests__/builders/row-builder.ts

import { v4 as uuid } from 'uuid';

export class FolderRowBuilder {
  private _id: string = uuid();
  private _owner: string = 'GABC...';
  private _name: string = 'default-folder';
  private _createdAt: Date = new Date('2024-01-01');
  
  id(id: string): this {
    this._id = id;
    return this;
  }
  
  owner(owner: string): this {
    this._owner = owner;
    return this;
  }
  
  name(name: string): this {
    this._name = name;
    return this;
  }
  
  createdAt(date: Date): this {
    this._createdAt = date;
    return this;
  }
  
  async insert(db: Database): Promise<string> {
    await db.query(
      `INSERT INTO folders (id, owner, name, created_at)
       VALUES ($1, $2, $3, $4)`,
      [this._id, this._owner, this._name, this._createdAt]
    );
    return this._id;
  }
  
  build(): {
    id: string;
    owner: string;
    name: string;
    created_at: Date;
  } {
    return {
      id: this._id,
      owner: this._owner,
      name: this._name,
      created_at: this._createdAt
    };
  }
}

export function aFolder(): FolderRowBuilder {
  return new FolderRowBuilder();
}

export class EventRowBuilder {
  private _id: string = uuid();
  private _type: string = 'FolderClaim';
  private _ledger: number = 100;
  private _data: any = {};
  private _createdAt: Date = new Date('2024-01-01');
  
  id(id: string): this {
    this._id = id;
    return this;
  }
  
  type(type: string): this {
    this._type = type;
    return this;
  }
  
  ledger(ledger: number): this {
    this._ledger = ledger;
    return this;
  }
  
  data(data: any): this {
    this._data = data;
    return this;
  }
  
  createdAt(date: Date): this {
    this._createdAt = date;
    return this;
  }
  
  async insert(db: Database): Promise<string> {
    await db.query(
      `INSERT INTO events (id, type, ledger, data, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [this._id, this._type, this._ledger, JSON.stringify(this._data), this._createdAt]
    );
    return this._id;
  }
}

export function anEventRow(): EventRowBuilder {
  return new EventRowBuilder();
}
```

**Usage:**
```typescript
import { aFolder, anEventRow } from './builders';

describe('Folder API', () => {
  it('should return folders for an owner', async () => {
    // Seed database directly
    await aFolder()
      .owner('GABC...')
      .name('folder-1')
      .insert(db);
    
    await aFolder()
      .owner('GABC...')
      .name('folder-2')
      .insert(db);
    
    await aFolder()
      .owner('GDEF...')
      .name('other-folder')
      .insert(db);
    
    const response = await app.request()
      .get('/api/folders?owner=GABC...')
      .expect(200);
    
    expect(response.body.folders).toHaveLength(2);
  });
});
```

#### 5. Request Builder

**Build API requests with defaults:**
```typescript
// src/__tests__/builders/request-builder.ts

export class RequestBuilder {
  private _method: string = 'GET';
  private _path: string = '/';
  private _body: any = undefined;
  private _query: Record<string, string> = {};
  private _headers: Record<string, string> = {};
  
  get(path: string): this {
    this._method = 'GET';
    this._path = path;
    return this;
  }
  
  post(path: string): this {
    this._method = 'POST';
    this._path = path;
    return this;
  }
  
  body(data: any): this {
    this._body = data;
    return this;
  }
  
  query(params: Record<string, string>): this {
    this._query = { ...this._query, ...params };
    return this;
  }
  
  header(key: string, value: string): this {
    this._headers[key] = value;
    return this;
  }
  
  asUser(userId: string): this {
    this._headers['x-user-id'] = userId;
    return this;
  }
  
  async send(app: TestApp): Promise<Response> {
    const queryString = new URLSearchParams(this._query).toString();
    const url = queryString ? `${this._path}?${queryString}` : this._path;
    
    let request = app.request()[this._method.toLowerCase()](url);
    
    Object.entries(this._headers).forEach(([key, value]) => {
      request = request.set(key, value);
    });
    
    if (this._body) {
      request = request.send(this._body);
    }
    
    return request;
  }
}

export function aRequest(): RequestBuilder {
  return new RequestBuilder();
}
```

**Usage:**
```typescript
import { aRequest } from './builders';

describe('API requests', () => {
  it('should create a folder via API', async () => {
    const response = await aRequest()
      .post('/api/folders')
      .body({ owner: 'GABC...', name: 'new-folder' })
      .asUser('user_123')
      .send(app);
    
    expect(response.status).toBe(201);
  });
  
  it('should list folders with pagination', async () => {
    const response = await aRequest()
      .get('/api/folders')
      .query({ limit: '10', offset: '20' })
      .send(app);
    
    expect(response.body.pagination.offset).toBe(20);
  });
});
```

### Files to Create/Modify

1. **`src/__tests__/builders/event-builder.ts`** (new)
   - Fluent event builder with XDR generation

2. **`src/__tests__/builders/page-builder.ts`** (new)
   - Build Stellar API pages

3. **`src/__tests__/builders/row-builder.ts`** (new)
   - Direct database row builders

4. **`src/__tests__/builders/request-builder.ts`** (new)
   - API request builder with defaults

5. **`src/__tests__/builders/xdr-generator.ts`** (new)
   - Generate valid XDR for event types

6. **`src/__tests__/builders/index.ts`** (new)
   - Re-export all builders

7. **Migration**: Update existing tests in `src/__tests__/indexer/` and `src/__tests__/handlers/`

### Migration Strategy

1. **Phase 1**: Create builders and helpers
2. **Phase 2**: Migrate one test suite as example
3. **Phase 3**: Document builder patterns
4. **Phase 4**: Gradually migrate remaining tests
5. **Phase 5**: Deprecate old fixture approaches

### Success Criteria

- [ ] Builders available for all entity types (events, pages, rows, requests)
- [ ] Generated XDR is valid and decodable
- [ ] TOID-consistent IDs in generated events
- [ ] At least indexer and handler suites migrated
- [ ] Documentation with usage examples
- [ ] Reduction in test boilerplate by >60%

### Rollback Plan

If builders cause issues:
1. Keep old fixture approach available alongside builders
2. Fix builder bugs without forcing migration
3. Allow gradual adoption per test suite
4. Provide both patterns in documentation

---

## Issue #403: Prove schema.sql is idempotent and converges from every historical schema

### Overview
Ensure `schema.sql` can be applied multiple times safely (idempotency) and that all historical schema versions converge to the same final state.

### Context
- `schema.sql` is applied on every application start
- Older database instances are upgraded in place
- Recent bugs showed idempotency wasn't tested

### Problem Statement
Schema application failures in production:
1. **Non-idempotent statements** - `CREATE TABLE` without `IF NOT EXISTS` fails on restart
2. **Divergent upgrade paths** - v1→v3 produces different schema than v2→v3
3. **Data loss on upgrade** - fixture data disappears after schema changes
4. **Duplicate definitions** - same constraint added twice

### Proposed Implementation

#### 1. Schema Upgrade Test Script

**Test all upgrade paths:**
```bash
#!/bin/bash
# scripts/schema-upgrade-check.sh

set -e

REPO_ROOT=$(git rev-parse --show-toplevel)
SCHEMA_FILE="$REPO_ROOT/schema.sql"
TEST_DB="schema_upgrade_test"

# Color output
GREEN='\033[0;32m'
RED='\033[0;31m'
NC='\033[0m' # No Color

echo "🔍 Testing schema idempotency and convergence"

# Function to dump schema (structure only)
dump_schema() {
  local db=$1
  local output=$2
  pg_dump --schema-only \
    --no-owner \
    --no-privileges \
    --no-tablespaces \
    --no-security-labels \
    --no-comments \
    "$db" > "$output"
}

# Function to apply current schema
apply_current_schema() {
  local db=$1
  psql -d "$db" -f "$SCHEMA_FILE" -v ON_ERROR_STOP=1
}

# Test 1: Idempotency (apply schema twice to empty DB)
echo ""
echo "Test 1: Idempotency (empty DB → schema → schema)"
createdb "$TEST_DB" 2>/dev/null || dropdb "$TEST_DB" && createdb "$TEST_DB"

apply_current_schema "$TEST_DB"
dump_schema "$TEST_DB" /tmp/schema_first.sql

apply_current_schema "$TEST_DB"
dump_schema "$TEST_DB" /tmp/schema_second.sql

if diff -u /tmp/schema_first.sql /tmp/schema_second.sql; then
  echo -e "${GREEN}✓ Schema is idempotent${NC}"
else
  echo -e "${RED}✗ Schema is NOT idempotent${NC}"
  exit 1
fi

dropdb "$TEST_DB"

# Test 2: Convergence from historical versions
echo ""
echo "Test 2: Convergence from all tagged releases"

# Get all release tags
TAGS=$(git tag -l 'v*' | sort -V)

# Reference: fresh schema
echo "Creating reference schema (fresh apply)..."
createdb "${TEST_DB}_reference"
apply_current_schema "${TEST_DB}_reference"
dump_schema "${TEST_DB}_reference" /tmp/schema_reference.sql

# Test each historical tag
for TAG in $TAGS; do
  echo ""
  echo "Testing upgrade path: $TAG → current"
  
  # Create test database
  createdb "${TEST_DB}_${TAG}" 2>/dev/null || dropdb "${TEST_DB}_${TAG}" && createdb "${TEST_DB}_${TAG}"
  
  # Checkout historical schema
  git show "${TAG}:schema.sql" > /tmp/schema_${TAG}.sql 2>/dev/null || {
    echo "⚠️  No schema.sql in $TAG, skipping"
    dropdb "${TEST_DB}_${TAG}"
    continue
  }
  
  # Apply historical schema
  psql -d "${TEST_DB}_${TAG}" -f /tmp/schema_${TAG}.sql -v ON_ERROR_STOP=1
  
  # Insert fixture data
  psql -d "${TEST_DB}_${TAG}" <<EOF
    INSERT INTO events (id, type, ledger, data, created_at)
    VALUES ('test_1', 'FolderClaim', 100, '{"owner": "GABC"}', NOW());
    
    INSERT INTO folders (id, owner, name, created_at)
    VALUES ('folder_1', 'GABC', 'test-folder', NOW());
EOF
  
  # Apply current schema (upgrade)
  apply_current_schema "${TEST_DB}_${TAG}"
  
  # Dump upgraded schema
  dump_schema "${TEST_DB}_${TAG}" /tmp/schema_upgraded_${TAG}.sql
  
  # Compare to reference
  if diff -u /tmp/schema_reference.sql /tmp/schema_upgraded_${TAG}.sql; then
    echo -e "${GREEN}✓ $TAG converges to current schema${NC}"
  else
    echo -e "${RED}✗ $TAG does NOT converge to current schema${NC}"
    exit 1
  fi
  
  # Verify fixture data survived
  EVENT_COUNT=$(psql -d "${TEST_DB}_${TAG}" -t -c "SELECT COUNT(*) FROM events WHERE id = 'test_1'")
  FOLDER_COUNT=$(psql -d "${TEST_DB}_${TAG}" -t -c "SELECT COUNT(*) FROM folders WHERE id = 'folder_1'")
  
  if [ "$EVENT_COUNT" -eq 1 ] && [ "$FOLDER_COUNT" -eq 1 ]; then
    echo -e "${GREEN}✓ Fixture data survived upgrade from $TAG${NC}"
  else
    echo -e "${RED}✗ Fixture data was lost during upgrade from $TAG${NC}"
    exit 1
  fi
  
  dropdb "${TEST_DB}_${TAG}"
done

dropdb "${TEST_DB}_reference"

echo ""
echo -e "${GREEN}✅ All schema tests passed${NC}"
```

#### 2. CI Workflow

**Add to CI pipeline:**
```yaml
# .github/workflows/ci.yml

schema-tests:
  runs-on: ubuntu-latest
  
  services:
    postgres:
      image: postgres:15
      env:
        POSTGRES_PASSWORD: postgres
      options: >-
        --health-cmd pg_isready
        --health-interval 10s
        --health-timeout 5s
        --health-retries 5
      ports:
        - 5432:5432
  
  steps:
    - uses: actions/checkout@v4
      with:
        fetch-depth: 0 # Need full history for tags
    
    - name: Install PostgreSQL client
      run: sudo apt-get install -y postgresql-client
    
    - name: Run schema upgrade tests
      run: bash scripts/schema-upgrade-check.sh
      env:
        PGHOST: localhost
        PGPORT: 5432
        PGUSER: postgres
        PGPASSWORD: postgres
```

#### 3. Schema Best Practices

**Ensure idempotency in schema.sql:**
```sql
-- schema.sql

-- Always use IF NOT EXISTS
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  ledger INTEGER NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Use DO blocks for conditional operations
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes 
    WHERE indexname = 'idx_events_ledger'
  ) THEN
    CREATE INDEX idx_events_ledger ON events(ledger);
  END IF;
END
$$;

-- Idempotent constraint addition
DO $$
BEGIN
  ALTER TABLE events ADD CONSTRAINT events_ledger_positive CHECK (ledger > 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END
$$;

-- Idempotent column addition
DO $$
BEGIN
  ALTER TABLE events ADD COLUMN IF NOT EXISTS processed BOOLEAN DEFAULT FALSE;
EXCEPTION
  WHEN duplicate_column THEN NULL;
END
$$;

-- Idempotent function creation
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
```

#### 4. Schema Version Tracking

**Track applied migrations:**
```sql
-- Add to schema.sql

CREATE TABLE IF NOT EXISTS schema_version (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  checksum TEXT NOT NULL
);

-- Record current schema version
INSERT INTO schema_version (version, checksum)
VALUES (
  'v1.5.0',
  md5(pg_read_file('schema.sql'))
)
ON CONFLICT (version) DO NOTHING;
```

### Files to Create/Modify

1. **`scripts/schema-upgrade-check.sh`** (new)
   - Test idempotency and convergence
   - Verify fixture data survival

2. **`.github/workflows/ci.yml`** (modify)
   - Add schema test job
   - Run on every PR

3. **`schema.sql`** (modify)
   - Ensure all statements are idempotent
   - Add version tracking table

4. **`docs/schema-migrations.md`** (new)
   - Document upgrade testing process
   - Best practices for schema changes

### Testing Strategy

1. **Idempotency**: Apply schema twice, compare pg_dump output
2. **Convergence**: Test every tagged release → current
3. **Data Preservation**: Verify fixtures survive upgrade
4. **Regression Prevention**: Run in CI on every PR

### Success Criteria

- [ ] Schema can be applied twice without errors
- [ ] All historical versions converge to identical final schema
- [ ] Fixture data survives all upgrade paths
- [ ] CI catches non-idempotent changes
- [ ] pg_dump --schema-only outputs are byte-identical
- [ ] Script completes in under 5 minutes

### Rollback Plan

If schema tests reveal issues:
1. Fix idempotency issues in schema.sql
2. Add migration logic for divergent paths
3. Document manual upgrade steps if automation impossible
4. Consider breaking changes for next major version

---

## Issue #404: Detect and quarantine flaky tests automatically

### Overview
Automatically detect flaky tests, track failure rates, and quarantine unreliable tests to prevent false CI failures while maintaining visibility.

### Context
- Test suite includes Postgres, Kubo, and timer-based tests
- Intermittent failures train contributors to re-run CI
- Flaky tests hide real regressions

### Problem Statement
Flaky test behavior undermines CI trust:
1. **False failures** - real PRs blocked by unrelated flakes
2. **Re-run culture** - contributors learn to click "Re-run jobs"
3. **Hidden regressions** - real bugs dismissed as flakes
4. **Unmaintained tests** - flaky tests left broken indefinitely

### Proposed Implementation

#### 1. JUnit Report Generation

**Configure Jest to output JUnit XML:**
```javascript
// jest.config.json

{
  "reporters": [
    "default",
    [
      "jest-junit",
      {
        "outputDirectory": "test-results",
        "outputName": "junit.xml",
        "classNameTemplate": "{classname}",
        "titleTemplate": "{title}",
        "ancestorSeparator": " › ",
        "usePathForSuiteName": true
      }
    ]
  ]
}
```

#### 2. Flaky Test Detection Job

**Scheduled CI job to detect flakes:**
```yaml
# .github/workflows/flaky.yml

name: Flaky Test Detection

on:
  schedule:
    # Run every night at 2 AM UTC
    - cron: '0 2 * * *'
  workflow_dispatch: # Allow manual trigger

jobs:
  detect-flaky-tests:
    runs-on: ubuntu-latest
    
    services:
      postgres:
        image: postgres:15
        env:
          POSTGRES_PASSWORD: postgres
        options: >-
          --health-cmd pg_isready
          --health-interval 10s
          --health-timeout 5s
          --health-retries 5
      
    steps:
      - uses: actions/checkout@v4
      
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
      
      - name: Install dependencies
        run: npm ci
      
      - name: Run test suite 20 times
        id: test-runs
        run: |
          mkdir -p flaky-results
          
          for i in {1..20}; do
            echo "Run $i/20..."
            npm test -- --json --outputFile=flaky-results/run-$i.json || true
          done
      
      - name: Analyze flaky tests
        id: analyze
        run: node scripts/flaky-report.ts flaky-results/
      
      - name: Upload flaky test results
        uses: actions/upload-artifact@v3
        with:
          name: flaky-test-results
          path: flaky-results/
      
      - name: Create or update flaky test issue
        uses: actions/github-script@v6
        with:
          script: |
            const fs = require('fs');
            const report = fs.readFileSync('flaky-results/report.md', 'utf-8');
            
            // Find existing flaky test issue
            const issues = await github.rest.issues.listForRepo({
              owner: context.repo.owner,
              repo: context.repo.repo,
              labels: ['flaky-tests'],
              state: 'open'
            });
            
            if (issues.data.length > 0) {
              // Update existing issue
              await github.rest.issues.update({
                owner: context.repo.owner,
                repo: context.repo.repo,
                issue_number: issues.data[0].number,
                body: report
              });
            } else {
              // Create new issue
              await github.rest.issues.create({
                owner: context.repo.owner,
                repo: context.repo.repo,
                title: '🔄 Flaky Test Report',
                body: report,
                labels: ['flaky-tests', 'testing']
              });
            }
```

#### 3. Flaky Test Analysis Script

**Analyze test results and generate report:**
```typescript
// scripts/flaky-report.ts

import { readFileSync, writeFileSync, readdirSync } from 'fs';
import { join } from 'path';

interface TestResult {
  name: string;
  status: 'passed' | 'failed';
  duration: number;
  failureMessage?: string;
}

interface TestRun {
  tests: TestResult[];
}

interface FlakyTest {
  name: string;
  totalRuns: number;
  failures: number;
  failureRate: number;
  failureMessages: string[];
}

function analyzeFlakiness(resultsDir: string): FlakyTest[] {
  const files = readdirSync(resultsDir).filter(f => f.startsWith('run-'));
  
  const testStats = new Map<string, {
    runs: number;
    failures: number;
    messages: Set<string>;
  }>();
  
  // Aggregate test results
  files.forEach(file => {
    const content = readFileSync(join(resultsDir, file), 'utf-8');
    const run: TestRun = JSON.parse(content);
    
    run.tests.forEach(test => {
      const stats = testStats.get(test.name) || {
        runs: 0,
        failures: 0,
        messages: new Set()
      };
      
      stats.runs++;
      if (test.status === 'failed') {
        stats.failures++;
        if (test.failureMessage) {
          stats.messages.add(test.failureMessage);
        }
      }
      
      testStats.set(test.name, stats);
    });
  });
  
  // Calculate flakiness
  const flakyTests: FlakyTest[] = [];
  
  testStats.forEach((stats, name) => {
    // A test is flaky if it fails sometimes but not always
    const failureRate = stats.failures / stats.runs;
    
    if (failureRate > 0 && failureRate < 1) {
      flakyTests.push({
        name,
        totalRuns: stats.runs,
        failures: stats.failures,
        failureRate,
        failureMessages: Array.from(stats.messages)
      });
    }
  });
  
  // Sort by failure rate descending
  flakyTests.sort((a, b) => b.failureRate - a.failureRate);
  
  return flakyTests;
}

function generateReport(flakyTests: FlakyTest[]): string {
  let report = '# 🔄 Flaky Test Report\n\n';
  report += `**Last updated**: ${new Date().toISOString()}\n\n`;
  
  if (flakyTests.length === 0) {
    report += '✅ **No flaky tests detected!** All tests passed consistently.\n';
    return report;
  }
  
  report += `⚠️ **${flakyTests.length} flaky tests detected**\n\n`;
  report += 'Tests that fail intermittently:\n\n';
  
  flakyTests.forEach((test, index) => {
    const percentage = (test.failureRate * 100).toFixed(1);
    report += `### ${index + 1}. ${test.name}\n\n`;
    report += `- **Failure rate**: ${percentage}% (${test.failures}/${test.totalRuns} runs)\n`;
    report += `- **Failure messages**:\n`;
    test.failureMessages.forEach(msg => {
      const truncated = msg.length > 200 ? msg.substring(0, 200) + '...' : msg;
      report += `  - \`${truncated}\`\n`;
    });
    report += '\n';
  });
  
  report += '---\n\n';
  report += '## Action Items\n\n';
  report += '1. Add flaky tests to `quarantine.json` with expiry dates\n';
  report += '2. Investigate root causes (timing, external dependencies, state pollution)\n';
  report += '3. Fix or remove tests that remain flaky past expiry\n';
  
  return report;
}

// Main execution
const resultsDir = process.argv[2];
if (!resultsDir) {
  console.error('Usage: node flaky-report.ts <results-directory>');
  process.exit(1);
}

const flakyTests = analyzeFlakiness(resultsDir);
const report = generateReport(flakyTests);

// Write report
writeFileSync(join(resultsDir, 'report.md'), report);
console.log(report);

// Exit with failure if flaky tests found
process.exit(flakyTests.length > 0 ? 1 : 0);
```

#### 4. Quarantine Configuration

**quarantine.json for known flaky tests:**
```json
{
  "$schema": "./quarantine.schema.json",
  "tests": [
    {
      "name": "SSE connection handles slow clients",
      "reason": "Timer-based test fails under heavy CI load",
      "addedAt": "2024-01-15T10:30:00Z",
      "expiresAt": "2024-02-15T10:30:00Z",
      "assignee": "@backend-team"
    },
    {
      "name": "Kubo pinning completes within timeout",
      "reason": "External Kubo dependency unreliable in CI",
      "addedAt": "2024-01-10T14:00:00Z",
      "expiresAt": "2024-02-10T14:00:00Z",
      "assignee": "@storage-team"
    }
  ]
}
```

#### 5. Quarantine Jest Plugin

**Custom Jest reporter to handle quarantine:**
```typescript
// jest-quarantine-reporter.ts

import { Reporter, Test, TestResult } from '@jest/reporters';
import { readFileSync } from 'fs';

interface QuarantineEntry {
  name: string;
  reason: string;
  expiresAt: string;
  assignee: string;
}

interface QuarantineConfig {
  tests: QuarantineEntry[];
}

class QuarantineReporter implements Reporter {
  private quarantine: Map<string, QuarantineEntry>;
  
  constructor() {
    // Load quarantine.json
    try {
      const config: QuarantineConfig = JSON.parse(
        readFileSync('quarantine.json', 'utf-8')
      );
      
      this.quarantine = new Map(
        config.tests.map(entry => [entry.name, entry])
      );
      
      // Check for expired entries
      const now = new Date();
      config.tests.forEach(entry => {
        const expiry = new Date(entry.expiresAt);
        if (expiry < now) {
          console.error(
            `❌ Quarantine entry expired: "${entry.name}" ` +
            `(expired ${expiry.toISOString()}, assignee: ${entry.assignee})`
          );
          process.exitCode = 1;
        }
      });
      
    } catch (error) {
      this.quarantine = new Map();
    }
  }
  
  onTestResult(test: Test, testResult: TestResult): void {
    testResult.testResults.forEach(result => {
      const fullName = result.fullName;
      
      if (result.status === 'failed' && this.quarantine.has(fullName)) {
        const entry = this.quarantine.get(fullName)!;
        
        console.log(
          `⚠️  Quarantined test failed: "${fullName}"\n` +
          `   Reason: ${entry.reason}\n` +
          `   Expires: ${entry.expiresAt}\n` +
          `   Assignee: ${entry.assignee}`
        );
        
        // Mark as passed to not fail the build
        result.status = 'passed';
      }
    });
  }
}

export default QuarantineReporter;
```

**Add to jest.config.json:**
```json
{
  "reporters": [
    "default",
    "./jest-quarantine-reporter.ts"
  ]
}
```

#### 6. CI Integration

**Check for expired quarantine entries:**
```yaml
# .github/workflows/ci.yml

- name: Check quarantine expiry
  run: |
    node -e "
    const config = require('./quarantine.json');
    const now = new Date();
    let expired = false;
    
    config.tests.forEach(entry => {
      const expiry = new Date(entry.expiresAt);
      if (expiry < now) {
        console.error('Expired quarantine:', entry.name);
        expired = true;
      }
    });
    
    if (expired) process.exit(1);
    "
```

### Files to Create/Modify

1. **`.github/workflows/flaky.yml`** (new)
   - Scheduled flaky test detection job
   - Create/update GitHub issue with results

2. **`scripts/flaky-report.ts`** (new)
   - Analyze test results for flakiness
   - Generate markdown report

3. **`quarantine.json`** (new)
   - List of quarantined tests with expiry dates

4. **`jest-quarantine-reporter.ts`** (new)
   - Custom Jest reporter for quarantine handling

5. **`jest.config.json`** (modify)
   - Add JUnit reporter
   - Add quarantine reporter

6. **`.github/workflows/ci.yml`** (modify)
   - Upload JUnit reports
   - Check quarantine expiry

### Testing Strategy

1. **Scheduled Runs**: Nightly job runs suite 20 times
2. **Failure Rate Calculation**: Track per-test failure rates
3. **Automatic Reporting**: Create/update GitHub issue
4. **Quarantine Management**: Tests run but don't fail build
5. **Expiry Enforcement**: CI fails when quarantine entries expire

### Success Criteria

- [ ] JUnit reports generated on every CI run
- [ ] Nightly job detects flaky tests automatically
- [ ] GitHub issue updated with flaky test report
- [ ] Quarantined tests run but don't fail build
- [ ] CI fails when quarantine entries expire
- [ ] Flaky test report includes failure rates and messages

### Rollback Plan

If quarantine system causes issues:
1. Disable quarantine reporter temporarily
2. Remove expired entries from quarantine.json
3. Adjust failure rate threshold for detection
4. Use quarantine only for known external dependency issues

---

## Summary

These four testing quality issues establish comprehensive quality gates for the Indexer-Backend:

1. **Issue #401**: Golden-file snapshot tests for API response shapes
2. **Issue #402**: Reusable test data builders for events, rows, and requests
3. **Issue #403**: Prove schema.sql idempotency and convergence
4. **Issue #404**: Detect and quarantine flaky tests automatically

Each issue includes:
- Detailed implementation guidance
- Complete code examples
- Testing strategies
- Success criteria
- Rollback plans

All tests integrate into CI to maintain high code quality and prevent regressions.
