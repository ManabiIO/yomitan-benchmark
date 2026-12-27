# Import and first lookup methodology

Protocol v5 uses the single kanji 遠 for each project and retains the v4 timing boundaries and storage schema. Versions 3 through 5 measure readiness after a five-second warm-up for every fresh client. Version 2 used a discarded import warm-up. Version 1 measured import only.

## What is measured

The primary measurement starts when an import is triggered and ends when the first lookup returns definition data. The import-completion timestamp is a diagnostic split. Download, compilation, client startup, the five-second settling period and subsequent verification are outside the timers.

| Runtime | Shared start | Import endpoint | Import + first lookup endpoint |
|---|---|---|---|
| Yomitan, Manabitan, OwOtan, Hachidori in the selected browser | File input dispatches its change event, before its handler reads the ZIP | The app re-enables its import control after production import and settings finalization | The first production lookup callback receives definition data |
| HoshiDicts C++ | Immediately before `dictionary_importer::import(zipPath, outputDir, false)` | The call returns after its output streams close | A new `DictionaryQuery` has opened the imported dictionary and returned materialized results |

Browser timestamps use `performance.now()` in the settings page. A capture listener marks the start; a `MutationObserver` sees the import control become ready and immediately sends the first lookup. The observed control is the Import button for the Yomitan family and the file input for Hachidori. The lookup uses `termsFind` for Yomitan, Manabitan and OwOtan, and `hd_lookup` for Hachidori, with production defaults. Required profile context is read before timing. There is no driver round trip, inventory check, count query or verification lookup between import completion and this request.

The response callback captures the final timestamp before inspecting returned content. This interval includes messaging, scheduling and any queued work or deferred initialization needed to answer. It is not a warmed lookup microbenchmark. Native timestamps use `std::chrono::steady_clock`; the additional interval includes query construction, opening the fresh dictionary, reading its index and materializing returned definitions. Neither path changes upstream code or waits for lookup rendering. The browser import endpoint still includes normal settings-page finalization.

Each sample stores:

| Field | Interval |
|---|---|
| `durationMs` | Shared start → import completion |
| `firstLookupMs` | Import completion → first definition data response |
| `importAndFirstLookupMs` | Shared start → first definition data response |

The paired intervals must sum to the total within floating-point rounding. Every client now looks up 遠 through its normal term lookup API. A single kanji leaves no shorter nonempty input for a reader to try. The harness checks each response against the archive independently. Entry counts can differ between projects. Success requires a matching expression and nonempty definition data from that dictionary. The saved query identifies what was exercised. Before each client runs, the harness derives the expected readings and glossary content for the probe expression from the locked ZIP. An empty archive reading uses the headword. After the clock stops, the harness compares the first response with that archive fingerprint. Browser clients repeat the lookup after import and after restart. For HoshiDicts, a fresh native process reopens the same dictionary files and repeats the query. Both native responses must match the archive before storage is measured. This comparison covers definitions for the requested expression. Production lookups can also return shorter matches. Published evidence records the expected count and SHA-256 alongside the observed values. New runs declare evidence version 5 and include those fingerprints in the companion evidence file. Submissions require protocol v5 and verified companion evidence regardless of the available Git history.

An image can be the entire definition, either as a glossary image or inside structured content. The archive provides its path, requested display size and image bytes. HoshiDicts and Hachidori return the original glossary. Yomitan and OwOtan put the requested size in preferred dimensions and add the intrinsic pixel dimensions. Manabitan’s default import uses the preferred dimensions with zeroes for skipped intrinsic metadata. For an image with no requested size, Manabitan can also leave all four size fields absent. The harness accepts both representations and checks any authored dimensions. These three extensions also unwrap typed text definitions to plain strings. The harness derives the expected form for each engine before import and checks the full matching glossary after each response.

