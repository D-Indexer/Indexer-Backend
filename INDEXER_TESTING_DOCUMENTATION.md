# Indexer-Backend Testing Issues Documentation

This document provides comprehensive implementation guidance for testing infrastructure improvements in the Indexer-Backend project.

---

## Issue #408: Test SSE and changes-feed delivery under slow and reconnecting clients

### Overview
Server-Sent Events (SSE) and changes-feed endpoints must handle real-world client conditions: slow mobile connections, reconnections, and Last-Event-ID recovery without data loss or duplication.

### Context
- `stream.routes.ts` serves SSE streams
- `changes.routes.ts` provides incremental feed
- Real clients reconnect using `Last-Event-ID` header
- Mobile clients read slowly and may have unstable connections

### Problem Statement
Classic SSE failure modes under production conditions:
1. **Missed events on reconnect** - gaps in event sequence after client disconnects and reconnects
2. **Duplicated events** - same event delivered multiple times after reconnection
3. **Unbounded server buffering** - memory exhaustion when slow clients never drain their buffers
4. **Connection limit violations** - per-IP connection limits not enforced

### Proposed Implementation

#### 1. Reconnection Tests with Last-Event-ID

**Test: No gaps on reconnection**
```typescript
// src/__tests__/sse-reconnection.test.ts

describe('SSE Reconnection Behavior', () => {
  it('should deliver all events without gaps after reconnection', async () => {
    const eventLog: string[] = [];
    
    // Phase 1: Initial connection receives events 1-5
    const firstConnection = await fetch('/stream', {
      headers: { 'Accept': 'text/event-stream' }
    });
    
    const reader1 = firstConnection.body.getReader();
    for (let i = 0; i < 5; i++) {
      const { value } = await reader1.read();
      const event = parseSSE(value);
      eventLog.push(event.id);
      expect(event.id).toBe(String(i + 1));
    }
    
    // Simulate disconnect
    await reader1.cancel();
    await firstConnection.body.cancel();
    
    // Phase 2: Reconnect with Last-Event-ID=5
    const secondConnection = await fetch('/stream', {
      headers: { 
        'Accept': 'text/event-stream',
        'Last-Event-ID': '5'
      }
    });
    
    const reader2 = secondConnection.body.getReader();
    for (let i = 0; i < 5; i++) {
      const { value } = await reader2.read();
      const event = parseSSE(value);
      eventLog.push(event.id);
      expect(event.id).toBe(String(i + 6)); // Should continue from 6
    }
    
    // Verify no gaps in sequence
    const gaps = findGaps(eventLog);
    expect(gaps).toEqual([]);
  });
});
```

**Test: No duplicates on reconnection**
```typescript
it('should not deliver duplicate events after reconnection', async () => {
  const eventIds = new Set<string>();
  
  // Initial connection
  const conn1 = await fetch('/stream', {
    headers: { 'Accept': 'text/event-stream' }
  });
  
  const reader1 = conn1.body.getReader();
  for (let i = 0; i < 5; i++) {
    const { value } = await reader1.read();
    const event = parseSSE(value);
    eventIds.add(event.id);
  }
  
  const lastId = Array.from(eventIds).pop();
  await reader1.cancel();
  
  // Reconnect
  const conn2 = await fetch('/stream', {
    headers: { 
      'Accept': 'text/event-stream',
      'Last-Event-ID': lastId
    }
  });
  
  const reader2 = conn2.body.getReader();
  for (let i = 0; i < 5; i++) {
    const { value } = await reader2.read();
    const event = parseSSE(value);
    
    // Assert no duplicates
    expect(eventIds.has(event.id)).toBe(false);
    eventIds.add(event.id);
  }
});
```

#### 2. Slow Reader Tests

**Test: Server caps buffer and disconnects slow clients**
```typescript
describe('Slow Reader Behavior', () => {
  it('should cap per-connection buffer and disconnect slow clients', async () => {
    // Configure a small buffer limit for testing
    const MAX_BUFFER_SIZE = 10;
    
    const conn = await fetch('/stream', {
      headers: { 'Accept': 'text/event-stream' }
    });
    
    const reader = conn.body.getReader();
    
    // Read first event but then stop draining
    const { value: firstEvent } = await reader.read();
    const event = parseSSE(firstEvent);
    const lastId = event.id;
    
    // Trigger server to send many events while client doesn't read
    await triggerManyEvents(50); // Send 50 events
    
    // Wait for server to detect slow client
    await sleep(5000);
    
    // Attempt to read - connection should be closed by server
    const { done, value } = await reader.read();
    
    if (!done && value) {
      // If still connected, should get a disconnect event with resumable ID
      const disconnectEvent = parseSSE(value);
      expect(disconnectEvent.event).toBe('disconnect');
      expect(disconnectEvent.data).toContain('buffer_full');
      expect(disconnectEvent.id).toBeTruthy(); // Must provide resumable ID
    }
    
    // Verify can reconnect with Last-Event-ID
    const reconnConn = await fetch('/stream', {
      headers: { 
        'Accept': 'text/event-stream',
        'Last-Event-ID': lastId
      }
    });
    
    expect(reconnConn.ok).toBe(true);
  });
});
```

