**English** | [Türkçe](colab.tr.md)

# Google Colab (*experimental*)

> **Snapshots on Drive are not encrypted.** The archives hold the Microsoft sign-in cache and subscription logins (tokens), the model transcripts, the memory and the notes as plain files. Anyone who can open the Drive folder can read them and sign in with the bot's accounts. Use only a personal, private Drive folder, or keep the state on your own device with [`mcmate colab remote`](#drive-colab-from-your-own-device) (no Drive needed). **Do not carry the sign-in cache** (the Microsoft login cache and the subscription logins, both hold tokens) **in a shared Drive folder or shared drive**: if a folder is shared, keep the cache out of the snapshots (`MCMATE_MS_CACHE_DIR`, `MCMATE_SECRETS_FILE`; see [What a snapshot contains](#what-a-snapshot-contains)) and log in again on each new runtime. Keep the folder private ([details](#state-folder-on-google-drive)).

Colab mode runs mcmate in a Google Colab notebook. A Colab runtime is a Linux machine whose disk is deleted when the runtime ends, so mcmate works on the runtime's local disk and saves its state as archives (*snapshots*) to a state folder, normally on your Google Drive. The next run restores the newest valid snapshot and the bot carries on with its settings, memory, notes, spend ledger, Microsoft sign-in and saved player session.

