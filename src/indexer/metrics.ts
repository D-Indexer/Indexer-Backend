/** In-process counters for the indexer, rendered in the Prometheus text format. */
const counters = new Map<string, { help: string; values: Map<string, number> }>();

export function incrementCounter(name: string, help: string, labels: Record<string, string>, by = 1): void {
  let counter = counters.get(name);
  if (!counter) {
    counter = { help, values: new Map() };
    counters.set(name, counter);
  }
  const key = Object.entries(labels)
    .map(([label, value]) => `${label}=${JSON.stringify(value)}`)
    .join(',');
  counter.values.set(key, (counter.values.get(key) ?? 0) + by);
}

export function renderMetrics(): string {
  const lines: string[] = [];
  for (const [name, { help, values }] of counters) {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`);
    for (const [labels, value] of values) lines.push(`${name}{${labels}} ${value}`);
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}
