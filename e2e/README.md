# End-to-end tests

The tests run the plugin's real sync code, transpiled from `src/`, against a
fake GitHub API backed by a local git repository, with the vault on disk.
`obsidian-mock.js` can behave like iOS, where reading a binary file as text
fails.

They need a clone of a vault repository synced by this plugin and that
repository's auto-fix script (`.github/scripts/sync_autofix.py` in
ueuekeikei0621-glitch/obsidian-).

    pnpm install
    e2e/run.sh <vault clone> <vault clone>/.github/scripts/sync_autofix.py

- `main-test.js`: sync on startup and when returning to the app, settings
  carried over from older versions.
- `first-sync-test.js`: first sync into an empty repository, and on a new device.
- `plugin-scenarios.js`: edits on both sides, conflicts, moves and deletions,
  commits landing during a sync, binary files on iOS, media kept on the device,
  a deletion reaching another device, folders emptied by moves and deletions.
- `conflict-scenarios.js`: what counts as formatting, notes Obsidian only
  reformatted while they changed on GitHub, in every conflict handling, and
  the versions "Overwrite local file" keeps: uploaded, saved once however the
  sync is interrupted, kept on the device for media. It needs no vault clone.
- `merge-scenarios.js`: "Merge automatically" between two devices and with
  Claude: different parts of a note, two places of a paragraph, the same
  words, a deletion against an edit, a realigned table, a photo, typing on
  while the merge is committed, the last synced version missing, and "Ask"
  still opening the view. It needs no vault clone.
- `image-scenarios.js`: new photos shrunk before upload, with a stand-in
  encoder: waiting for the note to be saved and left alone, PNG and HEIC
  renamed to .jpg with their links in every form and in canvases, what stays
  untouched, downloaded images, a photo that kills the app, settings.
- `large-file-scenarios.js`: files over the repository's 100 MB limit go to
  the release, photos excepted, which shrink; what can't go anywhere stays on
  its device without stopping the sync or making empty commits: the release's
  own limit, the release turned off, a file on GitHub that grows over 100 MB,
  exactly 100 MB, the first sync. With `PREVIOUS_BUILD` set to 1.3.1 built by
  `transpile.js`, also a device still on it.
- `image-encode-test.js`: the real encoder in headless Chromium (Playwright) on
  images made with ImageMagick and Pillow: EXIF orientation, size limit,
  transparency, quality, bad input. `run.sh` runs it when Playwright is there.
- `photo-view-test.js`: photos in notes in headless Chromium (Playwright), on a
  page laid out like a note in Obsidian 1.15 on a phone, with a stand-in for
  Obsidian's own tap handling: shown small in editing and reading view, sizes
  written in links and other pictures left alone, another height, turned off;
  one tap opening a photo in editing view, and the taps left to Obsidian.
  `run.sh` runs it when Playwright is there.
- `media-scenarios.js`: videos and audio synced through a draft release between
  several phones: moves, deletions and the trash, a lost index, failed uploads,
  commits landing during a sync, conflicts, size limits, a transfer that kills
  the app, a new device. With `OLD_BUILD` set to 1.1.0 built by `transpile.js`
  (`node e2e/transpile.js <1.1.0 src> <out dir>`), also a device still on 1.1.0.
- `autofix-scenarios.js`: the auto-fix with the original 1.0.7 plugin, from the
  vault's state before the auto-fix existed:

      git worktree add /tmp/v107 1.0.7
      PLUGIN_BUILD=/tmp/v107-build node e2e/transpile.js /tmp/v107/src
      BASE=30acc7c PLUGIN_BUILD=/tmp/v107-build node e2e/autofix-scenarios.js <vault clone> <sync_autofix.py>
