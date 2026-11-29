# Recording

How the audio here is made: record a session, check its levels, clean it,
split it into one file per word, normalize, listen, then copy into the
speaker's `voices/<v>/words/`, `arpa/` or `phonemes/`.

You need ffmpeg-capable Node (`npm install` here pulls `tsx` and a static
`ffmpeg`), Audacity, and a word list.

## Layout

```
lists/                  phoneme reading lists (arpabet.txt, -annotated with cue words), redos
tools/                  validate-recording, split-words, normalize-local, install-normalized.sh
tools/test-player/      browser player for QA
sessions/<name>/        one recording session (gitignored), by stage:
  01-raw/               raw recordings from Audacity (.aup3 + exported .wav)
  02-denoised/          after the cleanup pass (highpass and/or declick), .wav
                        (the name is historical: most sessions skip noise reduction; see §2)
  03-split/             one .wav per word, from split-words
  04-normalized/        final .mp3s, loudness-normalized with fades
```

Older sessions sit at the top level as `<MM-DD>-session/` (also gitignored).

## What to record

- **Words:** the app derives its list from its curriculum. In the app repo,
  `content/phoneticAnalytics` → `yarn gen:priorities` writes
  `outputs-v2/words-to-record.txt` (one word per line, in priority order); see
  that repo's `docs/word-recording-prioritization.md`. Record words not already
  in that speaker's `voices/<v>/words/`.
- **Phonemes:** `lists/arpabet.txt` (one ARPAbet symbol per line), or
  `lists/arpabet-annotated.txt`, which adds cue words to read from
  (`AE    cat, bat`). The split step names files by the first token on each line,
  so either list produces `AE.wav` etc.

For a long list, record in batches of ~50:

```bash
mkdir -p sessions/batches
split -l 50 -d --additional-suffix=.txt <path-to>/words-to-record.txt sessions/batches/batch-
```

## Mic setup (Blue Yeti)

The Yeti is a side-address mic: **speak into the front (the logo side, with the
mute button and headphone dial), not the top.** Controls on the back: pattern
selector and gain knob.

- **Pattern: cardioid** (the heart-shaped icon). It picks up the front and rejects
  the back, so the keyboard, laptop and anything noisy go *behind* the mic.
- **Distance:** about 10–20 cm (a hand-span), a little off to one side of the
  capsule so P/B/T bursts don't hit it head-on. Use a pop filter if you have one.
  Closer gives more bass (proximity effect); keep the distance the same all
  session, since it changes the voice's tone, not just its level.
- **Gain:** set it with the knob on the back, aiming for peaks of -12 to -3 dBFS on
  the recorder's meter at your normal speaking volume. Start around one-third and
  adjust. Leave the computer's input level at 100% (`wpctl status` lists sources;
  `wpctl set-volume <id> 1.0`) so the knob is the only gain. Check the Yeti's own
  capture level isn't turned down in `alsamixer` (F6 to pick the card, F4 for capture).
- **Mute LED:** solid red is live; flashing red is muted. The front dial is
  headphone volume only. It does not change what's recorded.
- **Headphones** in the Yeti's jack hear the mic with no delay: the quickest way
  to catch hum, rustle or plosives before you record a whole take.
- **Desk noise travels up the stand.** Key presses and taps on the desk reach the
  capsule through the stand more than through the air. Put a folded towel or foam
  under the stand, or use a boom arm, and keep the keyboard off the stand's surface.
- **Room:** heat pump, fans and anything humming off (the 11-25 test take was
  unusable with the heat pump running: floor -48 dB, against -69 dB with it off).
  Soft surfaces around the mic help. Then do the noise-floor probe (§2) on
  the first take.
- **Format:** the Yeti records 48 kHz / 16-bit, which is what the recorder saves.

The setup used for the 05-15 reference session ("blanket fort"):
<!-- TODO(colin): describe it: what surrounds the mic, distance, gain knob position. -->

Before each session:

1. Yeti plugged in. The recorder's dropdown picks it, and the line under the
   header names it with no "voice processing on" warning.
2. Cardioid, LED solid red, gain where it was last time.
3. Noisy appliances off. Headphones on for a few seconds to listen to the room.
4. Say a few test words: peaks in the meter's green zone.
5. After the first take, run the noise-floor probe (§2), then split and listen
   to a few cuts on the review page before recording the rest.

## Recorder (prompter + marked split)