**Implementation guidance for server buffer capping:**
```typescript
// In stream.routes.ts or SSE handler

class SSEConnection {
  private buffer: Array<{ id: string; data: string }> = [];
  private maxBufferSize: number;
  private lastSentId: string | null = null;
  
  constructor(maxBufferSize: number = 100) {
    this.maxBufferSize = maxBufferSize;
  }
  
  async send(event: { id: string; data: string }): Promise<boolean> {
    if (this.buffer.length >= this.maxBufferSize) {
      // Buffer full - disconnect client with resumable ID
      await this.sendDisconnect(this.lastSentId);
      return false;
    }
    
    this.buffer.push(event);
    this.lastSentId = event.id;
    
    // Try to flush
    return await this.flush();
  }
  
  private async sendDisconnect(resumableId: string | null): Promise<void> {
    const disconnectEvent = `event: disconnect\nid: ${resumableId}\ndata: ${JSON.stringify({ reason: 'buffer_full', resumable: true })}\n\n`;
    await this.write(disconnectEvent);
    this.close();
  }
}
```

#### 3. Connection Limit Tests

**Test: Per-IP connection limits**
```typescript
describe('Connection Limits', () => {
  it('should enforce STREAM_MAX_CONNECTIONS_PER_IP', async () => {
    const STREAM_MAX_CONNECTIONS_PER_IP = 3;
    const clientIP = '192.168.1.100';
    
    // Open connections up to the limit
    const connections: Response[] = [];
    for (let i = 0; i < STREAM_MAX_CONNECTIONS_PER_IP; i++) {
      const conn = await fetch('/stream', {
        headers: { 
          'Accept': 'text/event-stream',
          'X-Forwarded-For': clientIP // Simulate same IP
        }
      });
      expect(conn.ok).toBe(true);
      connections.push(conn);
    }
    
    // Next connection should be rejected
    const rejectedConn = await fetch('/stream', {
      headers: { 
        'Accept': 'text/event-stream',
        'X-Forwarded-For': clientIP
      }
    });
    
    expect(rejectedConn.status).toBe(429); // Too Many Requests
    const error = await rejectedConn.json();
    expect(error.message).toContain('connection limit');
    
    // Clean up
    connections.forEach(c => c.body?.cancel());
  });
  
  it('should allow connections after others close', async () => {
    const clientIP = '192.168.1.101';
    
    // Open and close connections
    const conn1 = await fetch('/stream', {
      headers: { 
        'Accept': 'text/event-stream',
        'X-Forwarded-For': clientIP
      }
    });
    await conn1.body?.cancel();
    
    // Should be able to reconnect
    const conn2 = await fetch('/stream', {
      headers: { 
        'Accept': 'text/event-stream',
        'X-Forwarded-For': clientIP
      }
    });
    expect(conn2.ok).toBe(true);
  });
});
```

#### 4. Heartbeat Tests

**Test: Server sends heartbeat comments**
```typescript
describe('Heartbeat Behavior', () => {
  it('should send heartbeat comments to keep connection alive', async () => {
    const HEARTBEAT_INTERVAL = 15000; // 15 seconds
    
    const conn = await fetch('/stream', {
      headers: { 'Accept': 'text/event-stream' }
    });
    
    const reader = conn.body.getReader();
    const decoder = new TextDecoder();
    
    let receivedHeartbeat = false;
    const startTime = Date.now();
    
    // Read until we get a heartbeat or timeout
    while (Date.now() - startTime < 20000) {
      const { value } = await reader.read();
      const chunk = decoder.decode(value);
      
      if (chunk.startsWith(':')) { // SSE comment format
        receivedHeartbeat = true;
        break;
      }
    }
    
    expect(receivedHeartbeat).toBe(true);
    await reader.cancel();
  });
});
```

#### 5. Changes-Feed Tests

**Test: Changes feed reconnection**
```typescript
describe('Changes Feed Reconnection', () => {
  it('should resume from cursor on reconnection', async () => {
    // Initial request
    const response1 = await fetch('/changes?since=0');
    const data1 = await response1.json();
    
    expect(data1.changes.length).toBeGreaterThan(0);
    const lastCursor = data1.last_cursor;
    
    // Reconnect with cursor
    const response2 = await fetch(`/changes?since=${lastCursor}`);
    const data2 = await response2.json();
    
    // Should not contain any changes from first batch
    const ids1 = data1.changes.map((c: any) => c.id);
    const ids2 = data2.changes.map((c: any) => c.id);
    
    const intersection = ids1.filter((id: string) => ids2.includes(id));
    expect(intersection).toEqual([]);
  });
});
```

### Files to Modify/Create

1. **`src/__tests__/sse-reconnection.test.ts`** (new)
   - Reconnection tests with Last-Event-ID
   - Duplicate detection tests

2. **`src/__tests__/sse-slow-reader.test.ts`** (new)
   - Buffer cap tests
   - Slow client disconnect tests

3. **`src/__tests__/sse-connection-limits.test.ts`** (new)
   - Per-IP connection limit enforcement
   - Connection cleanup verification

4. **`src/__tests__/sse-heartbeat.test.ts`** (new)
   - Heartbeat comment delivery tests

5. **`src/__tests__/changes-feed.test.ts`** (new)
   - Changes-feed cursor resumption tests

6. **`src/routes/stream.routes.ts`** (modify)
   - Add buffer size limits per connection
   - Implement connection counting per IP
   - Add disconnect events with resumable IDs

7. **`src/routes/changes.routes.ts`** (modify)
   - Ensure cursor-based resumption without gaps/duplicates

8. **`src/__tests__/helpers/sse-parser.ts`** (new)
   - Utility to parse SSE format
   - Event ID extraction
   - Gap detection helper

### Testing Strategy

