**English** | [Türkçe](flags.tr.md)

# Environment switches

Release 0.1.0 tightened several defaults. Each change has a switch that brings the older behaviour back, so you can find out whether a change causes a problem you see. The switches are meant for diagnosis and for the first days after an update: most of them make the installation less safe, so do not leave them on.

The page covers the switches of this release and, [at the end](#older-switches-that-affect-safety), the older ones that turn off or loosen a check on permissions, "stop", spending or what is sent where. It is not a list of every variable the code reads. Switches that only loosened a protection were removed after 0.1.0; they are listed under [Removed switches](#removed-switches). Switches whose row ends with "Deprecated: removed in the next release." still work in this release; mcmate prints one warning line at start for each one that is set.

Set a switch in the install's `.env` file or in the shell that starts mcmate, unless the table names another place. "Harness" means the environment of the coding harness that loads the mcmate plugin. Settings that are part of normal use (`MCMATE_ROOT`, `MCMATE_CONFIG`, `MCMATE_TIMEZONE`, ...) are in [Setup](setup.md#environment-variables-and-plugin-mode-limits); the plugin mode settings are in [Harness plugins](plugins/README.md#settings).

## Keys and the environment of child processes

What the default does is described in [Setup](setup.md#security-and-the-environment-of-child-processes).

| Switch | Default | With the switch |
|---|---|---|
| `MCMATE_CHILD_ENV_LEGACY=1` | Each child process gets only the variables its role needs; names that look like secrets are dropped. | Every child process inherits the whole environment again. Host markers are still removed from the model's child process, and the MCP server still gets no model API key. mcmate prints a warning line at start while it is set. |
| `MCMATE_CLAUDE_CONFIG_DIR=home` | With an API key, a custom `baseUrl` or the translation gateway, the Claude child process uses `.runtime/claude-config` in the install folder. | `home`: it uses the Claude folder of your user profile again. An absolute path: it uses that folder. The subscription login always uses the profile's folder. With `home`, a player that has a `baseUrl`, the Claude login and no key reads the profile's login on purpose, so the wrong login trap treats it as a subscription player (`MCMATE_IDENTITY_MODE_LEGACY=1`: the trap stops it, as before). |
| `MCMATE_ENV_ACL=0` | Windows: after writing `.env`, mcmate tries to reduce its access list to the current user (`icacls`; best effort, `mcmate setup` warns when the step fails). | That step is skipped. |
| `MCMATE_ENV_ACL_ACCOUNT=env` | Windows: the account for that access list is taken from the running process (`whoami`, then the system's user record, then the file's owner). | Only the `USERNAME` and `USERDOMAIN` variables are used (the first form of this step). |

## Stop, locks and game rules

| Switch | Default | With the switch |
|---|---|---|
| `MCMATE_LOCKS_OUTER_ID_STRICT=1` | A `run_skill` batch of at most 4 steps whose outer skill id repeats its first step is checked step by step; the outer id is not checked as a call of its own. | The outer id is checked as a call too, so a correct batch that gives items away in that form is refused. The switch only makes the locks stricter. |
| `MCMATE_GUI_LOCK` | Not set: on the strict server profile, container and inventory-window skills run only after a recent message from a verified friend, in standalone and in plugin mode. | `0`: no lock. `1`: the lock on every profile. |
| `MCMATE_PLAY_HOURS_INVALID_OPEN=1` | Plugin mode: a `playHours` value that cannot be read closes the gate (action tools are refused, an error line is printed at start). | A broken value counts as "always open" again (a warning is printed). Deprecated: removed in the next release. |
| `MCAI_CHAT_SAFETY_LEGACY=1` | When `privacy.coordinates.gameChat` is not written, coordinates in game chat are blocked in both modes. A `MCMATE_COORDS_GAME_CHAT` value allows them only when it is `1`, `true`, `yes` or `on`. | The older reading: in plugin mode a missing setting allows coordinates, and so does every value except `0`. Deprecated: removed in the next release. |
| `MCMATE_HOURLY_HUMAN=0` | At the hourly player limit only the bot's own activity stops; friends' requests continue up to the higher limit. | The first limit stops everything for the rest of the hour window. |
| `MCMATE_RUNTIME_POLICY=0` | Play hours, daily and monthly budgets and safe zones are applied at run time. | They are not applied (the warning is still printed). |
| `MCAI_SETTLE_REMINDER_LEGACY=1` | Right after the bot stops moving it sends one extra position packet, so the server and the bot agree that it stands still. | No extra packet; the next position goes out with the regular once-a-second update, as in the vanilla client. |

## Budgets, sessions and logs

| Switch | Default | With the switch |
|---|---|---|
| `MCMATE_PLAYER_MAX_TURNS=0` | One player turn ends after `session.maxTurnsPerQuery` model round trips (200 when not set). | No limit, as before. |
| `MCMATE_BUDGET_MIDTURN=0` | The daily and monthly budgets are also checked while a turn runs (estimated cost per model call). | Only finished turns are counted. Deprecated: removed in the next release. |
| `MCMATE_BUDGET_BOOK_ESTIMATE=0` | A turn that ends without a result (stopped, cut at a limit, ended by an error) has its estimated cost written to the spend ledger. | The estimate is not written; such a turn leaves nothing in the ledger. Deprecated: removed in the next release. |
| `MCMATE_BUDGET_CHECK_FAIL_OPEN=1` | When the budget check during a turn fails with an error, the turn is cut and paid turns pause until the check works again. | The error is logged and the turn goes on. Deprecated: removed in the next release. |
| `MCMATE_LEDGER_LOCK=0` | The supervisor and the plugin-mode event hub write the spend ledger under a lock file. | No lock file. Each write still re-reads the file first, but processes that write at the same moment (the supervisor and the event hub, or two supervisors on one install) can lose each other's amounts: the total can come out too low and a budget can be passed. Deprecated: removed in the next release. |
| `MCMATE_LEDGER_BAK_RESTORE=0` | When `data/spend-ledger.json` is missing and `spend-ledger.json.bak` can be read, the totals start from that copy and paid turns stay off until the owner deletes `data/spend-ledger.json.hold`. | A missing file is an empty ledger. |
| `MCMATE_BUDGET_NOTICE_LEGACY=1` | A limit notice has two texts: a short one without amounts for the shared channel, one with amounts for the owner in private. | One text with the amount, in the shared channel. |
| `MCMATE_OWNER_DM_CAPS_CHECK=0` | The owner's text with the amounts is sent only to a voice bridge that reports private messages in its `/health` answer; with an older bridge, or without an answer, only the short public text goes out. | No check: an older bridge would post the owner's text in the shared channel. Deprecated: removed in the next release. |
| `MCMATE_HOURLY_FLUSH_LEGACY=1` | With an hourly limit set, the hourly counters are saved after every record. | They are saved every 25 records or 60 seconds. |
| `MCMATE_HOURLY_LOAD_LEGACY=1` | The saved hourly counters are loaded only when every value is a number that is not negative; damaged content is reported in the log. | The file is loaded unchecked; damaged content silently counts from zero. |
| `MCMATE_ADVISOR_LATE_COST_LEGACY=1` | The cost of an advisor call that fails or is cancelled is still recorded when the provider reports it. | Only the cost of a timed-out call is recorded. |
| `MCMATE_PLUGIN_ADVISOR_RESERVE=0` | Plugin mode: the advisor's cost is reserved before the call, and a timed-out call is counted. | No reserve; a timed-out call is not counted. |
| `MCMATE_ADVISOR_ROLE_FALLBACK=1` | When the advisor role cannot be resolved (for example an undefined provider id), no advisor call is made. | The advisor falls back to the machine's default Claude login, which may be a different and paid account. Deprecated: removed in the next release. |
| `MCMATE_IDENTITY_TRAP=0` | A player set up with a key whose answers show a subscription login is stopped and the owner is told. | No check. Deprecated: removed in the next release. |
| `MCMATE_IDENTITY_MODE_LEGACY=1` | A player with a `baseUrl`, the Claude subscription login, no key and `MCMATE_CLAUDE_CONFIG_DIR=home` counts as a subscription player; the wrong login trap leaves it alone. | Every player with a `baseUrl` counts as a key player; in that setup the trap stops it at the first quota reading. |
| `MCMATE_SESSION_CONTEXT_CHECK=0` | A saved player session resumes only in the context it was created in. | Resume is decided by folder, model and transcript only. Deprecated: removed in the next release. |
| `MCMATE_LOG_FILTER_LEGACY=1` | With `privacy.persistModelTranscripts` `false`, log lines keep only fields from a fixed list. | The older filter: known text fields are removed, everything else is written. |
| `MCMATE_HARNESS_HOOK_THROW=1` | Harness players: a permission hook that fails refuses the tool call. | The failure surfaces as an exception, as before. Deprecated: removed in the next release. |
| `MCMATE_NAME_FILE_LEGACY=1` | The bot's in-game name is read from `data/minecraft-name.txt` first (written by `mcmate login`). | Only the older places are read. |
| `MCMATE_NOTES_ROOT_PREFIX=0` | A note path that starts with the end of the notes folder's own path (the model wrote it from further up) is read as a path inside the notes folder. | The path is used as written. |

## Voice and chat channels

| Switch | Default | With the switch |
|---|---|---|
| `MCMATE_TTS_EDGE_FALLBACK=1` | When the local text-to-speech fails, the answer is sent as text. | The service falls back to the online `edge-tts` voice: the answer text goes to an online Microsoft service. |
| `MCMATE_TTS_ACCEPT_ANY=1` | The bridge sends text only to a text-to-speech service that identifies itself as mcmate's. | Any service that answers `/health` on that address is accepted. Deprecated: removed in the next release. |
| `MCMATE_STT_REQUIRED=1` | Without the local speech-to-text model the bridge starts with voice input off. | The bridge exits when the model is missing. |
| `MCMATE_VOICE_KWS_FALLBACK=text` | Cloud speech-to-text with wake mode `kws` and no wake-word model: the cloud provider is not used for listening. | All speech in the channel goes to the selected provider, cloud included. |
| `MCMATE_VOICE_BUDGET_RESERVE=0` | The cost of a cloud voice call is reserved before the call, and unclear endings are counted. | Only the past total is checked; a call may pass the cap. Deprecated: removed in the next release. |
| `MCMATE_VOICE_CANCEL_COUNTS=0` | A cloud voice call that is cancelled after its request went out is counted at its estimated price. | Every cancelled call is left out of the total. |
| `MCMATE_VOICE_LEDGER_PROBE=0` | With a cap and a cloud provider, the bridge tests at start whether the voice cost ledger can be written. | The fault shows only when the first cloud call is recorded. |
| `MCMATE_LEDGER_FAIL_OPEN=1` | A spend ledger or voice cost ledger that is damaged or cannot be written stops what it limits (paid turns, the plugin-mode advisor, cloud voice) while a budget is set, and is an error in `mcmate doctor`. | A bad ledger counts as empty and is overwritten, write errors are ignored, and `mcmate doctor` only warns. |
| `MCMATE_VOICE_CLOUD_ALLOW_HTTP=1` | Addresses in `voice.cloud.endpoints` must use `https` (plain `http` for loopback only). | Any address is accepted. |
| `MCMATE_VOICE_CLOUD_FOLLOW_REDIRECTS=1` | A cloud voice request does not follow a redirect: the answer counts as an error and that request runs on the local models. | Redirects are followed; the key and the audio are sent again to the new address. Deprecated: removed in the next release. |
| `MCMATE_BRIDGE_URL_ALLOW_HTTP=1` | `voice.bridge.url` must use `https`, or plain `http` on a loopback address; the supervisor sends the `/say` key to no other address. | Any `http` address is accepted and the key is sent to it. A user name or password in the address is still refused. |
| `MCMATE_TELEGRAM_SEND_RETRY=0` | A Telegram "too many requests" answer is retried once after the short wait Telegram asks for. | No retry; the answer is reported as failed. |
| `MCMATE_VOICE_WARM_ON_JOIN=0` | The local voice models load when a person joins the voice channel. | They load at the first speech. |

## Start, stop and the command line

| Switch | Default | With the switch |
|---|---|---|
| `MCMATE_START_KEEP_BRIDGE=1` | A foreground `mcmate start` stops the voice bridge it started when the supervisor exits. | The bridge keeps running. |
| `MCMATE_BRIDGE_HEALTH_REQUIRED=0` | A bridge that is alive but has not answered `/health` with its own process id yet is reported as `starting`. | It is reported as `started`, and a `/health` answer without a process id is accepted. |
| `MCMATE_STOP_WAIT_UNHEALTHY=0` | `mcmate stop` gives a supervisor that does not answer `/health` (it is closing or still starting) the full wait. | Such a supervisor is stopped at once. |
| `MCMATE_STOP_GRACE_SEC` | The wait is the sum of the safe quit, the session summary and the session-end hook, at least 150 seconds. | The number of seconds you give (`20` is the old value). |
| `MCMATE_CONFIG_CHECK=warn` | The supervisor does not start when the settings fail the schema check; it prints the file and the field. | The errors are printed as warnings and the supervisor starts. |
| `MCMATE_CONFIG_UNVALIDATED=1` | `mcmate config set` writes nothing when the settings schema cannot be loaded. | It writes without the schema check and prints a note. |
| `MCMATE_DOCTOR_VOICE_NODE_LEGACY=1` | `mcmate doctor` asks for Node 24.17 only when the Discord voice channel is configured. | It asks for it whenever the settings have a `voice` section. |
| `MCMATE_DOCTOR_VOICE_ASSETS=0` | `mcmate doctor` prints the voice lines (voice.stt, voice.kws, voice.tts, voice.cloud). | The lines are skipped. |
| `MCMATE_DOCTOR_LEDGER_WRITE_CHECK=0` | With a budget set, `mcmate doctor` also tests whether the spend ledger can be written. | Only reading the ledger is checked. |
| `MCMATE_LOGS_DELETE_MCP=0` | `mcmate logs --delete` also deletes old MCP server logs. | The MCP server's logs are kept. |
| `MCMATE_SESSION_SUMMARY_DIR` | Session summaries are written beside the supervisor log when that log was moved with `MCMATE_SUPERVISOR_LOG` (the container image does this), otherwise to the default log folder. | The folder you name, in any layout. |
| `MCMATE_BRIDGE_OWNER_WATCH=0` | The voice bridge closes itself when the supervisor or event hub it was started for is gone. | The bridge keeps running until it is stopped. |
| `MCMATE_MCP_STDIN_PIPE=0` | `mcmate mcp` asks the MCP server to stop by closing its input, so the bot leaves the game cleanly on every system; a server still alive after `MCMATE_MCP_STOP_GRACE_SEC` seconds (default 10) is stopped. | The older wiring: the stop signal is passed on at once. |
| `MCMATE_MCP_STDIN_EXIT=0` | The MCP server shuts down (the bot leaves the game) when its input pipe is closed, which is how it learns that its harness is gone. | The end of the input is ignored; the server runs until it is stopped. |
| `MCMATE_PLUGIN_BRIDGE_REVIVE=0` | Plugin mode: when the event hub runs but its voice bridge is gone, `mcmate plugin service start` starts the bridge again. | The command answers `running` and leaves the bridge stopped. |
| `MCMATE_SIGHUP_SHUTDOWN=0` | SIGHUP (a closed terminal or a lost remote session) starts the supervisor's safe exit, like SIGINT and SIGTERM. | SIGHUP ends the supervisor at once, without the safe exit. |
| `MCMATE_MS_CACHE_LEGACY=1` | Microsoft account: the bot's MCP server opens the sign-in cache that `mcmate login` wrote: the folder `MCMATE_MS_CACHE_DIR`, else `server.microsoftLogin.cacheDir`, else `data/ms-cache/` (a relative folder is relative to the install folder), with file names from `server.username`, else a fixed default. | The older folder and file names, which can miss the cache that `mcmate login` wrote. Deprecated: removed in the next release. |
| `MCMATE_AUTO_MODEL_LEGACY=1` | `model: "auto"` of a role on an Anthropic API key or Claude login (claude-agent) becomes a model id before the player or the advisor starts: the recommendation from the cached model list (`mcmate models`), else the role default (`claude-haiku-5-5` for the player, `claude-sonnet-5-5` for the advisor). The supervisor log names the choice. | `auto` is passed on as it is, and the Anthropic API refuses it. |

## Event delivery in plugin mode

| Switch | Default | With the switch |
|---|---|---|
| `MCMATE_WAKER_DEDUPE=0` (harness) | The class 1 plugin claims an event on the hub before it prompts the model. | No claims: an event can reach the model through the plugin and through `wait_for_events`. |
| `MCMATE_WAKER_CLAIM_EPOCH=0` (harness) | Requests to the hub carry the hub's start id, so event numbers of an earlier hub start are not mixed up. | The older request form without it. |
| `MCMATE_WAKER_LEASE=0` (harness) | The plugin takes a short lease, confirms after the prompt went out, and releases the event when it gives up. | The event is marked as delivered before the prompt goes out (no lease, no confirmation). |
| `MCMATE_WAKER_RETRY=0` (harness) | A failed prompt is tried again up to 5 times. Then the plugin releases the event on the hub, so `wait_for_events` can deliver it, and keeps trying every 30 seconds. | No retry and no release. |
| `MCMATE_WAKER_GIVE_UP_DROP=1` (harness) | After 5 failed tries the plugin keeps the event in its own queue: one more try every 30 seconds and when the next event comes in. | The event is dropped from the plugin's queue after the fifth try and left to `wait_for_events`, which the model does not call while a plugin delivers events: the event can stay undelivered. |
| `MCMATE_HUB_EPOCH_RESET=0` | The hub tells a client with a cursor from an earlier start to begin again at once. | The older long-poll answer; such a client waits. |
| `MCMATE_HUB_IDLE_EXIT_MIN` | The event hub shuts down when no plugin or MCP server has asked it for events for 30 minutes; the bridge it started closes too. | Another number of minutes; `0` never (old behaviour). |
| `MCMATE_HUB_CLAIM_REQUIRE_EPOCH=1` | A claim without a start id is accepted (older plugins keep working). | Strict: such a claim records nothing, so an older plugin no longer prevents double delivery. |
| `MCMATE_PLUGIN_HUB_LEGACY=1` | The MCP server sends the start id to the hub, follows its reset answer and keeps events another consumer holds. | The older requests of the MCP server's hub client. |
| `MCMATE_WAIT_LEGACY=1` | Class 1 harnesses end their turn; `wait_for_events` returns at once while a plugin polls the hub. | `wait_for_events` always waits and there are no delivery claims. |

## Minecraft knowledge library

What the library is and how it is downloaded: [Minecraft knowledge library](knowledge.md).

| Switch | Default | With the switch |
|---|---|---|
| `MCMATE_KNOWLEDGE_OFFLINE=1` | When nothing in the local library matches a question, `minecraft_lookup` fetches one matching minecraft.wiki page and keeps it. | The tool answers from the local library only and never contacts the wiki; its notes say that online fetch is off. `mcmate knowledge update` and a wiki address given to `minecraft_library_add` still go online. |
| `MCMATE_DOCTOR_KNOWLEDGE=0` | `mcmate doctor` prints the library lines (`knowledge.game`, `knowledge.wiki`). | The lines are skipped. |
| `MCMATE_KNOWLEDGE_DIR` | The library is `data/knowledge/` in the install folder. | The folder you name; a relative path is relative to the install folder. A folder outside the install folder is not part of Colab snapshots. |
| `MCMATE_JAVA` | The game data generator runs `java` from `PATH`, unless `--java` names another program. | The Java program you name, when `--java` is not given. |

## Update notice

`mcmate start`, `mcmate status` and `mcmate doctor` look up the newest release and print one line when yours is older (see [Update](setup.md#update)). Setting any of the switches below, or running in CI or in a test, turns the automatic check off. `mcmate update` is an explicit request and ignores them.

| Switch | Default | With the switch |
|---|---|---|
| `MCMATE_NO_UPDATE_CHECK=1` | The update notice is on: at most one request a day, 2 seconds at most, silent when offline. | Off. Any value except empty, `0`, `false`, `no` or `off` counts. The install's `.env` is read too. |
| `NO_UPDATE_NOTIFIER` | The update notice is on. | Off, with any value that is not empty (the name other command-line tools use). |

The check is also off by itself when `CI` is set (not empty, not `false` or `0`), or any of `CONTINUOUS_INTEGRATION`, `GITHUB_ACTIONS`, `BUILD_NUMBER`, `RUN_ID`, `TF_BUILD` is set, and in tests (`NODE_TEST_CONTEXT` set, or `NODE_ENV=test`).

## Removed switches

These switches only brought back behaviour from before release 0.1.0 and are no longer read. When one is still set, mcmate prints one warning line for it at start and uses the default.

| Switch | Now |
|---|---|
| `MCMATE_STOP_GATE` | The stop gate is always on. |
| `MCMATE_STOP_GATE_ANY_MESSAGE_OPENS` | After a stop, only a new request from a verified person gives the actions back. |
| `MCMATE_STOP_TO_MODEL` | A stop is always handled without the model. |
| `MCMATE_STOP_LEGACY` | The supervisor uses the shared stop rule. |
| `MCMATE_STOP_WORDS_LEGACY` | The voice bridge uses the shared stop rule. |
| `MCMATE_BRIDGE_STOP_RAW_TEXT` | The bridge sends the plain stop word to the supervisor. |
| `MCMATE_BRIDGE_STOP_AFTER_COMMANDS` | A stop is checked before voice and text commands. |
| `MCMATE_BRIDGE_LEGACY_ORDER` | The bridge handles a stop first. |
| `MCMATE_GAME_COMMAND_TEXT_LEGACY` | In-game requests are read from the player's own message. |
| `MCMATE_STOP_QUEUE` | A stop drops the sender's queued requests. |
| `MCMATE_STOP_QUEUE_CHAT` | A stop also drops queued requests from chat channels. |
| `MCMATE_BRIDGE_STOP_UNVERIFIED_OK` | A stop that the supervisor did not verify counts as failed. |
| `MCMATE_PLUGIN_GUARD_STEPS_LEGACY` | A `run_skill` call with nested steps counts as an action. |
| `MCMATE_PERMISSION_WINDOW_LEGACY` | `grant_permission` and giving items away are accepted only in the name of a verified person whose own request is part of the running model turn and is at most 5 minutes old; a greeting, a "stop" and a "quit" do not count. |
| `MCAI_PERMISSION_WINDOW_LEGACY` | Plugin mode: `grant_permission` needs a request by the granter on Discord, voice or a chat channel in the last 5 minutes; in-game chat does not count. |
| `MCMATE_GAME_GRANT_WINDOW` | An in-game whisper or mention never opens the window for `grant_permission` or for giving items away. |
| `MCMATE_LOCKS_LEGACY_SHAPES` | The permission locks read every input form that `run_skill` accepts. |
| `MCMATE_COMPOSITE_LOCKED_STEPS` | A learned or generated composite skill may not hold a step that a lock decides on. |
| `MCMATE_GUEST_TOOLS_LEGACY` | A turn that only a guest asked for may use the chat tools only (with `permissions.guests` `basic` also the read-only status tools). |
| `MCMATE_ROLE_GATE_ADVISOR` | The role permissions `advisor` and `research` are applied. |
| `MCMATE_APPROVAL_PLAN_BIND` | An approval or follow-up message is bound to the advisor's current plan; it starts no new advisor call. |
| `MCMATE_EVENT_NO_KEY` | The supervisor accepts `POST /event` and `POST /shutdown` only with the local event key in the `x-mcmate-event-key` header. |
| `MCMATE_SAY_REQUIRE_KEY` | The bridge accepts `POST /say` only with the local event key in the `x-mcmate-event-key` header. |
| `MCMATE_START_FULL_ENV` | `mcmate start` gives the supervisor only the keys of the providers that a role uses. |
| `MCMATE_BRIDGE_FULL_ENV` | The voice bridge gets only the tokens of the open channels and the keys of the selected voice provider. |
| `MCMATE_HUB_FULL_ENV` | Plugin mode: the event hub gets only the advisor provider's key. |
| `MCMATE_MCP_ENV_LEGACY` | The MCP server gets only its own settings and mcmate's local event keys. |
| `MCMATE_TTS_FULL_ENV` | The local text-to-speech process gets only Python and model cache variables. |
| `MCMATE_SERVICE_HOOK_FULL_ENV` | The plugin's service hook never passes the harness's API keys to the mcmate service. |
| `MCMATE_CHILD_HOST_ENV` | Marker variables left by a desktop app, an editor extension or a remote session, and variables that would switch the Claude child process to another provider or login, are never passed to child processes. |

## Renamed

These variables now have English names. The old name still works until the next release: when only the old name is set, mcmate prints one warning line for it at start and uses its value. When both are set, the new name wins. The local key headers were renamed the same way: `x-mcai-olay` is now `x-mcmate-event-key` and `x-mcai-iptal` is now `x-mcmate-cancel-key`. In this release the servers still accept the old header (with one warning line) and mcmate sends both.

| Old name | New name |
|---|---|
| `MCAI_OLAY_ANAHTARI` | `MCMATE_EVENT_KEY` |
| `MCAI_IPTAL_ANAHTARI` | `MCMATE_CANCEL_KEY` |
| `MCAI_OLAY_URL` | `MCMATE_EVENT_URL` |
| `MCAI_LOG_DIR` | `MCMATE_LOG_DIR` |
| `MCAI_STATE_FILE` | `MCMATE_STATE_FILE` |
| `MCAI_OTURUM_ETIKETI` | `MCMATE_SESSION_LABEL` |
| `MCAI_GERCEK_IZIN` | `MCMATE_REAL_SERVER_PERMIT` |
| `MCAI_BAGLANTI_KILIDI` | `MCMATE_CONNECTION_LOCK` |
| `MCAI_GUVENLI_CIKIS` | `MCMATE_SAFE_QUIT` |
| `MCAI_GUVENLI_CIKIS_KAPANIS_SN` | `MCMATE_SAFE_QUIT_CLOSE_SEC` |
| `MCAI_SAVAS_ETIKETI_SN` | `MCMATE_COMBAT_TAG_SEC` |
| `MCAI_KENDI_CIKIS` | `MCMATE_SELF_QUIT` |
| `MCAI_KENDI_CIKIS_BUTCE` | `MCMATE_SELF_QUIT_BUDGET` |
| `MCAI_KENDI_CIKIS_PENCERE_SN` | `MCMATE_SELF_QUIT_WINDOW_SEC` |
| `MCAI_KENDI_CIKIS_KRITIK` | `MCMATE_SELF_QUIT_CRITICAL` |
| `MCAI_KENDI_CIKIS_BEKLE_SN` | `MCMATE_SELF_QUIT_WAIT_SEC` |
| `MCAI_SETBACK_OLAY` | `MCMATE_SETBACK_EVENT` |
| `MCAI_SETBACK_BEKCI` | `MCMATE_SETBACK_GUARD` |
| `MCAI_SETBACK_YOKLAMA` | `MCMATE_SETBACK_POLL` |
| `MCAI_SETBACK_SU_CIKIS` | `MCMATE_SETBACK_WATER_EXIT` |
| `MCAI_SETBACK_SU_REFLEKS_ESKI` | `MCMATE_SETBACK_WATER_REFLEX_LEGACY` |
| `MCAI_SESSIZLIK_SU_DELME` | `MCMATE_LOGIN_QUIET_WATER_ESCAPE` |
| `MCAI_LOOK_DEBUG_HALKA` | `MCMATE_LOOK_DEBUG_RING` |
| `MCAI_LOOK_DEBUG_SENKRON` | `MCMATE_LOOK_DEBUG_SYNC` |
| `MCAI_YEMEK_PISIR` | `MCMATE_FOOD_COOK` |
| `MCAI_YEMEK_ESKI` | `MCMATE_FOOD_LEGACY` |
| `MCAI_SPIDER_ESIK_ESKI` | `MCMATE_SPIDER_THRESHOLD_LEGACY` |
| `MCAI_SOHBET_BASTIRMA_ESKI` | `MCMATE_CHAT_SUPPRESS_LEGACY` |

## Older switches that affect safety

These switches are older than release 0.1.0. The table lists the older switches that turn off or loosen a check on who may ask the bot for what, on "stop" and "leave the game", on spending, or on what is sent where; one of them (`MCMATE_PROTECT_MOVE_LEGACY=1`) only makes a check stricter. Older switches that are not in the table are diagnostic, measurement or tuning switches (speech recognition, the advisor, model providers) or belong to the in-game behaviour code (movement, fair play, the safe quit); they are described in the source.

| Switch | Default | With the switch |
|---|---|---|
| `MCMATE_EMERGENCY_QUIT=0` | A verified person's "leave the game" is handled without the model: the running job is cancelled and the supervisor shuts down. | The supervisor does not look for the phrase; the message reaches the model as an ordinary message. |
| `MCMATE_NOTIFY_UNVERIFIED_FRIEND=1` | An in-game whisper or mention is passed on as a friend's message only when the name is on the friends list and the MCP server has verified the sender's identity. | The name alone is enough: a message from a player who uses a friend's name is passed on to the text channel and to the model. The model still gets it marked as untrusted game chat. Deprecated: removed in the next release. |
| `MCMATE_PROTECT_MOVE_LEGACY=1` | In a safe zone (`safeZones`) the MCP server refuses digging, placing and interacting; walking into the zone and looking at it are allowed. | Every action that targets a position in the zone is refused, walking and looking included. The switch only makes the zone stricter. Deprecated: removed in the next release. |
| `MCAI_GRIEF_ESYA=0` | On the strict server profile the MCP server refuses to use or place lava, fire and explosives, whatever the plan says. | No such check. Deprecated: removed in the next release. |
| `MCMATE_REQUIRE_GAME_NAME=0` | With a Microsoft account on a remote server, the supervisor does not start until the account's in-game name is known (`mcmate login` writes it), so the name can be compared with the accounts the bot must never use. | It starts with the name unknown; that comparison cannot be made for the account. Deprecated: removed in the next release. |
| `MCAI_SERVER_LOGIN_CHAT_LEGACY=1` | On a server with a login plugin, only lines from the server make the bot send its `/login` or `/register` command; player chat is skipped, and a "wrong password" line before the bot's first attempt is ignored. | Every line counts: a player's chat line can make the bot send the command, or end the login with a "wrong password" text. Deprecated: removed in the next release. |
| `MCMATE_GATEWAY_BUDGET_GATE=0` | A player behind the translation gateway: the hourly player limits (`budgets.player.maxCallsPerHour`, `budgets.player.maxUsdPerHour`) and the daily and monthly budgets are checked before each call to the provider. | The gateway passes every call on without a check. The supervisor's own counting remains: the hourly limit after each model answer, the budgets when a turn ends. Deprecated: removed in the next release. |
| `MCMATE_HOURLY_MIDTURN=0` | The hourly player limit is also checked while a turn runs, after each model answer; at the limit that stops everything, the running turn is cut. | The limit is checked only when a turn ends; one long turn can pass it. Deprecated: removed in the next release. |
| `MCMATE_PLUGIN_BUDGET_LEGACY=1` | Plugin mode: `wait_for_events` and `plugin_status` calls are counted apart from the hourly tool-call limit, so a model that waits does not use up its actions. | Every passive call counts toward the hourly limit again; a waiting model can lock out its own next action. Deprecated: removed in the next release. |
| `MCMATE_RESEARCH_DNS_FAIL_OPEN=1` | The researcher's web fetch is refused when the host name cannot be resolved, resolves to nothing or is not resolved within 3 seconds. | Such an address is no longer refused at this check (a name that resolves to a local or private address still is). A name that resolves late can then reach a local address: diagnosis only. Deprecated: removed in the next release. |
| `MCMATE_GROUP_VOICE_ANYONE=1` | In a group chat of a chat channel, a voice note is transcribed only when its sender is a person from the settings (`people[].identities`); other members' voice notes are dropped. | Every member's voice note goes to speech-to-text. Deprecated: removed in the next release. |
| `MCMATE_TELEGRAM_CAPTURE_NO_CODE=1` | With `ownerCapture` on in the Telegram settings and no allowed user yet, the bot links only the account that sends `/start` with the one-time code. The code is the value of `MCMATE_TELEGRAM_CAPTURE_CODE` or, without it, a random code printed on the terminal. | No code: the first account that sends `/start` to the bot is linked and may then message it. Deprecated: removed in the next release. |
| `MCMATE_TELEGRAM_API_BASE` | Not set: the Telegram channel talks to `https://api.telegram.org`. | A URL: every Bot API request goes to that address instead, and each request carries the bot token. Only `https` is accepted, or `http` on a loopback address. Meant for tests and a local proxy. |
| `MCMATE_KEEP_NEWLINES=1` | Line breaks in a message from a chat channel are turned into spaces, so a message cannot contain a line that looks like another sender's. | Line breaks are kept. Deprecated: removed in the next release. |
| `MCMATE_REPLY_FALLBACK_DISCORD=1` | An answer to a request from a chat channel goes back to that chat. When the channel is not running, or the request has expired and the answer names no chat, the answer is refused. | The older behaviour: such an answer falls back to Discord, so a text meant for a private chat can be posted in the shared channel. Deprecated: removed in the next release. |
| `MCMATE_WINDOW_EXTEND=1` | After a wake word, a person's speech counts as meant for the bot for a fixed time; speech inside that window does not extend it. | Every sentence inside the window starts it again, so a conversation between people in the voice channel can keep going to the model. Deprecated: removed in the next release. |

## Tools for contributors

| Switch | Default | With the switch |
|---|---|---|
| `MCMATE_LEAK_GATE_WALK=1` | `tools/leak-gate.mjs` reads the files git knows about. | It walks the folder instead (ignored files are read too). |
| `MCMATE_LEAK_GATE_NO_COMPOUND=1` | `tools/leak-gate.mjs` also reports credentials assigned to a compound name (an environment-style line, a quoted field) and bearer headers. | Those two rules are off; the provider key patterns stay on. |
| `MCMATE_LEAK_GATE_EXT_ONLY=1` | The leak gate also reads small text files whose extension is not on its list. | Only files with a listed extension are read. |
| `MCMATE_REF_GATE_NO_MOVED=1` | `tools/ref-gate.mjs` reports references from the root to a package folder that was moved without a new name. | That rule is off. |
| `MCMATE_VENDOR_FETCH_ATTEMPTS` | `npm run vendor:stack` tries each archive download 3 times. | `1` to `10` attempts (`1` = no retry). |
