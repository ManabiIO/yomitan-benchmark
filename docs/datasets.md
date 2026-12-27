# Dictionary inputs

Each comparison uses one complete Yomitan format 3 archive. Every project receives the same ZIP and lookup term. [bench/datasets.json](../bench/datasets.json) pins the archive URL, SHA-256, byte size, title, revision, term-row count, query and expected expression.

| Dataset ID | Archive bytes | Term rows | First lookup |
|---|---:|---:|---|
| `jmdict-en-2026-02-16` | 15,185,626 | 516,376 | 遠 |
| `jmnedict-2026-02-16` | 11,408,293 | 667,237 | 遠 |
| `jitendex-2026-10-03` | 38,831,822 | 436,555 | 遠 |
| `vndb-characters-1-0-0` | 291,705,969 | 6,648,310 | 遠 |

JMdict English is the default. JMnedict adds a proper-name workload with more rows and a smaller compressed input. They differ in content as well as size; their timings do not isolate row-count scaling. Keep comparisons within the same archive and run.

Select the second dictionary explicitly for both setup and measurement:

```sh
npm run bench -- setup --dataset jmnedict-2026-02-16
npm run bench -- run --dataset jmnedict-2026-02-16 --label "My computer" --contributor "Display name"
```

The runner verifies the archive bytes and inspects the term banks before timing. Protocol v5 queries 遠 as a term. It occurs in one term row in each locked archive. Versions 3 and 4 used 日本. JMdict has four matching rows. JMnedict, Jitendex and VNDB each have two. Version 2 used 大阪府 for JMnedict. Each published record identifies the query used for that run.

## Sources and attribution

JMdict and JMnedict come from the [2026-02-16 release of yomidevs/jmdict-yomitan](https://github.com/yomidevs/jmdict-yomitan/releases/tag/2026-02-16). Release URLs are date-specific; their locked hashes detect a replaced asset. Published results retain their original archive metadata when new locks are added.

[JMdict](https://www.edrdg.org/wiki/index.php/JMdict-EDICT_Dictionary_Project) and [JMnedict/ENAMDICT](https://www.edrdg.org/enamdict/enamdict_doc.html) are provided by James William Breen and the Electronic Dictionary Research and Development Group under [CC BY-SA 4.0](https://www.edrdg.org/edrdg/licence.html). The upstream converter's [release documentation](https://github.com/yomidevs/jmdict-yomitan/blob/2026-02-16/readme.md#license) describes the dictionary and code licenses. This repository downloads the archives during setup and does not redistribute their contents.

Stephen Kraus publishes Jitendex under CC BY-SA 4.0 and credits its underlying sources in the archive. [Jitendex release](https://github.com/stephenmk/stephenmk.github.io/releases/tag/2026.10.03.0)

Bee publishes the VNDB character archive as a release asset. The runner downloads that asset directly. [VNDB Characters by Bee release](https://github.com/bee-san/VNDB-Character-Names-by-Bee/releases/tag/1.0.0)
