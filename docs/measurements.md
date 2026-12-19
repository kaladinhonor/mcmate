**English** | [Türkçe](measurements.tr.md)

# Measurements

This page collects the measurements made while mcmate was developed: task time, token use and cost, memory, voice latency and anti-cheat flags. It is **not a benchmark and not a new measurement**. Each number is one development run, and the page says where it was taken and what it cannot show. The list of things we did not measure is at the end.

## How to read these numbers

- **One run each.** Most runs were done once. There are no repeats and no confidence intervals. The same model pair finished one goal in 26.8 minutes in one run and did not finish it in another, so a difference of a few minutes between two runs says little.
- **Same world, different luck.** The runs used the same world and calendar, but animal and spawn luck differ from run to run.
- **Cost is API-equivalent USD.** On a subscription the same use counts against your quota instead.
- **Scaling is a guess.** Numbers per hour come from runs of 12 to 31 minutes, multiplied. The prompt cache cools after about 5 minutes of silence, so a real hour can cost more or less.
- **Voice numbers use synthetic speech**, not human voices. All of them are for the Turkish local models.
- **You cannot reproduce them from this repository.** The measuring scripts and the raw data are development tools that are not part of the open repository.
- **Model names** are the names in our logs ("Haiku 5.5", "Sonnet 5.5", "DeepSeek v4.1 flash").

## Where we measured

| Series | Date (2026) | Where | What |
|---|---|---|---|
| A | 16-17 December | Local | Task runs with three model set-ups, 30 minutes each |
| B | 17-18 December | Local | Task runs with Haiku and Sonnet; voice latency and accuracy |
| C | 18 December | Local | Harness plugins (Command Code, DeepSeek Harness), 12 minutes each |
| D | 18 December | Google Colab, and the same run again locally | A 31-minute game on Linux, memory, voice loading |

- **Local** is one Windows computer (8 GB RAM, 12 logical cores, no GPU) with a local Paper 26.3 test server, GrimAC 2.3.74 and AuthMe, the strict local profile and a friend's bot present.
- **Google Colab** is a High-RAM runtime (8 cores, about 50 GB, Ubuntu 24.04, Temurin 25) with Paper 26.3 and GrimAC.

## Task success and time

Scenario S1: make stone tools, build a furnace and cook 5 meals within 30 minutes, with 4 requests from friends. Times are minutes from the start.

| Run | Set-up | Stone tools / furnace / 5 cooked | Tool calls (per hour) | Tool error rate | Skill success |
|---|---|---|---|---|---|
| A1 | Haiku 5.5 player, Sonnet 5.5 advisor; supervisor | 5.5 / 16.5 / not done (3 cooked), 31 min | 148 (289) | 12.6% | 69% (37 of 54) |
| A2 | DeepSeek v4.1 flash (free); OpenCode plugin, no advisor | 2.3 / 4.0 / 6.5, 30 min | 129 (256) | 14% | 67% (37 of 55) |
| A3 | DeepSeek player and advisor; supervisor, advisor had a fault | 3.8 / 5.1 / 8.8 | 173 (338) | 16.1% | 71% (77 of 108) |
| A4 | Same, advisor fixed | 6.5 / 7.6 / 22.3 | 153 (296) | 18.8% | 67% (62 of 92) |
| A5 | Same, plus pacing settings (urgent interrupt, turn limit, advisor 90 s) | 4.1 / 4.3 / 8.3 | 117 (225) | 10.7% | not recorded |
| B1 | Haiku player, Sonnet advisor; no other load | 7.3 / 7.3 / 26.8, goal done | not recorded | not recorded | not recorded |
| B2 | Haiku player, Haiku advisor | 5.8 / 6.1 / not done, goal not done | not recorded | not recorded | not recorded |
| D1 | Colab (Linux), Haiku and Sonnet | stone tools 17.5, furnace 19.5, 1 cooked; goal not done (the bot fell into a lake) | 142 | 10% | job success 15 of 36 |
| D2 | Local (Windows), same as B1 | 7.3 / 7.3 / 26.8 | 135 | 10.2% | job success 16 of 36 |