1. **Unit Tests**: Individual components (buffer management, connection tracking)
2. **Integration Tests**: Full request/response cycle with real HTTP connections
3. **Load Tests**: Multiple concurrent slow clients to verify memory bounds
4. **Chaos Tests**: Random disconnects during event streams

### Success Criteria

- [ ] All reconnection tests pass with no gaps in event sequences
- [ ] No duplicate events detected across reconnections
- [ ] Server disconnects slow clients before memory exhaustion
- [ ] Connection limits enforced per IP address
- [ ] Heartbeat comments sent at configured intervals
- [ ] Changes-feed cursor resumption works without data loss
- [ ] Test suite runs in CI and catches regressions

### Rollback Plan

If SSE changes cause issues:
1. Revert buffer limit enforcement (allow unbounded for stability)
2. Remove connection-per-IP limits temporarily
3. Keep existing SSE implementation while tests are refined
4. Monitor production logs for missed/duplicate events

---

## Issue #407: Contract-to-backend integration with events produced by real contract WASM

### Overview
Ensure the backend decoder stays synchronized with the smart contract's event schema by testing against real contract WASM output in CI.

### Context
- Contract event shapes can change independently in the Indexer-Contract repo
- Current fixtures are hand-encoded or captured from testnet
- Schema mismatches are discovered only after deployment

### Problem Statement
A contract change that renames a topic, changes field types, or adds/removes event data breaks the backend decoder silently. This is discovered in production when events fail to decode.

### Proposed Implementation

#### 1. Contract Build Step in CI

**CI Workflow Addition:**
```yaml
# .github/workflows/contract-integration.yml

name: Contract Integration Tests

on:
  pull_request:
  push:
    branches: [main]
  schedule:
    - cron: '0 0 * * *' # Daily check for contract changes

jobs:
  contract-decoder-integration:
    runs-on: ubuntu-latest
    
    steps:
      - name: Checkout backend
        uses: actions/checkout@v4
        
      - name: Read pinned contract version
        id: contract-version
        run: |
          VERSION=$(cat contract.lock | jq -r '.version')
          echo "version=$VERSION" >> $GITHUB_OUTPUT
          
      - name: Checkout contract repo
        uses: actions/checkout@v4
        with:
          repository: D-Indexer/Indexer-Contract
          ref: ${{ steps.contract-version.outputs.version }}
          path: contract
          
      - name: Setup Rust
        uses: actions-rs/toolchain@v1
        with:
          toolchain: stable
          target: wasm32-unknown-unknown
          
      - name: Build contract WASM
        working-directory: contract
        run: |
          cargo build --target wasm32-unknown-unknown --release
          
      - name: Run contract tests in snapshot mode
        working-directory: contract
        run: |
          cargo test -- --nocapture > ../contract-events.log
          
      - name: Extract emitted events as XDR
        run: |
          node scripts/extract-events-from-log.js contract-events.log > contract-events.xdr
          
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
          
      - name: Install dependencies
        run: npm ci
        
      - name: Run decoder against contract events
        run: |
          npm run test:contract-integration
          
      - name: Check for event shape mismatches
        if: failure()
        run: |
          cat contract-event-diff.txt
          echo "::error::Contract event schema has changed. Update decoder or contract.lock version."
```

#### 2. Contract Lock File

**`contract.lock`** (new file in repo root):
```json
{
  "version": "v1.2.3",
  "commit": "abc123def456",
  "locked_at": "2024-01-15T10:30:00Z",
  "events": [
    {
      "name": "TransferEvent",
      "topics_hash": "sha256:...",
      "data_hash": "sha256:..."
    },
    {
      "name": "MintEvent",
      "topics_hash": "sha256:...",
      "data_hash": "sha256:..."
    }
  ]
}
```

#### 3. Event Extraction Script

**`scripts/extract-events-from-log.js`** (new):
```javascript
const fs = require('fs');
const path = require('path');

/**
 * Extracts Stellar events from contract test logs and converts to XDR
 */
function extractEventsFromLog(logFile) {
  const content = fs.readFileSync(logFile, 'utf-8');
  
  // Look for event emission patterns in test output
  const eventPattern = /Event emitted: topic=(\S+) data=(\S+)/g;
  const events = [];
  
  let match;
  while ((match = eventPattern.exec(content)) !== null) {
    events.push({
      topic: match[1],
      data: match[2],
      xdr: encodeToXDR(match[1], match[2])
    });
  }
  
  return events;
}

function encodeToXDR(topic, data) {
  // Convert event to XDR format expected by backend decoder
  // This should match the actual Stellar XDR encoding
  return Buffer.from(JSON.stringify({ topic, data })).toString('base64');
}

const logFile = process.argv[2];
const events = extractEventsFromLog(logFile);

console.log(JSON.stringify(events, null, 2));
```

#### 4. Integration Test

