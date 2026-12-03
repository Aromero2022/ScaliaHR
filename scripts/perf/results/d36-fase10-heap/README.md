# d36-fase10-heap — heap of the web under the full run (Phase 10, #107)

Heap snapshots of the web process under `npm run load:test` with the values of
`docs/RUNBOOK.md` section 9 (1,150 users, 20–40 s between pages, 2 min ramp,
4 min hold; no change to k6, VUs or thresholds), on this machine (column
`machine`). `heap-run.sh` brings a tree up with `scripts/perf/lib.sh`, recreates
only the web container with `NODE_OPTIONS=--heapsnapshot-signal=SIGUSR2`
(`heap-override.yml`; same image, same environment), runs the load and takes a
snapshot after the seed (`start`) and at 90 s and 150 s of k6's clock
(`bash scripts/perf/results/d36-fase10-heap/heap-run.sh <label> <rev> "90 150"`,
with the Supabase CLI on `PATH`, `supabase start` running, and `NODE_IMAGE` and
`BUILD_PROXY` set where the builds need them; see `scripts/perf/lib.sh`). Node
22 (v22.23.5) and Next 15.5.28 in every tree measured here. A
snapshot pauses the main thread (11 to 44 s here), so these runs are not
measured passes: their k6 summaries are in each run's `k6-summary.txt` for
the record only. Snapshots of 1 GiB are not kept in git; the analyses are:

- `snapshots.tsv`: per snapshot, RSS, heap self size, node count and the
  counts that matter (Immediate, Promise, ServerResponse, URL, stream
  controllers, header lists, Next request stores, abort Errors).
- `memory.tsv`: the web container's memory and CPU every 10 s.
- One folder per run: `main-4763e0b/` (main), `ref-ae25e87/` (the reference
  tree) and `head-72cb20f/` (the head after Stage 3, with the D60 wrapper).
  Each has `counts-3.txt` (per-constructor counts of the three snapshots),
  `abort-t90.txt` (the AbortSignal reason Error and its message),
  `store-t90.txt` (what retains Next's request stores), `k6-summary.txt` and
  `stats.tsv`/`stats.err` (pass-stats.mjs on the run). `head-72cb20f/` also
  has `abort-t150.txt` and `store-t150.txt`. `main-4763e0b/` also has the
  chain: `diff-start-t90.txt` (top growers and retainer paths),
  `chain-t90.txt` and `chain2-t90.txt` (the Immediate lists and what retains
  them), `holder-t90.txt` (the CallSiteInfo holder), `bound-t90.txt`,
  `who-immediate-t90.txt` and `paths-t90.txt`.
- `heap-*.mjs`: the analysis tools (no dependencies; `heap-load.mjs` reads a
  snapshot of any size by scanning bytes).
- `immediate-error-experiment.mjs`: the isolated Node experiment (one Error
  created inside a setImmediate callback keeps the whole batch of Immediates
  alive until its `.stack` is read).
- `immediate-error-variants.mjs` and `.txt`: the same, over arrow and plain
  callbacks, the Error at depth 1 and 3, single and batches of 200 (all eight
  combinations; `node --expose-gc immediate-error-variants.mjs`): each one
  retains until `.stack` is read, none after.