“First lookup” means the harness's first query after import completion. Production import code may itself read, prepare or cache dictionary data before it reports completion. Those normal operations remain part of the import path. Built-in settings previews may also perform their own queries and rendering, as in Yomitan's pinned [preview implementation](https://github.com/yomidevs/yomitan/blob/ce1b1bffa0e8819716317f3717932a7fe91e8d52/ext/js/pages/settings/popup-preview-frame.js). Those production behaviors remain enabled; the timed endpoint is the harness's definition-data response, independent of preview completion.

Hachidori runs its own Japanese warm-up query (食べました) when it publishes the loaded dictionaries. That work falls inside import-to-definition when triggered by import. Its production response carries glossary JSON strings. Manabitan returns structured glossary entries. Both timers stop when the response arrives, before the harness parses or verifies any glossary. [Hachidori warm-up and publication](https://github.com/bee-san/hachidori/blob/55af19aa87fbf97efab50ca7e860da4d786a4f37/extension/engine-service.js#L1927-L2004)

HoshiDicts is a native library reference. It looks up an exact expression or reading. The extensions use their production reader lookup APIs, which can return additional entries. See the [engine revisions](../bench/projects.json) for the current pins. The tag handling comparison below applies to the earlier native revision.

The native importer at `34074bdf` counts tag-bank rows, while Yomitan writes tag metadata. These product-level differences matter when comparing times. [Native query](https://github.com/Manhhao/hoshidicts/blob/34074bdfabd46f18195fc085cd56659871a12cd9/src/query.cpp#L257-L294) · [Native tags](https://github.com/Manhhao/hoshidicts/blob/34074bdfabd46f18195fc085cd56659871a12cd9/src/importer.cpp#L452-L462) · [Yomitan tags](https://github.com/yomidevs/yomitan/blob/ce1b1bffa0e8819716317f3717932a7fe91e8d52/ext/js/dictionary/dictionary-importer.js#L277-L282)

The optional hosted first-lookup trace uses the same five-second warm-up and paired Japanese query as the published browser benchmark. Trace v2 records the observed wait and the returned definition fingerprint. After that response, the diagnostic reads the completed import’s Settings and worker phase timings and the browser’s logical CPU count when available. Worker phases can overlap, so their durations should not be added together. Earlier v1 traces started without that explicit wait. Tracing adds overhead, so the site ranks the uninstrumented runs.

## Persistent storage

Each v4 or v5 sample starts with an empty dictionary directory or a fresh extension profile. The adapter reads a baseline before import. Browser storage figures estimate growth from that baseline to the observation after restart. Native figures count growth in dictionary file bytes after the native processes exit. The site shows the median and range in MiB (1 MiB = 1,048,576 bytes). Both lookup timing endpoints are captured before storage settling begins.

| Adapter | Included in the byte count |
|---|---|
| Browser extension | The browser's quota estimate for the extension origin, which covers IndexedDB and OPFS, plus the separate extension-local storage count. The delta includes settings and indexes created by the import. |
| HoshiDicts | The sum of logical file sizes under the imported dictionary directory, including metadata, data and indexes, after the native process exits. |

The source ZIP, extension package and unrelated profile or operating-system files are outside the measured scope. Browser quota estimates and native logical file sizes use different accounting conventions. Physical disk allocation, RAM and peak temporary space need separate measurements. When a run has companion evidence, the browser sample details show the before-import, live after import, and post-restart byte counts. The live and post-restart observations can differ even when each was stable during polling.

A successful first lookup shows that the dictionary can answer a query. Background work can still change the footprint. The browser adapter samples both counters every 250 ms. It requires four consecutive equal readings for the empty baseline, after the original client verifies the import, and after the restarted client verifies persistence. Each observation has a 15-second limit. HoshiDicts uses the same four-reading check after its files close. Projects with known deferred writes also need evidence that their work has finished before the harness can publish a qualified size.

The pinned Manabitan release can return lookup data while an OPFS index repair is pending. Its warmup wait can return on a soft timeout or after an error, and the backend can schedule a later refresh retry. A successful lookup and a quiet byte counter therefore leave the final footprint undetermined. For this pin, the original client stays open for 45 consecutive equal readings, about 11 seconds, with a 60-second limit. This spans the longest single scheduled refresh retry. A retry can schedule another retry. When both measurements succeed, the sample details show diagnostic byte counts before import and after restart. V4 marks the settled figure **Unavailable** and keeps the verified import and lookup timings. The pin predates the online content recompression scheduler in newer development builds. [Pinned refresh and warmup](https://github.com/ManabiIO/manabitan/blob/67d2f09380ba42b75d699249bdacda90766807b8/ext/js/background/backend.js#L2208-L2296) · [Pinned OPFS repair](https://github.com/ManabiIO/manabitan/blob/67d2f09380ba42b75d699249bdacda90766807b8/ext/js/dictionary/term-record-opfs-store.js#L4758-L4844)

For a reviewed Manabitan build with the maintenance API, the adapter reads the storage generation from the imported dictionary summary. It polls once per second for the same dictionary title, generation, and compression strategy. The worker must report completed recompression or no gain, completed reclamation, a ready persistent lookup index and clear worker and backend queues. A warmup error disqualifies the observation. The status request uses the settings page and leaves the optimizer’s idle timer running.

The adapter checks the receipt immediately before and after sampling the stable byte counters. It repeats this check after the browser restarts, using the original generation ID. Each session allows five minutes to observe progress. On builds that report a committed optimizer checkpoint, an increase for the same dictionary generation and compression strategy renews that window, up to fifteen minutes per session. Builds without checkpoints keep the five-minute limit. Timeouts and missing receipts leave the timing sample intact. A ranked size requires matching outcomes and retained evidence from both sessions.

Reviewing an additional Manabitan revision enables settled storage measurement for future runs. Earlier runs of that revision keep their timing results and any diagnostic byte counts. They remain ineligible for the storage ranking.

A project needs a qualified byte count for every measured sample to appear in the storage ranking. Missing measurements keep their reason in the run. Historical protocols have no storage observation.

## Source and input

`bench/projects.json` pins full source commits. Browser packages use the selected upstream Chrome or Firefox target, with separate package caches and exact source identity in every result; source-build manifest versions may be `0.0.0`. Hachidori uses committed WASM and its upstream Firefox package builder when selected. OwOtan builds its pinned native engine with Emscripten. HoshiDicts uses a Release build and pinned recursive submodules. Build commands, dependency metadata and package hashes are retained in diagnostic evidence.

`bench/datasets.json` locks one source archive for every project in a run. JMdict and JMnedict use the February 16, 2026 release.

| Input | Compressed bytes | Term rows | First query |
|---|---:|---:|---|
| JMdict English | 15,185,626 | 516,376 | 遠 |
| JMnedict proper names | 11,408,293 | 667,237 | 遠 |
| Jitendex | 38,831,822 | 436,555 | 遠 |
| VNDB Characters by Bee | 291,705,969 | 6,648,310 | 遠 |

The [dataset locks](../bench/datasets.json) contain exact hashes and source URLs; [locked inputs](datasets.md) explains the probe choices. Dictionary selections remain separate comparisons.

Before timing, the runner verifies the source archive's hash, size, title, revision, row count and known expression. It does not generate engine-specific artifacts or enable benchmark-only import options. Archive inspection reads the ZIP before the first import and may warm the operating-system file cache.

## Fresh data, warm operating-system cache

Every sample receives a new browser profile or native database directory. No existing dictionary, database schema or extension profile is reused. Temporary data is removed only after untimed persistence checks.

Each fresh browser client waits five seconds after readiness before dispatching the file change event. The native client waits inside the initialized wrapper process before calling the importer. The wait performs no import or verification lookup. The first import counts as sample one. The operating-system file cache is allowed to remain warm.

Source preparation finishes before measurements begin. Projects run sequentially in a seeded order that rotates each round. Five rounds with five projects balance positions. Neighboring projects often repeat across rounds, so close differences merit a repeat on the same machine with another seed.

## Correctness before publication

After the first lookup response is timed, adapters validate the returned content and check persistence:

1. The import reports success and exactly the expected dictionary is installed.
2. The first response contains a matching expression and nonempty definition data from that dictionary.
3. The persisted reported term count equals the source ZIP's full row count.
4. Browser dictionaries return matching, nonempty definition data after a browser restart. Native output metadata and nonempty data/index files pass validation; its timed first query already opens data persisted by the completed importer.

The harness's post-import inventory, count and restart checks are untimed. The count and probe checks do not compare every imported definition byte with the source.

HoshiDicts uses a small wrapper because its upstream command-line tool can exit successfully after an import error. The wrapper calls the same production importer and returns a nonzero exit on errors or failed validation.

An import, first-lookup or persistence failure excludes that project from the medians for the run. Its completed samples remain diagnostic evidence. Publishing a v3, v4 or v5 project timing median requires at least three complete measured pairs. Smoke timings are for adapter verification.

The first browser lookup has a two-minute limit. Untimed inventory and verification steps also have a two-minute limit. A timeout closes the browser before continuing; a cleanup failure stops the suite so a leftover process cannot interfere with later measurements.

Firefox uses a real file path through classic WebDriver, with the observer and lookup running in the settings page's own realm. It retains an in-place profile for the restart check, reinstalls the identical temporary add-on and records the two storage/UUID retention preferences. Runtime identities must match before and after restart. Hachidori's reported storage/thread mode is observed without changing it. This is temporary-add-on persistence testing; it does not qualify signed installation, updates or every storage backend. Treat Firefox results as experimental.

## Reading the results

The page shows the median import time, first lookup time, and time from import to definition, with ranges and raw samples. Select First lookup to rank completed projects by the median of their recorded lookup intervals. Lookup times are shown in milliseconds and their bars share a scale across projects in the selected run. The combined median is the median of `importAndFirstLookupMs` values, never the sum of independently computed medians. Values are not normalized to a reference machine. No samples are dropped as outliers. A run selection refers to one machine, archive, environment and set of project revisions. Different archive hashes are separate selections.

Use the median import-to-definition time to compare readiness. The import split helps identify work deferred until lookup. Rankings use unrounded medians and omit incomplete projects. Version 1 has only the import measurement.

Hardware metadata includes CPU, logical cores, available cores where detectable, RAM, memory limits, architecture, OS and optional storage information. Browser versions appear on every extension row.

On Linux, detection resolves the process's cgroup membership and mounted hierarchy. Available cores are bounded by CPU affinity and readable v1/v2 quotas, including stricter parent quotas; fractional values are retained. Memory limits use the same visible hierarchy, with v1's inherited limit where provided. These are resource ceilings shared with other processes in the group, not reservations or measured free capacity. Inaccessible ancestors and limits changed during a run cannot be established. See the kernel's [v2 controller documentation](https://docs.kernel.org/admin-guide/cgroup-v2.html), [v1 CPU bandwidth](https://docs.kernel.org/scheduler/sched-bwc.html), and [v1 memory limits](https://docs.kernel.org/admin-guide/cgroup-v1/memory.html).

Container markers and process membership inform automatic virtualization labels. GitHub's [runner environment](https://docs.github.com/en/actions/reference/workflows-and-actions/variables) distinguishes hosted and self-hosted labels but does not prove virtualization. Unknown topology stays `unknown`; contributors can specify `--virtualization`. The hosted workflow explicitly records its VM. No cgroup paths, container identifiers or runner names are published.

Results are contributed measurements, not independently certified claims. Hosted runners may have noisy neighbors, variable CPU allocation or different storage across jobs. Compare projects within a run; do not treat small differences across hosted jobs as a regression without repeated controlled measurements.

Peak storage, memory use, repeated lookup throughput, Safari and broader operating-system qualification are outside this protocol. Browser qualification is separate: accepting a runtime's recorded metadata does not establish that its adapters passed a real run.

## Attribution

JMdict and JMnedict are provided by James William Breen and the [Electronic Dictionary Research and Development Group](https://www.edrdg.org/), under [CC BY-SA 4.0](https://www.edrdg.org/edrdg/licence.html). The Yomitan archives are generated by [yomidevs/jmdict-yomitan](https://github.com/yomidevs/jmdict-yomitan). Project authors are linked in the site credits; this repository is independent of their releases.