Limits:

- A1 and B1 are the same model pair. A1 did not finish the goal (16.5 minutes to the furnace, 3 meals); B1 did (26.8 minutes). That gap shows how much one run can vary.
- The free DeepSeek model hit its usage limit after about 16 minutes (run A2).
- There is **no** success rate over many runs or many models.

## Tokens and cost

| Measurement | Number | Run | Where |
|---|---|---|---|
| Hourly cost, A1 (player $0.116 + advisor $0.138 = $0.254 in 30 minutes) | about $0.50 per hour; on a subscription about +2.9 points of the 5-hour quota | Haiku 5.5 + Sonnet 5.5 | Local |
| Hourly cost, B1 and B2 | $0.475 per hour and $0.337 per hour (advisor $0.153 per hour against $0.014 per hour) | Haiku + Sonnet, Haiku + Haiku | Local |
| Hourly cost, D1 | $0.388 per hour ($0.198 in 31 minutes) | Haiku + Sonnet | Colab |
| Recorded total of the Colab trials with a personal key | $0.267 (limit $5) | all Colab trials | Colab |
| Tokens, A1 (input / output / cache read / cache write) | 438 / 34,660 / 7.57 M / 146 k | 31 minutes | Local |
| Tokens, A2 | 132,516 / 26,255 / 6.51 M / 0 | 30 minutes | Local |
| Tokens, A3 and A4 (input / output / cache read) | 144,548 / 47,905 / 7.29 M and 74,276 / 25,865 / 3.96 M | 30 minutes each | Local |
| Tokens, Command Code plugin | 84 calls, 4.66 M input / 20.9 k output; the `wait_for_events` loop sends the context again on every turn | 12 minutes, DeepSeek v4.1 flash | Local |
| Tokens, DeepSeek Harness plugin | 74.6 k input + 1.99 M cache read / 14.8 k output | 12 minutes, same model | Local |
| Cost of one advisor call | about $0.013 to $0.014; warm cache 1,644 tokens (0 or 853 in an earlier run) | Sonnet 5.5 | Local |
| DeepSeek cost (Command Code and gateway) | not measured: no price is returned, so the cost counts as unknown | DeepSeek v4.1 flash | Local |

Limits: hourly figures are 30-minute or 12-minute runs scaled up. No 24-hour or 72-hour spend was measured.

## Memory and CPU

| Measurement | Number | Where |
|---|---|---|
| Voice bridge idle, old (speech models loaded at start) | 520 MB working set, 563 MB private memory | Local (Windows) |
| Voice bridge idle, lazy loading | 59 to 60 MB working set, 30 MB private memory | Local (Windows) |
| Extra memory with the wake word model on | +139 MB RSS | Local |
| Wake word CPU | 7.2% (text path 11.2%) | Local |
| Voice RSS on Linux | 87 -> 229 -> 348 MB, peak 370 MB, 321 MB after unloading (Windows: 56 -> 228 / 387, 78 MB after unloading); bridge about 116 MB | Colab |
| Server memory peak and load average peak | 4.2 GB and 2.22; TPS 20.0; MSPT 3.8 to 6.2 ms, over 31 minutes | Colab |

Limits: after unloading, Linux keeps 321 MB and Windows 78 MB; we have not explained the gap. There is **no** 24-hour memory or CPU curve.

## Voice latency and accuracy

