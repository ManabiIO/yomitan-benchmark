# Yomitan import benchmarks

Compare [HoshiDicts C++](https://github.com/Manhhao/hoshidicts), [Yomitan](https://github.com/yomidevs/yomitan), [Manabitan](https://github.com/ManabiIO/manabitan), [OwOtan](https://github.com/AuroraWright/owotan) and [Hachidori](https://github.com/bee-san/hachidori) using the same dictionary archive. The primary measurement starts when import is triggered and ends when the first lookup returns definition data. Rendering is excluded.

Each measured import starts with a fresh client or database and a five-second settling period. The first query is 遠. Every import counts. The harness checks definitions against the archive and repeats the lookup after restart. It reports settled storage growth only where the adapter can establish it.

[Benchmark results](https://manabiio.github.io/yomitan-benchmark/) · [Methodology](docs/methodology.md) · [Dataset sources and terms](docs/datasets.md) · [Engine revisions](bench/projects.json)

## Check the suite

Use the Node version in `.node-version` and a clean Git checkout.

```sh
npm ci --ignore-scripts
npm run check
npx playwright install chromium
npm run test:site:browser
```

The checks validate submissions, test the harness and build a static site in `dist/`. They perform no timed imports. The browser tests use synthetic data confined to tests. Public results start empty.

## Run locally

Linux x64 with Chromium is the reference environment. Use Git, Python 3 and unzip. Native builds need CMake 3.31+, Ninja and a C++23 compiler. OwOtan also needs Emscripten. The manual workflow pins those tools. Firefox support is experimental and requires the executables installed by `scripts/install-firefox.mjs`.

```sh
npm run bench -- sources
npm run bench -- doctor --projects yomitan,manabitan
npm run bench -- run --projects yomitan,manabitan --smoke
npm run bench -- run --projects yomitan,manabitan --iterations 5 --label "Linux desktop" --contributor "Display name"
```

Use a disposable environment with no credentials. Setup downloads the selected archive and builds upstream sources. A smoke run measures one import per project and cannot be submitted. Compare engines within a run. Runner size, browser, dictionary, protocol and system load all affect cross-run comparisons.

## Hosted comparisons

From Actions, select **Run import benchmarks** on public `main`. Pick a locked dataset and the smallest useful project selection. Select smoke for a single adapter check. Alternating Manabitan comparisons accept two reviewed public commit IDs and 2–6 pairs. Candidate order reverses after each pair. Each comparison uses fresh profiles and reuses that VM’s build cache. Only successful, validated result pairs and reduced evidence leave the runner as artifacts.

Treat dispatch inputs, logs, summaries and artifacts as public. Keep unpublished revisions and exploratory traces local. Establish a new baseline when the runner hardware changes.

## Submit a measurement

Keep the run JSON and matching evidence together. Use your actual result ID in the commands below.

```sh
npm run verify:evidence -- artifacts/RUN.json artifacts/RUN.evidence.json
npm run bench -- submit artifacts/RUN.json
npm run check
```

Review the two new files in `results/` for personal metadata, build paths and diagnostic text before sharing. Use a public suite revision and public upstream commits. Submissions are append-only. They require schema 4, the v5 timing protocol, at least three measured iterations and a verified v5 companion. The submit command only prepares files locally. Maintainers can check append-only changes with `node scripts/check-submission-diff.mjs BASE_SHA HEAD_SHA`. Pages publication is manual and separate.

## License

The harness is licensed under [GPL-3.0-or-later](LICENSE). Upstream software and dictionaries remain under their own licenses. This repository contains no dictionary archives. Check each source's terms before use or redistribution.
