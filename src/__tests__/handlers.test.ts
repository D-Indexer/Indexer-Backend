import { applyEvent, handlers, type HandlerRegistry } from '../indexer/handlers';

describe('handler registry', () => {
  it('has exactly one handler per contract topic', () => {
    expect(Object.keys(handlers).sort()).toEqual(
      [
        'adm_add',
        'adm_rm',
        'folder_cl',
        'init',
        'port_mint',
        'port_upd',
        'port_xfer',
        'tmpl_reg',
        'tmpl_set',
      ].sort()
    );
  });

  it('does not compile when a topic has no handler', () => {
    const { port_xfer: removed, ...rest } = handlers;

    // `tsc` (and ts-jest) fail on this line if the omission ever stops being an error.
    // @ts-expect-error -- 'port_xfer' is missing
    const incomplete = rest satisfies HandlerRegistry;

    expect(incomplete).not.toHaveProperty('port_xfer');
    expect(removed).toBe(handlers.port_xfer);
  });

  it('passes the context through to the handler', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const ctx = {
      db: { query },
      network: 'testnet',
      contractId: 'C1',
      eventId: 'e1',
      ledger: 7,
      at: new Date('2026-01-01T00:00:00Z'),
    };

    await expect(applyEvent(ctx, { topic: 'port_upd', owner: 'G1', ipfsCid: 'not-a-cid' })).resolves.toBe(
      'orphaned'
    );

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[1]).toEqual(['G1', null, 'not-a-cid', false, ctx.at, 'e1']);
  });
});