**`src/__tests__/contract-integration.test.ts`** (new):
```typescript
import { readFileSync } from 'fs';
import { decode } from '../decoder/event-decoder';
import { ContractEvent } from '../types';

describe('Contract-Backend Integration', () => {
  let contractEvents: Array<{ xdr: string; expected: ContractEvent }>;
  
  beforeAll(() => {
    // Load events extracted from contract WASM
    const eventsFile = readFileSync('contract-events.xdr', 'utf-8');
    contractEvents = JSON.parse(eventsFile);
  });
  
  it('should decode all contract events without errors', () => {
    const errors: string[] = [];
    
    contractEvents.forEach((event, index) => {
      try {
        const decoded = decode(event.xdr);
        
        // Verify decoded structure matches expected
        expect(decoded).toMatchObject(event.expected);
      } catch (error) {
        errors.push(`Event ${index}: ${error.message}`);
      }
    });
    
    if (errors.length > 0) {
      // Write detailed diff for CI output
      fs.writeFileSync('contract-event-diff.txt', errors.join('\n'));
      
      throw new Error(
        `Failed to decode ${errors.length}/${contractEvents.length} contract events. ` +
        `See contract-event-diff.txt for details.`
      );
    }
  });
  
  it('should handle all known event types from contract', () => {
    const eventTypes = new Set(contractEvents.map(e => e.expected.type));
    const supportedTypes = new Set(['Transfer', 'Mint', 'Burn', 'Approval']);
    
    eventTypes.forEach(type => {
      expect(supportedTypes.has(type)).toBe(true);
    });
  });
  
  it('should detect event shape changes', () => {
    // Load pinned event shapes from contract.lock
    const contractLock = JSON.parse(readFileSync('contract.lock', 'utf-8'));
    
    contractEvents.forEach((event) => {
      const decoded = decode(event.xdr);
      const lockedEvent = contractLock.events.find(
        (e: any) => e.name === decoded.type
      );
      
      if (lockedEvent) {
        // Compute hash of decoded event structure
        const currentHash = hashEventShape(decoded);
        
        expect(currentHash).toBe(lockedEvent.topics_hash);
      }
    });
  });
});

function hashEventShape(event: ContractEvent): string {
  // Hash the structure (field names and types) not values
  const shape = {
    type: event.type,
    fields: Object.keys(event.data).sort(),
    fieldTypes: Object.entries(event.data).map(([k, v]) => typeof v)
  };
  
  return crypto.createHash('sha256')
    .update(JSON.stringify(shape))
    .digest('hex');
}
```

#### 5. Renovate Configuration

**`.github/renovate.json`** (add to existing config):
```json
{
  "extends": ["config:base"],
  "regexManagers": [
    {
      "fileMatch": ["^contract\\.lock$"],
      "matchStrings": [
        "\"version\":\\s*\"(?<currentValue>.*?)\""
      ],
      "datasourceTemplate": "github-releases",
      "depNameTemplate": "D-Indexer/Indexer-Contract",
      "versioningTemplate": "semver"
    }
  ],
  "packageRules": [
    {
      "matchFiles": ["contract.lock"],
      "groupName": "Contract version",
      "schedule": ["before 3am on Monday"],
      "automerge": false,
      "platformAutomerge": false,
      "requiredStatusChecks": ["contract-decoder-integration"]
    }
  ]
}
```

### Files to Create/Modify

1. **`contract.lock`** (new)
   - Pin contract version and event shape hashes

2. **`.github/workflows/contract-integration.yml`** (new)
   - Build contract WASM in CI
   - Extract events from contract tests
   - Run decoder integration tests

3. **`scripts/extract-events-from-log.js`** (new)
   - Parse contract test output
   - Convert events to XDR

4. **`src/__tests__/contract-integration.test.ts`** (new)
   - Decode contract events
   - Detect shape mismatches
   - Generate readable diffs

5. **`.github/renovate.json`** (modify)
   - Add contract version bump automation
   - Require integration tests to pass

6. **`package.json`** (modify)
   - Add `test:contract-integration` script

### Testing Strategy

1. **Daily CI Runs**: Catch contract changes early
2. **PR Checks**: Block PRs if decoder doesn't match contract
3. **Renovate PRs**: Automated contract version bumps with test requirement
4. **Local Testing**: `npm run test:contract-integration` for developers

### Success Criteria

- [ ] CI builds contract WASM successfully
- [ ] Contract events extracted as XDR
- [ ] Decoder handles all contract events without errors
- [ ] Event shape changes detected and fail CI
- [ ] Renovate proposes contract version bumps
- [ ] Integration tests block incompatible changes

### Rollback Plan

If contract integration breaks:
1. Revert `contract.lock` to previous version
2. Skip contract integration tests temporarily (`skip: true` in CI)
3. Fix decoder to match new contract schema
4. Re-enable integration tests

---

## Issue #406: Kill-and-restart crash tests at every await point in the page transaction

### Overview
Ensure crash safety guarantees hold at every suspension point in the page processing transaction by systematically testing forced crashes and restarts.

### Context
- Backend guarantees no partial writes survive a crash
- Current testing injects failures at a few specific points
- Exactly-once delivery to downstream systems depends on atomic cursor/outbox updates

### Problem Statement
Untested crash points (after outbox insert but before cursor write, during NOTIFY, etc.) could violate exactly-once semantics. We need comprehensive coverage of every `await` point in the critical transaction.

### Proposed Implementation

#### 1. Checkpoint Instrumentation

**Test-only checkpoint hooks:**
```typescript
// src/indexer/checkpoints.ts

export type CheckpointName = 
  | 'before_tx_start'
  | 'after_page_fetch'
  | 'after_decode'
  | 'after_handler_start'
  | 'after_outbox_insert'
  | 'before_cursor_update'
  | 'after_cursor_update'
  | 'before_notify'
  | 'after_notify'
  | 'before_tx_commit'
  | 'after_tx_commit';

class CheckpointManager {
  private hooks: Map<CheckpointName, () => void> = new Map();
  
  register(name: CheckpointName, hook: () => void): void {
    if (process.env.NODE_ENV === 'test') {
      this.hooks.set(name, hook);
    }
  }
  
  async trigger(name: CheckpointName): Promise<void> {
    if (process.env.NODE_ENV === 'test') {
      const hook = this.hooks.get(name);
      if (hook) {
        hook();
      }
    }
  }
  
  clear(): void {
    this.hooks.clear();
  }
}

export const checkpoints = new CheckpointManager();
```

