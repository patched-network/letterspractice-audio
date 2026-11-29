# LettersPractice audio

The recorded audio for [LettersPractice](https://github.com/patched-network/letterspractice):
every word the app speaks, plus isolated phonemes, in two voices.

| Voice | Speaker |
|---|---|
| `voices/c/` | Colin |
| `voices/r/` | Rebecca |

Each voice has the same layout. A voice need not have every file: the app
falls back to another voice for anything missing.

Rebecca's `arpa/` takes are provisional (several are due for re-recording), and
the app doesn't play them yet; her words play in its spelling cards only.

| Path | What |
|---|---|
| `voices/<v>/words/<word>.mp3` | whole words |
| `voices/<v>/arpa/<ARPAbet>.mp3` | isolated sounds, by ARPAbet symbol (`SH`, `AE`, …) |
| `voices/<v>/phonemes/<name>.mp3` | isolated sounds, by teaching name (`cons_b`, …) (Colin only; unused by the app) |

`voices.json` lists what each voice has, plus the speech span (`speechStart`,
`speechEnd`, `fileDuration`, in ms) of every word, which the app uses to time the
letter animations. Regenerate it with `npm run manifest` before tagging
(`npm run manifest -- --check` fails if it's stale).

Up to `v1` there was one voice, at the top level (`words/`, `arpa/`, `phonemes/`).

## Using it

The app's `scripts/setup-audio.sh` (run before `yarn dev`) clones the tag
pinned in its `audio.json` into `public/audio/`. To update the app to a new
version here: tag it, then bump `ref` and `commit` in the app's `audio.json`.

Versions are git tags (`v1`, `v2`, …). Adding words or re-recording is an
ordinary commit; tag when the app should pick it up. From `v2` on, the app
needs voice support (it picks a voice per card); `v1`-pinned builds keep
working because the pin is a tag plus a commit hash.

## Recording

How these files are made, and the tools for it (level check, splitting a
session into words, loudness normalization, a QA player), are in
[`RECORDING.md`](RECORDING.md). Using the audio needs none of it.

## License

Recordings © 2025–2026 Colin Kennedy and Rebecca Kennedy, licensed under
[Creative Commons Attribution-NonCommercial 4.0](https://creativecommons.org/licenses/by-nc/4.0/)
(full text: `LICENSE`). You may use, share and adapt them for non-commercial
purposes, with attribution. For commercial use, ask.

This license covers the audio only. The recording tools (`tools/`) are MIT
(`tools/LICENSE`); the app's code has its own license.
