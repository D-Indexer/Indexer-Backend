import { assessReplicationSlots } from '../cli/replicationSlots';

describe('doctor logical replication slot check', () => {
  it('warns when an inactive slot exceeds the configured age threshold', async () => {
    const now = Date.now();
    const result = assessReplicationSlots([
      { name: 'analytics_slot', active: false, inactiveSince: new Date(now - 120_000).toISOString(), retainedBytes: 1024 },
    ], 60_000, now);
    expect(result.stale.map((slot) => slot.name)).toEqual(['analytics_slot']);
  });

  it('passes for active slots and inactive slots below the threshold', async () => {
    const now = Date.now();
    const result = assessReplicationSlots([
      { name: 'active_slot', active: true, inactiveSince: null, retainedBytes: 0 },
      { name: 'recently_inactive_slot', active: false, inactiveSince: new Date(now - 10_000).toISOString(), retainedBytes: 128 },
    ], 60_000, now);
    expect(result.stale).toHaveLength(0);
    expect(result.healthy).toHaveLength(2);
  });
});