An alternative to steps 1–3 below. The browser records, shows the list one
item at a time, and drops a marker on each keypress, so splitting never has to
match a silence count.

```bash
npm run record -- <session> <list-file>        # http://127.0.0.1:7771/
npm run split-marked -- sessions/<session>     # -> 03-split/{words,arpa}/, leftover.txt
npm run normalize -- sessions/<session>/03-split/words -o sessions/<session>/04-normalized/words
```

- Pick the input (it selects the Yeti automatically when plugged in and remembers your
  choice) → Open mic → check that peaks sit in the green zone (-12 to -3 dBFS) →
  Start take. Each take begins with 5 s of room tone.
- Tapping the word (the touchpad, which is near silent) keeps it and moves on, as
  does `Space`. Keep the keyboard behind or beside the Yeti (outside its pickup
  pattern). The page logs every key and pointer event, and the split cuts around
  their clicks (a press in the middle of a word is flagged in `split-report.txt`).
- Keys: `Space` keep & next, `R` redo this one, `←` back (the previous one was
  bad), `S` skip & flag, `P` pause, `Esc` stop. Click any item to jump to it.
  Press after the word has finished. The split trims silence.
- Audio is saved to `01-raw/take-NN.pcm` every 2 s. Markers are saved on every key.
  A crash loses seconds. Reloading the page resumes after the last stop.
- Lists: one item per line, first token = file name, the rest is a cue shown
  under it. `# heading` lines are sections. ALL-CAPS names are split into `arpa/`.
- Whole-take processing still works, since a take is one continuous file that opens
  with room tone. Do the noise-floor probe (§2) on `01-raw/take-NN.wav`. If NR is
  warranted, profile it on the first 5 s in Audacity and export the whole take to
  `02-denoised/take-NN.wav`. `split-marked` uses that file instead of the raw take.
  It must keep the length and sample rate (the markers are sample positions), and
  the split refuses one that doesn't.
- `split-marked` applies the 80 Hz highpass at the cut (`--no-highpass` if
  `02-denoised` already has it), and when an item was
  kept more than once, the last take wins. It writes `leftover.txt` (what's
  still unrecorded, ready to use as the next list) and `split-report.txt`
  (no speech, suspiciously long, or cut at the key: listen to these).
- Each cut is the main utterance (the longest stretch of sound, plus neighbours
  within 0.35 s) with 0.2 s of lead-in and tail; stray ticks further out are
  dropped (a long one is reported as `EXTRA SOUND`). In a quiet room, pass a lower
  threshold so unvoiced sounds (P, T, K, HH, CH) are found: `--noise -55dB`
  (the 11-25 test: floor about -69 dB; -40 dB lost all five).