**Instrument processPage:**
```typescript
// src/indexer/stellar.ts

import { checkpoints, CheckpointName } from './checkpoints';

async function processPage(cursor: string): Promise<void> {
  await checkpoints.trigger('before_tx_start');
  
  const tx = await db.transaction();
  
  try {
    await checkpoints.trigger('after_page_fetch');
    
    // Fetch page from Stellar
    const page = await stellar.getPage(cursor);
    
    await checkpoints.trigger('after_decode');
    
    // Decode events
    const events = page.records.map(r => decode(r.envelope_xdr));
    
    await checkpoints.trigger('after_handler_start');
    
    // Apply handlers
    for (const event of events) {
      await handleEvent(event, tx);
    }
    
    await checkpoints.trigger('after_outbox_insert');
    
    // Insert into outbox for downstream
    await tx.insert('outbox', { 
      events, 
      sequence: page.sequence 
    });
    
    await checkpoints.trigger('before_cursor_update');
    
    // Update cursor
    await tx.update('indexer_cursor', { 
      value: page.cursor 
    });
    
    await checkpoints.trigger('after_cursor_update');
    await checkpoints.trigger('before_notify');
    
    // Notify downstream listeners
    await tx.query('NOTIFY indexer_update');
    
    await checkpoints.trigger('after_notify');
    await checkpoints.trigger('before_tx_commit');
    
    // Commit transaction
    await tx.commit();
    
    await checkpoints.trigger('after_tx_commit');
    
  } catch (error) {
    await tx.rollback();
    throw error;
  }
}
```

#### 2. Crash Test Implementation

**`src/__tests__/crash.test.ts`** (new):
```typescript
import { spawn, ChildProcess } from 'child_process';
import { checkpoints, CheckpointName } from '../indexer/checkpoints';
import { db } from '../db';

const ALL_CHECKPOINTS: CheckpointName[] = [
  'before_tx_start',
  'after_page_fetch',
  'after_decode',
  'after_handler_start',
  'after_outbox_insert',
  'before_cursor_update',
  'after_cursor_update',
  'before_notify',
  'after_notify',
  'before_tx_commit',
  'after_tx_commit'
];

describe('Crash Safety at Every Checkpoint', () => {
  let cleanRunSnapshot: DatabaseSnapshot;
  
  beforeAll(async () => {
    // Run clean indexer and capture final state
    cleanRunSnapshot = await runCleanIndexer();
  });
  
  afterEach(async () => {
    // Reset database between tests
    await resetDatabase();
  });
  
  // Generate a test for each checkpoint
  ALL_CHECKPOINTS.forEach((checkpoint) => {
    it(`should maintain consistency after crash at ${checkpoint}`, async () => {
      // Run indexer that will crash at this checkpoint
      await runIndexerWithCrashAt(checkpoint);
      
      // Restart indexer without crash injection
      await runIndexer();
      
      // Compare final state to clean run
      const crashRecoverySnapshot = await captureSnapshot();
      
      // Assert database state matches clean run
      expect(crashRecoverySnapshot.cursor).toBe(cleanRunSnapshot.cursor);
      expect(crashRecoverySnapshot.outbox).toEqual(cleanRunSnapshot.outbox);
      expect(crashRecoverySnapshot.readModels).toEqual(cleanRunSnapshot.readModels);
      
      // Verify no duplicate entries
      const duplicates = findDuplicates(crashRecoverySnapshot.outbox);
      expect(duplicates).toEqual([]);
      
      // Verify no partial writes
      const orphans = findOrphans(crashRecoverySnapshot);
      expect(orphans).toEqual([]);
    });
  });
});

interface DatabaseSnapshot {
  cursor: string;
  outbox: Array<{ id: string; sequence: number; events: any[] }>;
  readModels: Record<string, any>;
}

async function runCleanIndexer(): Promise<DatabaseSnapshot> {
  // Run indexer without any crash injection
  const child = spawn('node', ['dist/indexer/stellar.js'], {
    env: { 
      ...process.env,
      NODE_ENV: 'test',
      CASSETTE_MODE: 'replay' // Use recorded Stellar API responses
    }
  });
  
  return new Promise((resolve, reject) => {
    child.on('exit', async (code) => {
      if (code === 0) {
        const snapshot = await captureSnapshot();
        resolve(snapshot);
      } else {
        reject(new Error(`Clean indexer exited with code ${code}`));
      }
    });
    
    // Timeout after 30 seconds
    setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Clean indexer timeout'));
    }, 30000);
  });
}

async function runIndexerWithCrashAt(checkpoint: CheckpointName): Promise<void> {
  const child = spawn('node', ['dist/indexer/stellar.js'], {
    env: { 
      ...process.env,
      NODE_ENV: 'test',
      CRASH_AT_CHECKPOINT: checkpoint,
      CASSETTE_MODE: 'replay'
    }
  });
  
  return new Promise((resolve) => {
    child.on('exit', (code) => {
      // Expect exit code 137 (SIGKILL)
      expect(code).toBe(137);
      resolve();
    });
    
    // Force kill after 30 seconds if checkpoint never reached
    setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 30000);
  });
}

async function runIndexer(): Promise<void> {
  const child = spawn('node', ['dist/indexer/stellar.js'], {
    env: { 
      ...process.env,
      NODE_ENV: 'test',
      CASSETTE_MODE: 'replay'
    }
  });
  
  return new Promise((resolve, reject) => {
    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Indexer exited with code ${code}`));
      }
    });
    
    setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Indexer timeout'));
    }, 30000);
  });
}

