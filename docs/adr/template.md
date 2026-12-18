# Architecture Decision Record Template (MADR)

> MADR — Markdown Any Decision Records. See <https://adr.github.io/madr/>.
>
> Copy this file to `docs/adr/NNNN-short-title.md`, using the next free number.
> Keep the title short and imperative ("Use X for Y"). Never edit a merged ADR
> in a way that changes its decision — supersede it with a new ADR and link
> both ways instead.

---

# ADR-NNNN: Short title of the decision

- **Status:** proposed | accepted | rejected | superseded by ADR-XXXX | deprecated
- **Date:** YYYY-MM-DD
- **Deciders:** @handle, @handle
- **Related:** issue #NNN, PR #NNN, ADR-XXXX

## Context and Problem Statement

What is the situation that forces a decision? Describe the constraints,
the forces at play, and what happens if we do nothing. Link to the code and
docs that make the problem visible. Keep it factual — this section is what
future contributors read first when they want to relitigate the choice.

## Decision Drivers

- Driver 1 (e.g. operational simplicity, throughput, correctness, cost)
- Driver 2
- Driver 3

## Considered Options

1. Option A — one-line summary
2. Option B — one-line summary
3. Option C — one-line summary

## Decision Outcome

Chosen option: **Option B**, because <one or two sentences tying the choice
back to the decision drivers>.

### Consequences

- **Good:** what becomes easier or safer.
- **Bad:** what becomes harder, more expensive, or is now forbidden.
- **Neutral:** follow-up work, migration notes, or things to revisit.

### Confirmation

How do we know the decision is being followed? (tests, lint rules, review
checklist items, `// See ADR-NNNN` comments at the decision points, CI checks.)

## Pros and Cons of the Options

### Option A

- Good, because …
- Bad, because …

### Option B

- Good, because …
- Bad, because …

### Option C

- Good, because …
- Bad, because …

## More Information

Links to prior art, benchmarks, upstream docs, or related issues. Note any
decision that this ADR supersedes or that supersedes it.