- Review at `http://127.0.0.1:7771/review` (linked from the recorder): plays each
  cut (boosted to -3 dB for listening; files unchanged), with the waveform and the
  report's flags. `X` marks a cut for re-recording (`Shift+X` with a note): the
  recorder then shows it as not done and `leftover.txt` lists it again, until a
  later take keeps it. `Shift`+click the waveform sets where speech really starts
  when a stray sound fooled the split; `U` clears it. Both re-run the split, and are
  kept per take in `<session>/review.json`. The split writes `03-split/cuts.json`
  (each cut's position in its take) for this page.
- The browser's echo cancellation, noise suppression and AGC are requested off.
  The page warns if the browser kept any on. Run `npm run validate` on a take's
  `.wav` the first time you use a new browser or mic.

## Workflow

Commands run from this repo's root. `S=sessions/<name>` below.

### 1. Record in Audacity

- Start with 5–10 s of room tone.
- Read the list with ~0.5 s pauses between words.
- Don't re-say flubs: note them for a redo batch.
- Save the project to `$S/01-raw/` and export a `.wav`.

### 1b. Validate levels

```bash
npm run validate -- $S/01-raw/session.wav
```

Checks peak level (-12 to -3 dBFS), dynamic range (>30 dB) and clipping. If it
fails, adjust mic gain and re-record before going further.

### 2. Clean up (highpass, not noise reduction)

**Don't apply Audacity's Noise Reduction by default.** Spectral-subtraction NR
leaves musical-noise artifacts on sustained harmonic content, most audibly on
vowels (a "scratchy" or "watery" texture on the formants). If the noise floor is
already low, NR does net harm.

Decide with the noise-floor probe below:

**If the speech band is clean** (per-band RMS in 500 Hz – 4 kHz at ≤ -80 dB
during room tone), skip NR and apply only a highpass for sub-audible rumble:

```bash
ffmpeg -i $S/01-raw/session.wav -af "highpass=f=80:poles=2" -c:a pcm_s16le \
  $S/02-denoised/session.wav
```

A linear filter: phase-coherent in the passband, no artifacts possible. It also
typically reclaims ~1 dB of headroom by removing rumble that piggybacks on
speech transients.

**If the room is noisier** (speech-band RMS above ~-70 dB), apply NR gently:
6 dB reduction (not 12+), sensitivity 3.0–4.0 (not 6), one pass. A/B against
the raw on a sustained vowel before committing.

Either way, export the result as `.wav` to `02-denoised/`.

#### Noise-floor probe

Per-band measurement of the first 5 s of room tone:

```bash
WAV=$S/01-raw/session.wav
for band in "20:80" "80:200" "200:500" "500:1000" "1000:2000" "2000:4000" "4000:8000"; do
  lo=${band%:*}; hi=${band#*:}
  rms=$(ffmpeg -i "$WAV" -t 5 -af "highpass=f=$lo,lowpass=f=$hi,astats=metadata=1:measure_overall=all:measure_perchannel=none" -f null - 2>&1 | grep "RMS level dB" | awk '{print $NF}' | head -1)
  printf "  %5s-%5s Hz: %s dB\n" "$lo" "$hi" "$rms"
done
```

What "good" looks like (the 05-15 session, blanket-fort setup):
- 20–80 Hz: -62 dB (rumble: the highpass handles it)
- 80–200 Hz: -70 dB (transition)
- 200 Hz – 8 kHz: -80 to -86 dB (clean: nothing for NR to remove)

### 2b. Declick (if needed)

Before splitting, look for sub-50 ms transients (mouth clicks, lip smacks,
chair or mic bumps in the pauses). They register as spurious speech segments and
break the count match in step 3.

Probe with silencedetect at the planned split threshold; if the segment count
exceeds the word list, dump the segment durations: anything under ~100 ms is an
artifact, not a take. Find it in Audacity and silence it (select → Generate >
Silence). Export to a new `.wav` (e.g. `session-declicked.wav`) before
splitting.

### 3. Split into words

```bash
npm run split -- $S/02-denoised/session.wav <word-list> \
  -o $S/03-split --noise -25dB --min-silence 0.5
```

- `--noise -25dB`: silence threshold. **Looser is better** here. Stricter
  thresholds (e.g. -45 dB) fragment one pause into several whenever a breath or
  mouth noise peeks above the floor, which inflates the segment count.
- `--min-silence 0.5`: minimum gap between words. Raise it if takes run
  together; lower it if your pauses are short.
- The script's defaults are `-30dB / 0.3s`.

If the segment count doesn't match the list, the script prints every detected
segment with timestamps: diff against the list to find the merged take or the
counted artifact.

### 4. Inspect the splits

Spot-check a few in Audacity for boundaries. For words ending in nasals (NG, M,
N), check the trailing nasal isn't cut mid-decay. Numerically, on the last 100 ms:

```bash
ffmpeg -sseof -0.1 -i $S/03-split/sing.wav \
  -af "astats=metadata=1:measure_overall=all:measure_perchannel=none" -f null - 2>&1 \
  | grep "RMS level"
```

A clean tail reaches the noise floor (-50 dB or lower); a truncated nasal shows
-25 to -35 dB. The 200 ms padding in `split-words.ts` plus a -25 dB threshold
usually covers a full NG decay; if not, raise `SEGMENT_PADDING` in the script or
lower the threshold.

### 5. Normalize, fade, encode to mp3

```bash
npm run normalize -- $S/03-split -o $S/04-normalized
```

Writes `<word>.normalized.mp3` per `.wav`.

### 6. QA in the browser

Open `tools/test-player/index.html`, drop in files from `04-normalized/`, and
check onsets and offsets sound clean.

### 7. Install and release

```bash
tools/install-normalized.sh $S/04-normalized r words    # voice c|r; or arpa / phonemes
```

Copies each file into place without the `.normalized` suffix and says which
were added and which replaced. Then `npm run manifest` (timings + availability
in `voices.json`), commit, and when the app should pick the
changes up, tag (`v2`, …) and bump `ref` + `commit` in the app's `audio.json`
(see `README.md`). Pushing audio to a running deployment is that deployment's
business, not this repo's.