async function captureSnapshot(): Promise<DatabaseSnapshot> {
  const cursor = await db.query('SELECT value FROM indexer_cursor LIMIT 1');
  const outbox = await db.query('SELECT * FROM outbox ORDER BY sequence');
  const readModels = await db.query('SELECT * FROM events ORDER BY id');
  
  return {
    cursor: cursor.rows[0]?.value || '',
    outbox: outbox.rows,
    readModels: readModels.rows.reduce((acc, row) => {
      acc[row.id] = row;
      return acc;
    }, {} as Record<string, any>)
  };
}

async function resetDatabase(): Promise<void> {
  await db.query('TRUNCATE indexer_cursor, outbox, events CASCADE');
  await db.query('INSERT INTO indexer_cursor (value) VALUES ($1)', ['initial']);
}

function findDuplicates(outbox: any[]): string[] {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  
  outbox.forEach(entry => {
    if (seen.has(entry.id)) {
      duplicates.push(entry.id);
    }
    seen.add(entry.id);
  });
  
  return duplicates;
}

function findOrphans(snapshot: DatabaseSnapshot): string[] {
  // Look for outbox entries without corresponding read model updates
  const orphans: string[] = [];
  
  snapshot.outbox.forEach(entry => {
    entry.events.forEach((event: any) => {
      if (!snapshot.readModels[event.id]) {
        orphans.push(event.id);
      }
    });
  });
  
  return orphans;
}
```

#### 3. Crash Injection Hook

**Add to stellar.ts:**
```typescript
// src/indexer/stellar.ts

// Register crash hook for testing
if (process.env.NODE_ENV === 'test' && process.env.CRASH_AT_CHECKPOINT) {
  const crashPoint = process.env.CRASH_AT_CHECKPOINT as CheckpointName;
  
  checkpoints.register(crashPoint, () => {
    console.log(`[TEST] Crashing at checkpoint: ${crashPoint}`);
    process.exit(137); // SIGKILL
  });
}
```

#### 4. CI Configuration

**`.github/workflows/crash-tests.yml`** (new):
```yaml
name: Crash Safety Tests

on:
  pull_request:
  push:
    branches: [main]

jobs:
  crash-tests:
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
        
      - name: Build
        run: npm run build
        
      - name: Run crash safety tests
        run: npm test -- crash.test.ts
        env:
          DATABASE_URL: postgresql://postgres:postgres@localhost:5432/test
          
      - name: Upload crash logs
        if: failure()
        uses: actions/upload-artifact@v3
        with:
          name: crash-logs
          path: logs/crash-*.log
```

### Files to Create/Modify

1. **`src/indexer/checkpoints.ts`** (new)
   - Checkpoint registration and triggering
   - Test-only instrumentation

2. **`src/indexer/stellar.ts`** (modify)
   - Add checkpoint triggers at every await point
   - Add crash injection hook for testing

3. **`src/__tests__/crash.test.ts`** (new)
   - Test each checkpoint systematically
   - Compare crash-recovery state to clean run
   - Detect duplicates and orphans

4. **`.github/workflows/crash-tests.yml`** (new)
   - Run crash tests in CI
   - Upload logs on failure

5. **`package.json`** (modify)
   - Add `test:crash` script

### Testing Strategy

1. **Cassette Replay**: Use recorded Stellar API responses for deterministic tests
2. **Child Process Isolation**: Each crash test runs in separate process
3. **State Comparison**: Assert final state matches clean run
4. **Duplicate Detection**: Verify no duplicate outbox entries
5. **Orphan Detection**: Verify no partial writes

### Success Criteria

- [ ] All checkpoints have crash tests
- [ ] Crash-recovery state matches clean run for all checkpoints
- [ ] No duplicate outbox entries after any crash
- [ ] No orphaned read model entries after any crash
- [ ] Tests run in CI and block regressions
- [ ] Tests complete in under 5 minutes

### Rollback Plan

If crash tests reveal issues:
1. Disable failing checkpoint tests temporarily
2. Investigate transaction boundaries in stellar.ts
3. Fix atomicity guarantees (move cursor update inside same tx as outbox)
4. Re-enable tests once fixed

---

## Issue #405: Performance regression gate on hot paths with stored baselines

### Overview
Establish automated performance testing with stored baselines to catch regressions in critical paths before they reach production.

### Context
- Hot paths: page apply, decode, folder lookup, listing serialization
- No automated performance checks currently
- Performance regressions discovered only in production

### Problem Statement
Production performance degradations are expensive to diagnose and rollback. We need CI-enforced performance gates that fail on significant regressions relative to main branch.

### Proposed Implementation

#### 1. Micro-Benchmarks with Tinybench

**Decode benchmark:**
```typescript
// src/__benchmarks__/decode.bench.ts

import { Bench } from 'tinybench';
import { decode } from '../decoder/event-decoder';
import { loadFixtures } from './fixtures';

const bench = new Bench({ time: 1000 }); // 1 second per benchmark

const fixtures = loadFixtures('contract-events-xdr');

bench
  .add('decode Transfer event', () => {
    decode(fixtures.transfer);
  })
  .add('decode Mint event', () => {
    decode(fixtures.mint);
  })
  .add('decode Burn event', () => {
    decode(fixtures.burn);
  })
  .add('decode complex nested event', () => {
    decode(fixtures.nested);
  });