Colab mode is for personal use and for trying mcmate out; it is not a 24/7 host. Colab can end a runtime at any time (see [Colab limits](#colab-limits)); mcmate then loses at most what happened since the last save. `mcmate colab run` needs the open-source layout, that is, a clone of this repository.

**Google Drive was tried on a real Colab machine, but only in part.** On 19 December 2026, on a real Colab machine, the `colab-state.mjs` of v0.1.0 wrote two snapshots to a test folder on Drive (330 ms and 286 ms) and restored the state into an empty folder (144 ms). All 3 restored files, a 3 MB note among them, matched the originals byte for byte by SHA-256. `drive.flush_and_unmount()` took 8.4 s, and the Drive API also showed that the files had reached Drive. Earlier tests: the logic of save, stop, new machine and restore (the state folder was moved by hand from one machine to the other) and a live game on Linux. What was not tested: a full bot session from the notebook, long-running FUSE behaviour and receiving human speech. Drive access is temporary and belongs to one machine: every new Colab machine asks you to approve it again, with one click.

## Open the notebook

The notebook is [colab/mcmate.ipynb](../colab/mcmate.ipynb). In Colab, open it from GitHub (**File > Open notebook > GitHub**, enter the repository address) or upload the file. It has one form cell. Each run of the cell:

1. installs a pinned Node.js LTS release in `/content/node`; the archive is checked against `SHASUMS256.txt` from nodejs.org before it is unpacked;
2. clones `REPO_URL` at `REF` into `/content/mcmate`; an existing checkout there is kept as it is (no pull; delete the folder for a fresh clone);
3. mounts Google Drive when `STATE_DIR` is under `/content/drive/` (Colab asks you to approve the access, with one click, on every new machine; see [State folder on Google Drive](#state-folder-on-google-drive));
4. reads the keys (see [Keys](#keys));
5. writes an answers file for the first run, `/content/mcmate-answers.json`, which holds no keys;
6. runs `node tools/cli.mjs colab run` in the foreground with `--state-dir`, `--save-min`, `--max-hours`, `--answers`, `--stdin-guard` and, when `SERVER_OWNER_ALLOWS_BOT` is ticked, `--real`;
7. at the end flushes and unmounts Google Drive (`drive.flush_and_unmount()`), so the last snapshot reaches Drive, if Google Drive is connected, prints `Google Drive flushed and unmounted` (with a local `STATE_DIR` there is no such line; if the flush fails, a `WARNING` line appears instead) and then the `finished` line.

| Field | Default | Meaning |
|---|---|---|
| `REPO_URL`, `REF` | this repository, `main` | What to clone. |
| `STATE_DIR` | `/content/drive/MyDrive/mcmate` | The state folder. |
| `LANG` | `en` | `en` or `tr`; sets `MCMATE_LANG`. |
| `TIMEZONE` | empty | IANA time zone, sets `MCMATE_TIMEZONE` (see [Time zone](#time-zone)). |
| `SAVE_MIN` | `5` | Minutes between saves (`--save-min`). |
| `MAX_HOURS` | `11.5` | Hours until the bot stops by itself (`--max-hours`). |
| `SERVER_HOST`, `SERVER_PORT`, `SERVER_AUTH` | empty (`127.0.0.1`), `25565`, `microsoft` | The Minecraft server. First run only. |
| `SERVER_OWNER_ALLOWS_BOT` | off | Tick only for a server that is not on this runtime and whose owner allows the bot: the first run records the owner's permission, every run adds `--real`. |
| `OWNER_MINECRAFT_NAME` | empty | Your Minecraft name. First run only. |
| `MONTHLY_BUDGET_USD` | `0` | Spend limit of the API key in USD per month (`budgets.monthlyUsd`); `0` = no limit. With a limit, mcmate keeps the spend ledger (`data/spend-ledger.json`), which is saved and restored with the state, so the month total does not start again on a new runtime. First run only. |

"First run only" means: when there is no settings file, neither on the runtime nor in a restored snapshot. The first run sets up the `anthropic` provider only; the form has no fields for other providers or for the Discord server and channel IDs. To change a setting later, run `node tools/cli.mjs config set <key> <value>` in `/content/mcmate` on a runtime where the notebook has already restored the state, then save it with `node tools/cli.mjs colab save --state-dir <STATE_DIR>` (see [Setup](setup.md#change-settings-later)).

## Keys

Add the keys in Colab's **Secrets** panel (the key icon on the left) and switch on **Notebook access** for each: `ANTHROPIC_API_KEY` (required) and `DISCORD_TOKEN` (optional). The notebook takes each key from the first of these places that has it:

1. Colab Secrets (`google.colab.userdata`). A missing secret, a secret without notebook access and a read that times out are each reported on a line of their own. Secrets can be read only while the notebook runs in the Colab web page ([userdata.py](https://github.com/googlecolab/colabtools/blob/main/google/colab/userdata.py)).
2. The environment of the notebook.
3. A `.env` file in the state folder (`STATE_DIR/.env`, lines `NAME=value`). The notebook then prints a warning: that file is plain text on Google Drive. Colab Secrets are safer.

The value goes only into the environment of the bot process, not into the notebook's own Python environment, so other cells and the programs they start (such as `git`) do not see it. The cell also keeps no Python variable with the value after it ends. The notebook prints where a key came from, never the value. Without `ANTHROPIC_API_KEY` the cell stops. A `.env` file is never part of a snapshot.

## State folder on Google Drive

`STATE_DIR` holds `MANIFEST.json` (the list of snapshots), `MANIFEST.json.bak` (a copy of the last good manifest) and `snapshots/` with one `snap-NNNNNN.tar.gz` archive per save.

The live files are not kept on Drive. Google Drive is mounted as a FUSE file system that keeps writes in a local cache and uploads them in the background ([drive.py](https://github.com/googlecolab/colabtools/blob/main/google/colab/drive.py)). The [Colab FAQ](https://research.google.com/colaboratory/faq.html) warns that data in transit can be lost when an operation is interrupted, that many small reads and writes run into Drive quotas (`Input/output error`), and recommends copying data as an archive instead. mcmate's memory database (SQLite in WAL mode) and its lock files need a local file system. So the bot works on the runtime's disk and only whole archives go to Drive. A save writes the archive under a temporary name, renames it to a new name (an existing snapshot is never overwritten) and writes `MANIFEST.json` last: a save counts only when the manifest is written. The manifest has the SHA-256 checksum of each archive, and each archive has the checksum of every file in it.

When `STATE_DIR` is not under `/content/drive/`, the notebook does not mount Drive and warns that the state is lost when the runtime ends. When Drive cannot be mounted, the cell stops: the bot does not run without a place to save. `mcmate colab run` also stops (exit code 1) when it cannot write the state folder; it tests this by creating the folder, writing, renaming and deleting a test file.

The archive is not an encrypted vault: anyone who can open the Drive folder can read everything in it. The state folder holds, as plain files inside the archives, the bot's memory, notes and transcripts, spend ledger and settings, the Microsoft sign-in cache and subscription logins (both contain tokens), the voice cost ledger and the knowledge notes. Do not rely on file permissions on Drive; the protection is your Google account. Keep the folder private.

Use a state folder from one runtime at a time. There is no lock: the last save wins. A save warns (`foreignSession`) when another session saved to the folder within the last two save periods.

## Commands

```sh
mcmate colab run     --state-dir DIR [--save-min N] [--max-hours H] [--answers FILE] [--keep N]
                     [--no-restore | --force-restore] [--no-build] [--real] [--reset-connection] [--stdin-guard]
mcmate colab save    --state-dir DIR [--keep N] [--json]
mcmate colab restore --state-dir DIR [--force-restore] [--json]
mcmate colab status  --state-dir DIR [--json]
```

The notebook runs them as `node tools/cli.mjs colab ...` in `/content/mcmate`. A flag wins over its environment variable, the variable over the default. A value out of range, a flag the subcommand does not take, `--no-restore` together with `--force-restore`, or no state folder at all is a usage error (exit code 2); a wrong value never falls back to the default.

| Flag | Subcommands | Meaning |
|---|---|---|
| `--state-dir DIR` | run, save, restore, status | The state folder. |
| `--save-min N` | run | Minutes between periodic saves. |
| `--max-hours H` | run | The supervisor stops after this many hours (passed on to `mcmate start` as `--duration-min`, in whole minutes); `0` = no limit. |
| `--answers FILE` | run | Answers file for the setup when no settings file exists after the restore. An existing settings file is never changed. |
| `--keep N` | run, save | Number of snapshots kept in the state folder; older ones are deleted after the manifest is written. |
| `--no-restore` | run | Skip the restore. |
| `--force-restore` | run, restore | Restore although the local files come from an older snapshot than the newest one in the state folder (see [Restore](#restore)). |
| `--no-build` | run | Do not build; exit code 1 when the supervisor is not built. |
| `--real` | run | Passed to `mcmate start`: needed for a server that is not on this machine, together with the owner's permission (see [Setup](setup.md#questions)). |
| `--reset-connection` | run, remote start | Clears a saved permanent connection stop (for example `stopped_verification` after a server verification kick) after the restore and before the bot starts, like `mcmate start --reset-connection`. That stop is saved with the state, so without this flag every later start refuses to connect. Use it after fixing the cause. |
| `--stdin-guard` | run | The end of standard input stops the bot like SIGTERM. The notebook keeps that input open, so the bot stops safely when the notebook's kernel ends. |
| `--json` | save, restore, status | The result as JSON on standard output. |

| Variable | Flag | Default | Allowed values |
|---|---|---|---|
| `MCMATE_COLAB_STATE_DIR` | `--state-dir` | none (required) | a folder |
| `MCMATE_COLAB_SAVE_MIN` | `--save-min` | `5` | whole number from `1` to `60` |
| `MCMATE_COLAB_MAX_HOURS` | `--max-hours` | `11.5` | `0` to `24`, decimals allowed; `0` = no limit |
| `MCMATE_COLAB_KEEP` | `--keep` | `3` | whole number from `2` to `10` |

### colab run

The steps, in this order:

1. Checks that the state folder can be written (exit code 1 if not) and that no supervisor of this install is running.
2. Warns when `MCMATE_TIMEZONE` is not set.
3. Builds when the supervisor is not built: `npm run vendor:stack`, `npm ci --include=dev`, `npm run build`.
4. Restores (see [Restore](#restore)). A restore that stops part way ends the run with exit code 1; no valid snapshot means a clean start, with a message, unless a spend limit was set before (see [Restore](#restore)).
5. Without a settings file: runs the setup from `--answers`, or ends with exit code 2 when no answers file was given.
6. With a Microsoft account (`server.auth` is `microsoft`) and no sign-in cache: starts the device-code login (see [Microsoft login](#microsoft-login)) and saves right after it.
7. Starts the supervisor in the foreground, like `mcmate start`, and saves every `--save-min` minutes. A failed save is printed and counted; it does not stop the bot. From the third failed save in a row on, each failure also prints a `WARNING` line.
8. When the supervisor has ended, for whatever reason, saves once more and prints a summary line.

The exit code is the supervisor's; when the last save failed and the supervisor ended with 0, it is 1.

SIGINT and SIGTERM go to the supervisor, which leaves the game and runs its safe exit. SIGHUP and, with `--stdin-guard`, the end of standard input do the same as SIGTERM. A second interrupt does not cut the last save. A signal that arrives during the build, the restore or the Microsoft login, before the supervisor runs, ends the command without a save.

### colab save, restore and status

- `save` writes one snapshot now. Exit code 1 when it fails.
- `restore` restores without starting the bot and refuses while the supervisor of this install runs. Exit code 1 when the state folder has snapshots but none is valid, or when the restore stops part way.
- `status` shows whether the state folder can be written, the manifest (newest snapshot, time, time zone), the snapshots and which snapshot the local files come from. It does not create the state folder.

## What a snapshot contains

Paths are relative to the install folder.

- A restored `config.local.json` is used on the first start; `MCMATE_CONFIG` and the global settings-file option (see [Setup](setup.md)) always come first, and a file given that way is included in the Drive snapshot only when it is inside the install folder.
- The settings: `config.json` and `config.local.json`, or only the file named by `MCMATE_CONFIG` when it is inside the install folder; a notes folder set in `memory.notesDir` or `memory.localNotesDir`, saved only when it is a relative path inside the install folder (folder names with `~`, `:` or `$` are not accepted). On restore, the notes folder to write back is read from the setting in the archive, not from the setting on the new machine.
- `data/spend-ledger.json` and `data/spend-ledger.json.bak`.
- `data/notes/`, `data/minecraft-name.txt` and the Microsoft sign-in cache `data/ms-cache/`.
- The folder of the MCP memory database (`packages/bot/data/` unless `packages/bot/mcp-profiles.json` names another). An SQLite database is not copied while it is open: a consistent copy is made through a read-only connection.
- The player's transcripts (`.runtime/claude-config/projects/`) and the saved player session `.runtime/player-session.json`, so the player can resume its session. With `privacy.persistModelTranscripts` set to `false`, no transcript (`.jsonl`) is taken into a snapshot at all; with `true`, all of them are copied, older ones included. Snapshots made before you set it to `false` keep the transcripts until new snapshots replace them (the newest 3 snapshots are kept, see `--keep`). If the settings file cannot be read, no transcripts are taken.
- The voice cost ledger `.runtime/voice-cost.json` and the subscription logins `secrets/subscriptions.json`.
- The Minecraft knowledge library `data/knowledge/` (see [Minecraft knowledge library](knowledge.md)), so a new runtime does not download it again; a library moved outside the install folder with `MCMATE_KNOWLEDGE_DIR` is not saved.

Never in a snapshot: `.env` files, lock, temporary and partial files, SQLite side files (`-wal`, `-shm`, `-journal`), damaged copies (`*.corrupt-*`), the local event key, log folders, models, `node_modules`, build output and the rest of `.runtime/`. A sign-in cache, Claude settings folder or secrets file moved to another place (`MCMATE_MS_CACHE_DIR`, `server.microsoftLogin.cacheDir`, `MCMATE_CLAUDE_CONFIG_DIR`, `MCMATE_SECRETS_FILE`) is not saved either.

A JSON file that does not parse (for example, half written) never replaces a good copy: the version from the previous snapshot is kept, or the file is left out, with a warning either way. A read error on the spend ledger or on the saved player session fails the save, so the previous snapshot stays the newest.

## Restore

`colab run` restores before it starts the bot; `colab restore` does only that.

- The local marker `.runtime/colab-state.json` records the snapshot that the local files were last restored from or saved to. When it names the newest snapshot of the state folder or a newer one (the cell was run again on the same runtime), nothing is restored. When the state folder has a newer snapshot, nothing is restored either and a warning (`stateDirAhead`) points to `--force-restore`.
- Candidates, newest first: the snapshots listed in `MANIFEST.json`, then other archives in `snapshots/` that are not newer than the manifest's newest. An archive newer than that (left by a save that stopped before the manifest was written) is not used. Each candidate is checked against the archive's checksum in the manifest and the checksum of every file in it. A snapshot that fails is skipped and reported, never deleted or renamed, and the previous one is tried.
- When `MANIFEST.json` is missing or unusable, `MANIFEST.json.bak` is used; when that is unusable too, the archives in `snapshots/` are tried from the highest number down.
- Without a valid snapshot the bot starts clean, with a message (`colab restore` ends with exit code 1). When every snapshot is damaged and a spend limit was set before, `colab run` does not start clean: it stops and says what to do. To start clean on purpose, use `--no-restore`. The limit can be a daily or monthly one, or unknown (the manifest does not say); the run ends with exit code 1. You can also put a good copy of the state folder back. A clean start counts spending from 0 and new saves replace the damaged snapshots, so copy the folder first.
- A restore counts as complete only when every file is written back. If a file cannot be written, the restore is not marked as done. Run `mcmate colab restore` again: the missing files are completed from the same snapshot. The bot does not start until then; `mcmate colab restore --state-dir <dir>` without `--force-restore` completes it. To go on without the missing files on purpose, run `mcmate colab run --no-restore`; an empty state folder also ends an unfinished restore.
- A damaged spend ledger: when the spend ledger or the voice cost ledger is damaged at save time, the snapshot gets a hold file (`data/spend-ledger.json.hold` or `.runtime/voice-cost.json.hold`). The same hold file is written when the restore goes back to a backup (`.bak`) or to an older snapshot. What a hold file does: with `data/spend-ledger.json.hold` present and a spend limit set, the supervisor starts no paid turn (the bot does not play; with `onLimit: stop` it stops) and `mcmate doctor` reports an error; `.runtime/voice-cost.json.hold` turns cloud voice off. Check the real spend on your provider's dashboard, correct the ledger if needed, then delete the `.hold` file. `mcmate doctor` shows the reason, for the spend ledger only. In Colab, the install folder is `/content/mcmate` (the notebook's `APP_DIR`). After you checked the real spend, run `!rm -f /content/mcmate/data/spend-ledger.json.hold` in a code cell (for the voice ledger, `.runtime/voice-cost.json.hold` in the same way), then run the bot cell again.
- Only paths that a save could have produced are written, each through a temporary file and a rename. A local file with different content is first moved to `.runtime/colab-pre-restore-<time>/`; for a restored SQLite database its old `-wal`, `-shm` and `-journal` files are moved there too. Files that exist only locally are not deleted. The transcripts are written first and the player session record last.

## Time zone

The spend ledger's day and month follow `MCMATE_TIMEZONE`, and the manifest records the value used at save time. `colab run` warns when it is not set, and the restore warns when it differs from the saved one. Set `TIMEZONE` in the form to your IANA time zone (for example `Europe/Berlin`) and keep it the same on every run. A manual `colab save` without `MCMATE_TIMEZONE` keeps the zone of the newest snapshot.

## Microsoft login

With `SERVER_AUTH` set to `microsoft`, the first run prints a one-time code and a Microsoft address in the cell output. Open the address on any device, enter the code and sign in with the bot's account. `colab run` saves a snapshot right after the login, so the sign-in cache (`data/ms-cache/`) comes back on the next runtime and the code is not asked for again while the cache is valid. The cache contains tokens and is part of the snapshots on Drive. With a Microsoft account, `server.username` names the cache files: changing it needs a new sign-in.

## Stopping safely

Press the cell's stop button once. The notebook sends SIGTERM to the `mcmate colab run` process, which passes it to the supervisor: the bot leaves the game, the supervisor ends and `colab run` writes the last snapshot. The notebook waits up to 300 seconds for this; a second press does not cut the wait. If the process still runs after 300 seconds, the notebook kills it and the last periodic snapshot stays the newest. Then the notebook flushes and unmounts Google Drive and prints `finished`. When Drive is mounted, wait for the `Google Drive flushed and unmounted` line before you close the page or end the runtime.

When `MAX_HOURS` is reached, the bot stops the same way, last save included. Run the cell again for a new session. When the notebook's kernel ends, the bot's input closes and `--stdin-guard` stops it the same way.

## Drive Colab from your own device

`mcmate colab remote start|status|save|stop` runs the bot on a Colab machine that your own device opens with the Colab CLI. The bot's state (memory, notes, spend ledger, sessions, settings) stays on your device, in a normal state folder: by default `<install>/data/colab-remote`, or the folder from `--state-dir` or `MCMATE_COLAB_STATE_DIR`. You do not need Google Drive.

### Compared with the notebook mode

| | Notebook mode | From your own device |
|---|---|---|
| Runs from | the Colab notebook in your browser | `mcmate colab remote` on your device |
| State kept in | a state folder, normally on Google Drive | a state folder on your device |
| Google Drive needed | normally yes | no |
| Keys | Colab Secrets (or `.env` in the state folder) | your device's environment or the install's `.env` |
| What must stay up | the browser tab | the device, switched on and online |
| Saves | every `SAVE_MIN` minutes, one full archive each | every `--interval`, only changed files travel |

### Requirements

- Python and the Colab CLI: `pip install google-colab-cli`.
- On Windows, install it in Windows (PowerShell or cmd), not in WSL: a `colab` inside WSL cannot see Windows paths. mcmate looks for `colab.exe` (or `.com`) in every `PATH` folder first and uses a `colab.cmd` or `colab.bat` only when there is none, so a wrapper `colab.cmd` earlier on `PATH` (for example one that runs colab inside WSL) does not hide the `colab.exe` that pip installed. To choose a file yourself, set `MCMATE_COLAB_CLI` to its full path or to a name with its extension; that is used as given.
- Sign in once: `colab sessions` opens the browser sign-in.
- Node.js on the device (the same as for mcmate itself).
- A set-up mcmate install: settings made with `mcmate setup`, or `--answers FILE` on the first start.
- The API keys that the settings need, in the environment or in the install's `.env`.

### Commands

```sh
mcmate colab remote start --interval 5m
mcmate colab remote start --high-mem --session NAME
mcmate colab remote start --source git --repo URL --ref REF
mcmate colab remote start --answers FILE --real --max-hours 8 --foreground --keep 3
mcmate colab remote status
mcmate colab remote save
mcmate colab remote stop
mcmate colab remote stop --force
```

`start` opens one standard CPU machine; a high-RAM machine only with `--high-mem` (needs Colab Pro). It then:

1. uploads the code of this install (default, `--source package`) or clones the git repository (`--source git`). The upload is an explicit list of code files, taken from the folder of the running mcmate, not from the data folder. A source checkout sends its sources, and the machine builds them. An npm install (`npm i -g mcmate`) sends its installed, already built package (bundled modules included); the machine installs the other dependencies and does not build. Settings, answers files, notes, `.env` files and user data are never in it. When the code is incomplete, `start` stops before a machine is opened (exit code 2). A file bigger than 4 MiB (the code, a snapshot) is uploaded in 4 MiB parts, each retried on its own, with a progress line for the code; the machine joins the parts, checks the SHA-256 computed on your device and deletes the parts;
2. installs Node.js (the checksum is verified) and, for a source checkout, builds, which takes a few minutes;
3. uploads the newest valid snapshot from the state folder. On the first start (the state folder has no snapshot yet), mcmate first makes snapshot 1 from this install's own state and uploads it, so the bot does not start from nothing: the Microsoft sign-in cache (`data/ms-cache/`), the notes and the rest of `data/` (also the spend ledger and the knowledge notes), the voice cost ledger, the subscription logins and the settings (not with `--answers`). It only reads your files, nothing on your device is changed, and `start` lists what it took by kind, never the contents. The memory database and the transcripts are not taken: the machine keeps them at another path. mcmate prepares it in a folder of this start only and puts it into the state folder only when the whole start succeeded; a start that fails, before or after the machine opened, leaves the state folder as it was, and the next start makes the first snapshot again from your current state. Only one `start` runs at a time for a state folder; a second one is refused before it changes anything. `start` shows the size of this first snapshot. The snapshot is joined with mode 0600 on the machine, and the machine's state folder is 0700;
4. starts the bot on the machine in the background. Right after the machine is set up and before the bot can start, mcmate runs the MCP server's own patch check there (the anti-cheat patches of the bundled Minecraft libraries, every file of `vendor-patches.json` as it really resolves); a missing or unpatched file stops the start with the file and its state, and the machine is closed. From an npm install, the code sent to the machine carries every package that npm bundled in mcmate: the bundled modules and all their dependencies inside the install, among them the Minecraft 26.3 libraries (`minecraft-data`, `minecraft-protocol`, `mineflayer`, `prismarine-chunk`, `prismarine-physics`), which are private copies with the same version numbers as the npm registry. After the machine's own npm install, mcmate checks these libraries against the uploaded copies (content digests) and loads Minecraft 26.3 with them; a library that npm replaced, or 26.3 that does not load, stops the start before the bot, and the machine is closed. Before that, the machine must accept exactly the uploaded snapshot: its number and its file list. A snapshot that is there but cannot be read stops the start, and the bot does not start. This is different from a first start, where there is no snapshot at all.
5. with a Microsoft account (`server.auth` is `microsoft`): watches the bot's sign-in on the machine for up to 2 minutes (a status file that the bot's Microsoft login writes for this start, not the free text of its log). When the bot still needs a device-code login (no or an expired sign-in cache), `start` prints the Microsoft link and the code in your terminal and waits up to 15 minutes for the login. If it is not finished by then, `start` says that the sign-in has not finished yet, gives the link again and continues while the bot keeps waiting; `status` shows the link and code. A login that failed on the machine, or a bot that stopped meanwhile, stops the start with exit code 1 and closes the machine. When a failed start cannot confirm in the session list that the machine is closed, it says so with the session name (`colab stop -s <session>` closes it).
6. waits up to 3 minutes for the bot to be in the game, read from the bot's `/health` on the machine (`mcp.connected`, `mcp.connectionState`, `sorunlar`). `start` says the bot is in the game only when the MCP server reports it connected. A stopped Minecraft connection (a `stopped_*` state, for example `stopped_patches_missing`) does not recover by itself: `start` names it, exits with 1 and closes the machine. A permanent stop (for example `stopped_verification` or `stopped_banned`) stays in the saved state, so after fixing the cause run `mcmate colab remote start --reset-connection`; other stops (for example `stopped_queue_timeout` or `stopped_reconnect_limit`) do not block the next start (the login budget still applies), so `start` shows that hint only for permanent ones. When neither happens in time (or the Microsoft sign-in is still pending), `start` says it could not verify the connection and keeps the machine running.

With `--answers FILE`, the file is rebuilt with the setup fields only. Key values written in it (`providers[].apiKey`, `discord.token`) are taken out and travel like the other keys (the RAM file, see [Keys and privacy](#keys-and-privacy)). The rebuilt file is deleted on the machine at `stop`.

After that a sync loop runs in the background on your device. Its log is `<state>/remote/sync.log`. With `--foreground` the loop stays in your terminal and Ctrl+C stops safely. `--session` names the Colab session (default `mcmate`). `status` shows the machine, the bot, the loop and the newest snapshot, and the Microsoft link and code while the bot waits for a sign-in. `save` copies the state to your device now. When the machine stays busy, `save` reports that nothing was saved and exits with 1. `stop` stops the bot safely, makes the last copy, wipes the secrets on the machine and closes it.

`stop` closes the machine only when the bot has stopped and the last copy is verified. That is either a new snapshot that reads back on the device with the machine's file list, or "no change" whose file list is the newest snapshot on the device. While the machine is busy or still restoring, `stop` tries again. Otherwise the machine stays open, the exit code is 1 and mcmate says how to recover: run `save`, then `stop` again. `stop --force` closes the machine anyway. It says which snapshot the device keeps and that later changes on the machine are lost; the exit code is still 1.

### How saving works

- Saving is incremental. mcmate compares a checksum of every file, and only changed files travel.
- Your device keeps a merged, complete copy. Every copy is a normal snapshot that restores and verifies on its own. The device keeps 3 generations (`--keep N` changes this).
- When nothing changed, no copy is made.
- The device accepts a copy only when it is built on its newest snapshot. If a confirmation got lost on the way, the next copy is a full one. Nothing older ever becomes the newest snapshot.
- The spend ledger and the notes are copied right after they change: the loop waits for them on the machine. A ledger or note change counts as copied only after the device confirmed it; until then it is tried again.
- One copy runs at a time per state folder, also across terminals. A `save` or `stop` from another terminal waits for its turn, and each request gets its own answer. A period that falls due during a copy is skipped and counted.
- The default period is 5 minutes. Set it with `--interval`, for example `--interval 1m`; allowed are 30 seconds to 60 minutes.

Numbers from one test run, as examples only: a copy with a few changed files was about 0.5 to 1 KB and took about 10 s from start to end, mostly Colab CLI round trips. A check with no change took about 4 to 7 s. The consistent SQLite copy took about 0.3 to 1.3 s and does not stop the bot.

### Keys and privacy

- Only the key names that the settings need are sent: the provider API keys, the Discord token of an enabled `channels.discord` and the login-plugin password. They go in a file that is uploaded to the machine's RAM (`/dev/shm`). The machine deletes the file as soon as the bot has read it. Keys are never on a command line or in a log.
- The Microsoft sign-in cache travels inside the snapshot, because it is part of the state. On the first start it comes from this install (see step 3), so a sign-in you already made here is used. Its contents are never printed, logged or put on a command line.
- On `stop` the machine wipes the secrets and the sign-in cache, and then it is deleted.
- The state folder on your device holds tokens in plain files. Keep it private.

### When something fails

- The Colab CLI is missing or not signed in: mcmate says so and tells you what to run.
- Your account has reached its limit of machines open at once: mcmate says so. It never stops or touches a machine it did not open. It only names its own session and never uses `--all`.
- The connection is lost: the newest valid snapshot stays on your device, because a failed copy writes nothing. Colab CLI calls that lose their connection are retried. A Colab CLI call that does not end even after it was stopped is given up after a further limit and reported as unclear.
- A damaged snapshot follows the same `.hold` and fall-back rules as the notebook mode (see [Restore](#restore)).
- No copy is taken while the machine is still restoring the uploaded snapshot. A copy that would drop the spend ledger (without a `.hold` file) is refused. So is a copy that removes more than half of the files of the newest snapshot on the device without replacing them (the new list is less than half as long). This holds also for a full copy and at any size: for example, 6 of 8 files removed is refused, 4 of 8 is a normal copy, and a folder that was renamed is a normal copy too. The newest valid snapshot stays. Both protect against a half-restored machine.
- The machine disappears: the loop stops and the last valid snapshot is kept.
- A start that fails half way closes the machine it opened.
- An upload that does not arrive intact (a part or the joined file has another SHA-256) stops the start with a message that names the file; the parts are deleted on the machine and the machine is closed. Run `start` again.

### Limits of this mode

- The device must stay on and online while the bot runs.
- Every copy costs a few Colab CLI round trips. They take seconds each and are sometimes slow.
- The first start uploads the newest snapshot. In the test it was about 8 MB, with the knowledge library.
- Colab session limits still apply (about 12 hours), and compute units are used while the machine is open.
- `--source git` works only with a published version that contains this mode.
- You must run `stop` or close the machine in Colab. If the device is switched off, the machine keeps running until Colab ends it; the bot stops at `--max-hours`.

## Colab limits

From the [Colab FAQ](https://research.google.com/colaboratory/faq.html):

- Notebooks run for at most 12 hours, depending on availability and your usage patterns; Colab Pro+ supports continuous execution for up to 24 hours with enough compute units. This is why `MAX_HOURS` defaults to 11.5: the bot stops and saves before the 12-hour limit.
- Runtimes time out when idle, and Colab does not publish the idle time-out. Idle time-outs apply only when code execution has ended, so the notebook keeps the bot in the running cell. Running with the browser closed (background execution) is offered only on some paid plans such as Colab Pro+; otherwise keep the page open.
- A runtime also ends when your compute units run out, and virtual machines have a maximum lifetime that Colab enforces.
- The FAQ documents no signal or warning before a runtime is deleted, and there is no documented way to read the time left. mcmate relies on its periodic saves for this.
- Disallowed on all managed runtimes, among others: web services not related to interactive compute, and connecting to remote proxies. Do not host a Minecraft server on Colab for other players, and let the bot connect directly, not through a proxy.
- Drive operations can time out in a folder with more than about ten thousand items. mcmate keeps only `--keep` snapshots in the state folder.

## Limitations

- **No shutdown signal is guaranteed.** When Colab ends a runtime without warning, mcmate gets no chance to save. You lose at most what happened since the last periodic save (`SAVE_MIN`).
- **Microsoft login** needs you to enter a device code on the first run, and again whenever the cache is gone.
- **Speech model on Colab:** with Discord voice on, `colab run` downloads the local speech model (seda-v0.2, about 73 MB, size and sha256 checked) on the machine before the bot starts, into the folder the machine's voice bridge uses. Snapshots never carry model folders. When the download fails, the bot starts without local voice input; text chat works.
- **Voice on Colab is only partly tested.** In a test on a Colab runtime the bot joined a Discord voice channel and posted text; hearing someone speak was not tested.
- **Discord** needs the server and channel IDs in the settings (`channels.discord.guildId`, `channels.discord.voiceChannelId`, `channels.discord.textChannelId`); the form does not ask for them, so with `DISCORD_TOKEN` alone Discord stays off.
- **No generated skills.** Generated skills run in a Linux sandbox (`unshare` with new user, network and pid namespaces), which a Colab runtime does not permit, not even as root. The bot can still learn composite skills.
- **Google Drive is only partly tested.** See the note at the top. Not tried: a full bot session from the notebook, long-running FUSE behaviour and human speech. Drive access is granted per machine: when the notebook mounts Drive on a new Colab machine, you approve it again with one click.
- **Snapshots grow.** Every snapshot holds all of the player's transcripts unless `privacy.persistModelTranscripts` is `false`.
- **Sign-in data on Drive.** The snapshots hold tokens in plain files (see [State folder on Google Drive](#state-folder-on-google-drive)).
