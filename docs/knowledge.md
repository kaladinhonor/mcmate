**English** | [Türkçe](knowledge.tr.md)

# Minecraft knowledge library

The bot answers Minecraft questions (what a mob drops, which pickaxe a block needs, how brewing works) from a library on your own computer instead of searching the web every time. The library has two parts:

- **Game data** of your server's Minecraft version: recipes, loot tables, tags, advancements, biomes, structures, and the block and registry reports. It comes from Mojang's own data generator, run on your computer.
- **minecraft.wiki pages**: a core pack downloaded during setup, and further pages fetched the first time a question needs them.

Nothing of it is part of this repository or of the packages: mcmate downloads or generates it on your machine. When the library has no answer, the bot says so instead of guessing; it can then use the web as before and keep a verified fact in the library.

## What is downloaded

### Game data

`mcmate knowledge update` (and `mcmate setup`) gets the game data in one of two ways. `--game` picks the way; the default is `auto`.

1. **From the official server jar** (`--game jar`). mcmate reads Mojang's version manifest (`piston-meta.mojang.com`), downloads the vanilla server jar of the version from the address named there, checks the SHA-1 checksums of the version metadata and of the jar, and runs the jar's built-in data generator (`--reports --server`) in a temporary folder. The jar and the generator output are deleted afterwards; only the kept JSON files are copied into the library. The generator needs a Java at least as new as the version's metadata asks for (`javaVersion`; for 26.x that is Java 25). mcmate runs `java` from `PATH`, or the program given with `--java` or `MCMATE_JAVA`. The Java process gets only system variables (paths, temporary folders, locale), never API keys or mcmate settings.
2. **From the community mirror misode/mcmeta** (`--game mcmeta`). The same generator output as published in the [misode/mcmeta](https://github.com/misode/mcmeta) repository: the tags `<version>-data-json` and `<version>-summary`, downloaded as archives from GitHub.

With `auto`, mcmate tries the server jar first. When that fails for any reason except an unknown version (no Java, a Java that is too old, the generator fails, a download fails), it says why and uses misode/mcmeta. A version that Mojang's manifest does not list is reported as unknown (`GAME_UNKNOWN_VERSION`) and nothing is installed for it; mcmate never puts another version's data in its place. `--game skip` leaves the game data as it is.

Which version: `--version`, else the server version saved by `mcmate setup` (`server.version`, unless it is empty or `auto`), else `26.3`, and then mcmate prints a line saying that it uses that version. When the game data of that version is already installed, an update keeps it (a release's data does not change) and says so; `--force` replaces it with a freshly generated copy. Other versions stay.

### Wiki pages

The core pack is a list of 212 page titles in the code (mechanics, mobs, blocks, items, villagers, enchanting, brewing, the Nether and the End, redstone, and survival tutorials). Only the titles are in the repository; the text of each page is downloaded from minecraft.wiki to your computer. Each page is converted from its HTML page view to Markdown.

`mcmate knowledge update` downloads a core page only when the wiki changed it since the last download: mcmate reads the last change of every page from the wiki's sitemap and skips the pages that did not change. `--force` downloads all core pages and the sitemap again. The sitemap is otherwise read again when the stored copy is older than 7 days. Pages fetched on demand are not part of the core pack: an update leaves them at the revision they were fetched at.

## Where it is stored

The library is the folder `data/knowledge/` in the install folder. `MCMATE_KNOWLEDGE_DIR` names another folder; a relative path is relative to the install folder.

| Path | Content |
|---|---|
| `wiki/` | One Markdown file per wiki page. |
| `notes/` | Facts the bot found on the web (see [Tools](#tools)). |
| `index.sqlite` | Search index of `wiki/` and `notes/`. |
| `game/<version>/` | The game data as JSON (`data/minecraft/...`, `reports/...`), its `manifest.json` (source, time, file count) and a lookup index `index.sqlite`. |
| `wiki-pack.json`, `sitemap.json` | Which core pages were downloaded when, and the wiki's page list with the last change of each page. |

File names in `wiki/` and `notes/` come from the page title. When two titles map to the same file name, the second one gets a short hash (a digest of the title) added to its name. Windows device names (`CON` and the like) are written with a `_` prefix.

The library lives only where you keep it: in the install folder (or the folder `MCMATE_KNOWLEDGE_DIR` names) and, in Colab mode, in the snapshot on your Google Drive. A library moved out of the install folder with `MCMATE_KNOWLEDGE_DIR` is not in the snapshot. mcmate never uploads the library to a server; it only downloads into it.

JSON stays the source of the game data. The search indexes are built from the files: the index of the Markdown files is brought up to date from the files whenever the library is opened, and is built again from scratch when it cannot be opened. The library is a database of its own; it is not the bot's memory database.

The search is SQLite full-text search (FTS5) with BM25 ranking. Pages are split into sections, and a result is a section, not a whole page. Sections that rarely help in play (for example History, Gallery and References) stay in the Markdown file but are not searched. A `links` table holds the links between pages, so a result can name related pages (links and backlinks). There are no embeddings and no semantic search.

## Setup and updates

At its end, `mcmate setup` prints the list of downloads and runs them:

```
Downloads:
  - Minecraft knowledge pack (game data + ~200 wiki pages), about 1-3 minutes. Skip: --skip-knowledge
```

`mcmate setup --skip-knowledge` skips the download; run `mcmate knowledge update` later. A download that fails is reported and setup still finishes: the bot plays without the library, and `mcmate knowledge update` tries again. When the MCP package is not built yet, setup says so and downloads nothing.

```sh
mcmate knowledge update [--version V] [--game auto|jar|mcmeta|skip] [--skip-wiki] [--java PATH] [--force] [--json]
mcmate knowledge status [--json]
```

`mcmate knowledge` without a subcommand is `status`.

| Flag | Meaning |
|---|---|
| `--version V` | Minecraft version of the game data (default: see [Game data](#game-data)). |
| `--game MODE` | `auto`, `jar`, `mcmeta` or `skip` (see [Game data](#game-data)). |
| `--skip-wiki` | Leave the wiki pages as they are. |
| `--java PATH` | The Java program for the data generator. |
| `--force` | Generate the game data again and download every core wiki page and the sitemap again, also when nothing changed. Without it, a version whose game data is already installed is kept (a release's game data does not change). |
| `--json` | The result as JSON. |

`update` ends with exit code 1 when any part failed (the game data, the sitemap or a single page); the output names each failure. `status` reads the files only and makes no network request: the library folder, the game data of each installed version with its source and age, and the number of wiki pages and web notes with the age of the core pack. A damaged game data version and an update cut off earlier are listed too; with a damaged version `status` ends with exit code 1.

## Checks in mcmate doctor

`mcmate doctor` reads the library's files (no network) and prints two lines:

- `knowledge.game`: the game data of the server version saved by setup (else `26.3`): source, file count and age.
- `knowledge.wiki`: the number of wiki pages and web notes, and the age of the core pack.

Each line is a warning when that part is missing or older than 90 days, and then names the command that fixes it (`mcmate knowledge update`). These are warnings only; `mcmate start` does not refuse to start because of them. `MCMATE_DOCTOR_KNOWLEDGE=0` skips both lines.

## Tools

The MCP server has two tools for the library, and `knowledge_obtain` uses its game data. The tool's description and the bot's instructions tell the model to use `minecraft_lookup` first for Minecraft facts, before answering from memory or searching the web.

### minecraft_lookup

Answers a question from the library. Input: `query` (the question in English game terms), or `page` (an exact wiki title) with an optional `section` and `offset` to read on; `version` (default: the connected server's version); `online` (default `true`; `false` = local library only); `maxChars` (answer text in characters, game facts and wiki sections together, default 3000, from 500 to 12000; source, notes and outline come on top).

1. It looks the question's game ids up in the game data of the version and returns short fact lines: recipes, drops, the harvest tool, tags.
2. It searches the wiki pages and web notes and returns up to 3 sections. Each section carries its page, section name, source address, revision and license. A long section is cut and the result says where to continue.
3. When nothing local matches well, or when the question names wiki pages (a game id or a title from the sitemap's title list) and none of them is stored, it fetches one wiki page of them, stores it and searches again. Offline it names the missing page in `notes` instead. A `page` that is not in the library is fetched the same way.

The result has a `notes` list that says what was missing or what went wrong, for example no game data for the version, the wiki not reachable, or nothing found. When nothing is found, the result tells the model to say that it does not know instead of guessing.

### minecraft_library_add

Stores one verified game fact that the bot found on the web, so the next lookup finds it without the web. Input: `title`, `summary`, `url` (must be `https`) and, when the page states one, `license`.

- A minecraft.wiki page address (`https://minecraft.wiki/w/...`) stores that whole page in `wiki/`, with its revision and license, like a page fetched on demand.
- Any other address keeps only the summary (cut to at most 1200 characters) and the link, as a note in `notes/`. The license is the one given, else `unknown (summary and link only)`.

`minecraft_library_add` refuses notes that name a known player (owner, friends, the bot, players online) or contain coordinates; the stored source link keeps no query string or fragment. This name and coordinate check is pattern-based: it catches the known forms and is not an absolute block. Three numbers count as a position when a position word (at, coords), a bracket or a player-name-shaped word comes before them, or when they do not count up; numbers with thousands separators (29,999,984) and lists of four or more numbers are game facts.

### knowledge_obtain and loot

`knowledge_obtain` still plans crafting with minecraft-data. With the game data of the version installed, it also returns `loot`: for a block, the harvest tool tier and what it drops (with silk touch and fortune); for a mob, what it drops (with looting, killed by a player); for an item, the loot tables that produce it and its tags. Without the game data, `loot` says that it is not available and names `mcmate knowledge update`. Before the bot has joined a server, the plan uses an empty inventory and says so.

## Offline

Lookups work without internet from what the library holds. Whenever a wiki page could not be fetched, the result says so in `notes` (for example: minecraft.wiki is unreachable, answered from the local library only). With `MCMATE_KNOWLEDGE_OFFLINE=1` in the environment of the MCP server, `minecraft_lookup` never contacts the wiki, and its notes say that online fetch is off. That switch does not apply to `mcmate knowledge update`, which you start yourself, nor to a minecraft.wiki address given to `minecraft_library_add`.

## Open it in Obsidian

The library folder is an Obsidian-compatible vault: open `data/knowledge/` with **Open folder as vault**. Each page is one Markdown file with YAML front matter; links between pages are `[[wikilinks]]`, so links and backlinks work. The front matter keys are `title`, `kind` (`wiki` or `web-note`), `source`, `revision`, `fetched`, `license`, `license_url`, `minecraft_version` and `aliases` (other names of the page, for example the title of a redirect). Empty keys are left out. Example (values made up):

```yaml
---
title: "Example page"
kind: "wiki"
source: "https://minecraft.wiki/w/Example_page"
revision: 1234567
fetched: "2026-12-18T12:00:00.000Z"
license: "CC BY-NC-SA 3.0"
license_url: "https://creativecommons.org/licenses/by-nc-sa/3.0/"
minecraft_version: "26.3"
---
```

Below the front matter and the title, each wiki page has a line naming its source, revision and license. Markdown files you add to `notes/` or `wiki/` yourself are searched too; the index picks them up at the latest when the MCP server starts again. A core page is overwritten when the wiki changes it, so keep your own notes in separate files.

## Google Colab

In [Colab mode](colab.md) the library is part of each snapshot, so a new runtime does not download it again. A library outside the install folder (`MCMATE_KNOWLEDGE_DIR`) is not saved.

## Environment variables

| Variable | Effect |
|---|---|
| `MCMATE_KNOWLEDGE_DIR` | The library folder (default `data/knowledge`; relative to the install folder). |
| `MCMATE_KNOWLEDGE_OFFLINE=1` | `minecraft_lookup` never contacts minecraft.wiki (see [Offline](#offline)). |
| `MCMATE_DOCTOR_KNOWLEDGE=0` | `mcmate doctor` skips its two library lines. |
| `MCMATE_JAVA` | The Java program for the data generator when `--java` is not given. |
| `MINECRAFT_VERSION` | The MCP server's game version (see [MCP clients](mcp-clients.md)). The tools use the game data of this version (`26.3` when it is not set or `auto`) until the bot has joined a server, then the server's version. `mcmate knowledge update` does not read it. |

## How mcmate treats minecraft.wiki

minecraft.wiki's `robots.txt` disallows the MediaWiki API (`api.php`) and `?action=` addresses for every user agent. mcmate's wiki client therefore reads only what it allows: the normal page view (`/w/<Title>`) and the sitemap (`/images/sitemaps/`), which lists every page with its last change in a few requests.

- Requests go one at a time, never in parallel, with no fixed delay between them.
- Every request carries the User-Agent `mcmate/<version> (+https://github.com/kaladinhonor/mcmate)` and accepts gzip.
- An answer `429` or `5xx` (for example `503`) is retried up to 3 times, after the wait the wiki asks for in `Retry-After`, or 2, 4 and 8 seconds without it. When the wiki asks for a wait longer than 60 seconds, mcmate stops.
- A refusal (`403`, or a challenge page) is not retried. When the wiki refuses, is unreachable or keeps limiting the rate, an update stops at once; the pages it did not try count as failed.

## Licenses and privacy

- **Game data** is generated on your computer from Mojang's server jar, which you download from Mojang under the [Minecraft EULA](https://www.minecraft.net/en-us/eula); misode/mcmeta publishes the same generated data. mcmate does not redistribute either.
- **Wiki text** is licensed by minecraft.wiki under [CC BY-NC-SA 3.0](https://creativecommons.org/licenses/by-nc-sa/3.0/): you may use it for non-commercial purposes only, you must credit the source, and and if you share something built from it, share it under the same license. It is stored on your computer only, and in Colab mode also in the Drive snapshot. Every page keeps its source address, revision, license and retrieval time, and results show them.
- **Web notes** keep a short summary and the link, because the license of other sites is usually unknown.
- **minecraft-data** (MIT), a dependency of the MCP package, still provides the crafting plans of `knowledge_obtain`.

See [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md), section J. The `data/` folder is in `.gitignore`.

The library holds game knowledge only. mcmate writes no chat, memory, settings or other data about you into it; the bot's memory and notes live elsewhere. The description of `minecraft_library_add` tells the model to store only game facts from a source it read, never chat, player names, coordinates or anything about people; the tool itself rejects a note whose text contains a player name or coordinates, and the source link keeps no query or fragment. The tool's checks are patterns, not an absolute block. The requests go only to Mojang, GitHub (misode/mcmeta) and minecraft.wiki, and carry no information about you beyond what every web request carries.

## Troubleshooting

If a game data index is damaged, lookups rebuild it from the local JSON files and say so in `notes`; until then answers come from the wiki. `mcmate knowledge status` names a damaged version and `mcmate knowledge update` rebuilds it without downloading. `status` also finds damage deeper inside the index (an SQLite quick check); `--force` is only needed to generate the data again.

An update that is cut off leaves the previous game data in `game/<version>.old-<number>`; the next knowledge command puts it back. Such a folder older than an hour is recovered even if a process with that number is running.

A wiki index that another program holds open is never deleted; the lookup answers `KNOWLEDGE_INDEX_BUSY`. Close the other mcmate process and try again.

## Delete it

Stop mcmate and delete the library folder (`data/knowledge/`, or the folder `MCMATE_KNOWLEDGE_DIR` names). Nothing else depends on it: lookups then report that the game data is not installed (wiki pages are fetched again on demand), and `mcmate knowledge update` downloads it again. To drop a single page, delete its file; the index follows the files.