await bench.run();

// Output results in JSON for baseline storage
console.log(JSON.stringify(bench.results, null, 2));
```

**Handler apply benchmark:**
```typescript
// src/__benchmarks__/handler.bench.ts

import { Bench } from 'tinybench';
import { applyHandler } from '../handlers';
import { db } from '../db';
import { loadFixtures } from './fixtures';

const bench = new Bench({ time: 2000 });

const fixtures = loadFixtures('decoded-events');

// Setup database connection pool
beforeAll(async () => {
  await db.connect();
});

bench
  .add('apply Transfer handler', async () => {
    await applyHandler('Transfer', fixtures.transfer, db);
  })
  .add('apply Mint handler', async () => {
    await applyHandler('Mint', fixtures.mint, db);
  })
  .add('batch apply 100 events', async () => {
    await applyHandler('Batch', fixtures.batch100, db);
  });

await bench.run();

console.log(JSON.stringify(bench.results, null, 2));
```

**Serialization benchmark:**
```typescript
// src/__benchmarks__/serialization.bench.ts

import { Bench } from 'tinybench';
import { serializeListing } from '../api/serializers';
import { loadFixtures } from './fixtures';

const bench = new Bench({ time: 1000 });

const fixtures = loadFixtures('listings');

bench
  .add('serialize 10 items', () => {
    serializeListing(fixtures.items10);
  })
  .add('serialize 100 items', () => {
    serializeListing(fixtures.items100);
  })
  .add('serialize 1000 items', () => {
    serializeListing(fixtures.items1000);
  })
  .add('serialize with nested relations', () => {
    serializeListing(fixtures.nested);
  });

await bench.run();

console.log(JSON.stringify(bench.results, null, 2));
```

#### 2. Macro-Benchmarks with Autocannon

**Endpoint load tests:**
```typescript
// src/__benchmarks__/endpoints.bench.ts

import autocannon from 'autocannon';
import { startServer } from '../server';

async function runEndpointBenchmarks() {
  const server = await startServer();
  const baseUrl = `http://localhost:${server.address().port}`;
  
  const results = {
    getEvents: await autocannon({
      url: `${baseUrl}/api/events`,
      connections: 10,
      duration: 10,
      pipelining: 1
    }),
    
    getEventById: await autocannon({
      url: `${baseUrl}/api/events/123`,
      connections: 10,
      duration: 10,
      pipelining: 1
    }),
    
    getListing: await autocannon({
      url: `${baseUrl}/api/list?limit=100`,
      connections: 10,
      duration: 10,
      pipelining: 1
    })
  };
  
  await server.close();
  
  return results;
}

const results = await runEndpointBenchmarks();
console.log(JSON.stringify(results, null, 2));
```

#### 3. Baseline Storage and Comparison

**Store baselines as CI artifacts:**
```yaml
# .github/workflows/performance.yml

name: Performance Tests

on:
  pull_request:
  push:
    branches: [main]

jobs:
  benchmark:
    runs-on: ubuntu-latest
    
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # Need history for baseline comparison
          
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
          
      - name: Install dependencies
        run: npm ci
        
      - name: Download baseline from main
        if: github.event_name == 'pull_request'
        uses: dawidd6/action-download-artifact@v2
        with:
          workflow: performance.yml
          branch: main
          name: performance-baseline
          path: baseline/
        continue-on-error: true
        
      - name: Run micro-benchmarks
        run: npm run bench:micro > results/micro.json
        
      - name: Run macro-benchmarks
        run: npm run bench:macro > results/macro.json
        
      - name: Compare to baseline
        if: github.event_name == 'pull_request'
        run: |
          node scripts/compare-benchmarks.js \
            baseline/ \
            results/ \
            --threshold 15 \
            --noise-allowance 5 \
            > comparison.md
            
      - name: Check for regressions
        if: github.event_name == 'pull_request'
        run: |
          if grep -q "REGRESSION" comparison.md; then
            echo "::error::Performance regression detected"
            cat comparison.md
            exit 1
          fi
          
      - name: Post comparison as PR comment
        if: github.event_name == 'pull_request'
        uses: actions/github-script@v6
        with:
          script: |
            const fs = require('fs');
            const comparison = fs.readFileSync('comparison.md', 'utf-8');
            
            github.rest.issues.createComment({
              issue_number: context.issue.number,
              owner: context.repo.owner,
              repo: context.repo.repo,
              body: comparison
            });
            
      - name: Store baseline
        if: github.ref == 'refs/heads/main'
        uses: actions/upload-artifact@v3
        with:
          name: performance-baseline
          path: results/
          retention-days: 30
```

#### 4. Comparison Script

**`scripts/compare-benchmarks.js`** (new):
```javascript
const fs = require('fs');
const path = require('path');

const THRESHOLD = parseFloat(process.argv[4]) || 15; // % regression threshold
const NOISE = parseFloat(process.argv[6]) || 5; // % noise allowance

function loadResults(dir) {
  const micro = JSON.parse(fs.readFileSync(path.join(dir, 'micro.json'), 'utf-8'));
  const macro = JSON.parse(fs.readFileSync(path.join(dir, 'macro.json'), 'utf-8'));
  return { micro, macro };
}