| Measurement | Number | Where |
|---|---|---|
| Speech-to-text, cold / warm | 2,659 ms / 194 ms | Local, CPU, `seda-v0.2` (Turkish) |
| Text-to-speech first sound, cold / warm | 5,543 ms / 523 ms | Local, EMA Lightning (Turkish) |
| Speech-to-text plus text-to-speech, no warm-up / warmed with a voice / warm | 8,202 ms / 3,594 ms / 717 ms; the first answer from cold takes 3.6 to 8 s | Local |
| Speech-to-text error rate (20 sentences, synthetic) | WER 5.9%, CER 1.5%; latency p50 198 ms, p95 295 ms | Local |
| Text-to-speech latency | EMA p50 509 ms; the online voice (edge) about 2.08 s | Local |
| Speech-to-text and wake word load time | 2,873 ms and 3,000 ms (Windows 4.7 to 4.8 s) | Colab |
| Discord login / joining the voice channel | 1.4 to 1.6 s / about 1 s | Colab |
| Wake word: missed / false triggers (678 negative clips) / triggers in a 10-minute stream | 8.3% / 0 / 0 (text path: 13.3% / 12 / 4); trigger delay median 0.84 s, p90 1.62 s | Local, synthetic set (300 positive, 678 negative clips, 3 text-to-speech voices) |
| "Bot stop" wake word missed | 16 of 48 (text path 40 of 48) | Local, synthetic |
| "Stop" cancel without a model | 4 ms (A1), 7 ms (Linux and Windows), 8 to 31 ms (DeepSeek runs), 9 to 14 ms (Command Code, MCP), 11 to 56 ms (DeepSeek Harness) | Local and Colab |
| Event to first action, p50 / p95 | 1.3 / 4.1 s (A1); 3.4 / 4.4 s (A2); 3.6 / 40 s (A5) | Local |
| Event to reply on the bridge, p50 / p95 | Command Code 7.9 / 65.4 s; DeepSeek Harness 17.7 / 87.3 s | Local, 12 minutes |
| First speech, p50 | 91.4 s (Linux) / 91.6 s (Windows) | Colab / Local |

Limits: every wake word and error rate number comes from **synthetic speech**; none was checked with human voices. Cloud voice (Gemini, Chirp, ElevenLabs) was skipped because no keys were available. Text-to-speech was not installed on Colab.

## Reliability and anti-cheat

| Measurement | Number | Where |
|---|---|---|
| GrimAC flags / kicks / deaths, 31 minutes on Linux | 0 / 0 / 0 | Colab, Haiku + Sonnet |
| The same, B1 | 0 / 0 / 0 | Local |
| A1 | TimerLimit x11, no kick; some of it may come from the whole test suite running at the same time | Local |
| DeepSeek runs | A3 GroundSpoof x2, Simulation x2; A4 FastBreak x1; A5 PositionBreakA x1, Simulation x2; kicks and deaths 0 | Local |
| Full Grim test suite | 51 of 51 pass | Local |
| Command Code / DeepSeek Harness, 12 minutes | Grim 1 (PositionPlace) / 0; kicks 0; deaths 0 | Local |

Limits: Grim was measured only on a local Paper server and on Colab, never on a real, busy server. The longest run was about 31 minutes.

## Tests

On a clean clone in Colab (Node 24.24.0, root): `vendor:stack` 34 s, `npm ci --include=dev` 13 s, build 3 s, `npm test` 70 s. Results (passed / failed / skipped): MCP 556 / 0 / 3, supervisor 835 / 0 / 11, voice 240 / 0 / 1, tools 535 / 0 / 3. The same on Node 26.15.1 as a user who is not root gave the same counts. CI runs unit and contract tests against fakes, not a live Minecraft server.

## Not measured

- A 24-hour memory and CPU curve.
- 72 hours of continuous play. The longest run was about 31 minutes.
- A task success rate over several models and many repeats.
- A comparison with other projects, for example Mindcraft.
- Anti-cheat behaviour on a real, busy server, and on anti-cheat plugins other than GrimAC.
- Wake word and speech recognition with human voices; cloud voice; text-to-speech on Colab.
- Total spend over 24 or 72 hours.
- The cost of models that return no price (for example DeepSeek through Command Code or the gateway).
- Live play on macOS.
