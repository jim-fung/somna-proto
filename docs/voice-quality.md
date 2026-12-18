# Voice quality in V1

## Local comparison on 18 December 2026

**Keep manual review available.** Automatic recognition preserved more of the language switches in this small synthetic sample. One of eight mixed recordings still lost an entire clause. Every occurrence of the name Noor needed correction. This is development evidence for R16. The same examples informed tuning, so these numbers cannot predict accuracy on waking voices.

### Method

We compared commit `bf2632c` with the revised `packages/ai` implementation on the same local WebM/Opus files. The real `VoiceAnalysis` service ran transcription and acoustic description as separate requests, one clip at a time. No personal recordings or remote analysis services were used.

We made two fictional sentence pairs with macOS `say`. The vertical bar marks where the two parts join. Each pair yielded four language orders by combining the first and second parts.

| Pair | English | Dutch |
| --- | --- | --- |
| Bridge | In my dream I followed Noor &#124; across a narrow bridge to the blue house. | In mijn droom volgde ik Noor &#124; over een smalle brug naar het blauwe huis. |
| Kites | When Mila opened the window she saw &#124; three red kites above the empty station. | Toen Mila het raam opende zag ze &#124; drie rode vliegers boven het lege station. |

- **Bridge** used Samantha and Xander at 143 words per minute. Each order had a regular take, a copy lowered by 22 dB and a regular take with 1.2 seconds of silence at the join.
- **Kites** used Daniel and Ellen at 157 words per minute. Each order had a regular take.
- FFmpeg trimmed exterior silence from each part before joining mono 16 kHz PCM and encoding as Opus at 48 kb/s. Only the gap variants had added silence. The 16 speech clips totalled 67.94 seconds and 384,149 bytes. Reduced gain simulates a quiet input. It cannot reproduce a whisper, a sleepy speaker or microphone noise. Language changes also changed the synthetic speaker.
- Six additional controls covered four seconds each of silence, white noise and a 440 Hz sine wave, the initial 260 ms of English speech, very faint speech (−55 dB) and overload (+30 dB, about 75% clipped). These are scored separately.

### Automatic transcription

We lowercased words, ignored punctuation and kept numerals distinct from words. Word error rate (WER) counts substitutions, deletions and insertions divided by the reference word count. Omissions count deleted words in a minimum-edit alignment, preferring fewer deletions on ties. Each direction has 56 reference words across four clips.

| Input | Prior WER | Revised WER | Omissions before → after |
| --- | ---: | ---: | ---: |
| English | 5.4% | 5.4% | 0 → 0 |
| Dutch | 7.1% | 7.1% | 0 → 0 |
| English to Dutch | 50.0% | 19.6% | 19 → 7 |
| Dutch to English | 48.2% | 10.7% | 23 → 1 |
| Both mixed directions | 49.1% | 15.2% | 42 → 8 |
| All speech | 27.7% (62/224) | 10.7% (24/224) | 42 → 8 |

The six mixed bridge takes retained both parts after the change. The English-to-Dutch kites take returned only “3 rode vliegers boven het lege station.” The reverse direction rendered “three red kites” as “3 redpipes”. One-way language selection is still useful to check separately. With the explicit language set on the four matching monolingual takes, English had 3 errors and no omissions (5.4% WER), Dutch had 9 errors including 3 omissions (16.1% WER).

Automatic mode can redetect the language across sustained pauses with shorter phrases on either side. Quiet input uses a bilingual prompt that names the languages. A short continuous recording with unusually few recognized words can receive one extra local pass at reduced gain. That pass has a three-second timeout and must preserve the initial words as a prefix or suffix while adding at least two words. This can still add incorrect words. The source audio, playback and tone levels stay unchanged. Explicit language selection bypasses these strategies.

### Withheld results and tone

Previously white noise produced “It was a beautiful day.” and a steady tone produced “(Bell)”. Both also received “Even volume, almost no pauses.” The overloaded take produced a degraded transcript. A shared signal check now screens for too little audible variation or severe clipping before either analysis. Short, faint and silent controls still yielded no suggestion. **All six controls returned neither words nor tone.** A variable background sound may still defeat this check.

All 16 speech clips received acoustic descriptions. The four attenuated takes alone included “mostly quiet” and the four inserted pauses alone yielded “a few pauses”. The remaining takes described almost no pauses. These are observations about recorded level and timing. A change in the microphone or gain can change the description. Keep feelings self-reported and every tone subject to the user's decision.

### Time and memory

Measurements used an Apple M5 Pro with 48 GiB of memory, Bun 1.4.4, FFmpeg 9.0.2 and whisper.cpp 1.9.4 with Metal. The multilingual `ggml-small.bin` model measured 487,601,967 bytes, SHA-256 `1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b`.

| Local analysis | Prior median | Revised median | Revised maximum |
| --- | ---: | ---: | ---: |
| Automatic transcription, all speech | 543 ms | 550 ms | 982 ms |
| Automatic transcription, mixed only | 515 ms | 888 ms | 982 ms |
| Acoustic description, all speech | — | 27 ms | 34 ms |

Timing spans the service call through FFmpeg and final result. Additional local passes cost time on mixed clips. One run per file cannot establish tail latency. A separate `/usr/bin/time -l` observation of one Whisper process on the regular English-to-Dutch bridge clip recorded 887,013,376 bytes maximum resident memory (846 MiB). This excludes Bun, simultaneous jobs and client costs.

### Provisional targets and remaining evidence

For the next comparable short-clip run on this machine, aim for WER under 10% per monolingual group and under 20% per mixed direction, no dropped clauses, zero suggestions on all six controls and correct quiet and pause indications on all eight altered takes. The missing English clause and explicit Dutch results already show where these targets are unmet. Allow a median of 750 ms for automatic final transcription across all speech, 1.5 seconds per short clip, 100 ms per tone and 1 GiB resident memory per recognizer. These round numbers leave headroom over the observed local costs. They are provisional comparison points.

Before broader use, collect separate, consented readings of fictional material from bilingual speakers on installed Android and iPhone PWAs. Include accents, sleepy and whispered speech, names, true within-speaker switches, longer pauses and changing background sounds. Report results by language direction and condition, including missing clauses, name errors, live time to first partial, end-to-end final latency, manual correction time and accepted, corrected, rejected and withheld tone counts. Measure concurrent server memory and phone battery, heat and memory under realistic use. Set release criteria using those independent observations.

### Review & Wipe on the local build

A Canary fake microphone replayed the same synthesized Dutch bridge sentence three times through recording, sync and separate one-use authorizations for tone and transcription. The name Noor was rendered as “maar” twice and “mor” once. The corrected name was present on all three confirmation screens. One unedited acoustic description was confirmed, one description was edited and confirmed, and one was dismissed and absent from the confirmation. The six withheld controls above were measured separately at service level.

On the last two passes, filling the corrected sentence through the browser and choosing Keep as journal text took 34 and 40 ms. Including editing or dismissing the tone and reaching the confirmation screen took 124 and 128 ms in total. These are interaction latency observations with supplied text. Human listening, correction time and acceptance rates remain unmeasured.