function compareResults(baseline, current) {
  const comparisons = [];
  
  // Compare micro-benchmarks (ops/sec)
  baseline.micro.forEach((baseTest) => {
    const currTest = current.micro.find(t => t.name === baseTest.name);
    if (!currTest) return;
    
    const baseOps = baseTest.hz;
    const currOps = currTest.hz;
    const change = ((currOps - baseOps) / baseOps) * 100;
    
    // Account for noise allowance
    const significantChange = Math.abs(change) > NOISE;
    const regression = change < -THRESHOLD;
    
    comparisons.push({
      name: baseTest.name,
      type: 'micro',
      baseline: baseOps.toFixed(0),
      current: currOps.toFixed(0),
      change: change.toFixed(2),
      significant: significantChange,
      regression
    });
  });
  
  // Compare macro-benchmarks (req/sec)
  Object.entries(baseline.macro).forEach(([endpoint, baseStat]) => {
    const currStat = current.macro[endpoint];
    if (!currStat) return;
    
    const baseReqSec = baseStat.requests.average;
    const currReqSec = currStat.requests.average;
    const change = ((currReqSec - baseReqSec) / baseReqSec) * 100;
    
    const significantChange = Math.abs(change) > NOISE;
    const regression = change < -THRESHOLD;
    
    comparisons.push({
      name: endpoint,
      type: 'macro',
      baseline: baseReqSec.toFixed(0),
      current: currReqSec.toFixed(0),
      change: change.toFixed(2),
      significant: significantChange,
      regression
    });
  });
  
  return comparisons;
}

function formatMarkdown(comparisons) {
  let md = '# Performance Comparison\n\n';
  
  const hasRegressions = comparisons.some(c => c.regression);
  
  if (hasRegressions) {
    md += '## ⚠️ REGRESSION DETECTED\n\n';
  } else {
    md += '## ✅ No Significant Regressions\n\n';
  }
  
  md += '## Micro-benchmarks (ops/sec)\n\n';
  md += '| Benchmark | Baseline | Current | Change | Status |\n';
  md += '|-----------|----------|---------|--------|--------|\n';
  
  comparisons
    .filter(c => c.type === 'micro')
    .forEach(c => {
      const status = c.regression ? '🔴 REGRESSION' : 
                     c.significant ? (parseFloat(c.change) > 0 ? '🟢 Improvement' : '🟡 Decline') :
                     '⚪ Stable';
      md += `| ${c.name} | ${c.baseline} | ${c.current} | ${c.change}% | ${status} |\n`;
    });
  
  md += '\n## Macro-benchmarks (req/sec)\n\n';
  md += '| Endpoint | Baseline | Current | Change | Status |\n';
  md += '|----------|----------|---------|--------|--------|\n';
  
  comparisons
    .filter(c => c.type === 'macro')
    .forEach(c => {
      const status = c.regression ? '🔴 REGRESSION' : 
                     c.significant ? (parseFloat(c.change) > 0 ? '🟢 Improvement' : '🟡 Decline') :
                     '⚪ Stable';
      md += `| ${c.name} | ${c.baseline} | ${c.current} | ${c.change}% | ${status} |\n`;
    });
  
  md += `\n---\nThreshold: ${THRESHOLD}% | Noise allowance: ${NOISE}%\n`;
  
  return md;
}

const baselineDir = process.argv[2];
const currentDir = process.argv[3];

const baseline = loadResults(baselineDir);
const current = loadResults(currentDir);

const comparisons = compareResults(baseline, current);
const markdown = formatMarkdown(comparisons);

console.log(markdown);
```

### Files to Create/Modify

1. **`src/__benchmarks__/decode.bench.ts`** (new)
   - Decode performance tests

2. **`src/__benchmarks__/handler.bench.ts`** (new)
   - Handler apply performance tests

3. **`src/__benchmarks__/serialization.bench.ts`** (new)
   - Serialization performance tests

4. **`src/__benchmarks__/endpoints.bench.ts`** (new)
   - Autocannon load tests for 3 endpoints

5. **`scripts/compare-benchmarks.js`** (new)
   - Baseline comparison logic
   - Markdown report generation

6. **`.github/workflows/performance.yml`** (new)
   - Run benchmarks in CI
   - Store/retrieve baselines
   - Post comparison as PR comment

7. **`package.json`** (modify)
   - Add `bench:micro` and `bench:macro` scripts
   - Add tinybench and autocannon dependencies

### Testing Strategy

1. **Dedicated Runner**: Use self-hosted runner or GitHub's larger runners for consistent results
2. **Relative Comparisons**: Compare PR vs main within same job to reduce noise
3. **Multiple Runs**: Run benchmarks 3 times and use median
4. **Threshold Tuning**: Start with 15% threshold, adjust based on false positive rate

### Success Criteria

- [ ] All hot paths have micro-benchmarks
- [ ] 3 critical endpoints have macro-benchmarks
- [ ] Baselines stored as CI artifacts
- [ ] PR comparisons posted as comments
- [ ] CI fails on >15% regression
- [ ] Benchmarks complete in under 10 minutes

### Rollback Plan

If performance tests cause issues:
1. Increase regression threshold temporarily (15% → 25%)
2. Skip performance checks with workflow condition
3. Investigate noisy benchmarks and add to exclusion list
4. Use dedicated runner for more stable results

---

## Summary

These four testing issues establish comprehensive quality gates for the Indexer-Backend:

1. **Issue #408**: SSE/changes-feed reliability under production conditions
2. **Issue #407**: Contract-backend schema synchronization in CI
3. **Issue #406**: Crash safety at every suspension point
4. **Issue #405**: Performance regression prevention

Each issue includes:
- Detailed implementation guidance
- Complete code examples
- Testing strategies
- Success criteria
- Rollback plans

All tests integrate into CI to catch issues before production deployment.
