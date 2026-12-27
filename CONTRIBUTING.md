# Contributing a benchmark

Use the [setup instructions](README.md#check-the-suite) and check the [measurement rules](docs/methodology.md) before running a comparison. The site displays a median for each engine within a run. Use the same archive, browser and machine for every engine in a comparison.

## Choose a run

- For code changes, start with `npm run check`. For display changes, also run `npm run test:site:browser`.
- Use a one-iteration smoke run to verify an adapter. Smoke timings cannot be submitted.
- For a baseline, choose at least three measured iterations. Five is the default. Keep all samples, including the first one.
- Maintainers can use the manual [benchmark workflow](https://github.com/ManabiIO/yomitan-benchmark/actions/workflows/benchmark.yml) on public `main`. Check the queue first. GitHub can replace a pending run even when cancellation of the active run is disabled.

## Review and submit

Use a fresh clone of this public repository. Keep unrelated history, credentials, diagnostic logs, dictionary ZIPs and private builds out of submissions. All workflow inputs, logs and uploaded files are public.

1. Unpack the verified result and evidence JSON files together under `artifacts/`. For hosted comparisons, check the run URL and suite commit against the successful workflow.
2. Follow [Submit a measurement](README.md#submit-a-measurement) with the actual run ID. The command verifies the pair and writes the files to `results/`.
3. Inspect the two files for machine identifiers, personal information, absolute paths and diagnostic output. Confirm that the engine revisions are public and the browser and dataset match the comparison you requested.
4. Run `npm run check`. Include only the two new result files in the measurement commit. Leave prior runs unchanged.

After integration, maintainers check the append-only diff and publish the reviewed site separately using the manual Pages workflow.
