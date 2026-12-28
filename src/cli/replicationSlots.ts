export type ReplicationSlotStatus = {
  name: string;
  active: boolean;
  inactiveSince: string | null;
  retainedBytes: number;
};

export type ReplicationSlotAssessment = {
  thresholdMs: number;
  stale: ReplicationSlotStatus[];
  ageUnavailable: ReplicationSlotStatus[];
  healthy: ReplicationSlotStatus[];
};

export function assessReplicationSlots(
  slots: ReplicationSlotStatus[],
  requestedThresholdMs: number,
  now = Date.now(),
): ReplicationSlotAssessment {
  const thresholdMs = Number.isFinite(requestedThresholdMs) && requestedThresholdMs > 0
    ? requestedThresholdMs
    : 60 * 60 * 1000;
  const stale: ReplicationSlotStatus[] = [];
  const ageUnavailable: ReplicationSlotStatus[] = [];
  const healthy: ReplicationSlotStatus[] = [];

  for (const slot of slots) {
    if (slot.active) {
      healthy.push(slot);
      continue;
    }
    if (slot.inactiveSince === null) {
      ageUnavailable.push(slot);
      continue;
    }
    const inactiveAt = Date.parse(slot.inactiveSince);
    if (!Number.isFinite(inactiveAt) || now - inactiveAt >= thresholdMs) stale.push(slot);
    else healthy.push(slot);
  }

  return { thresholdMs, stale, ageUnavailable, healthy };
}
