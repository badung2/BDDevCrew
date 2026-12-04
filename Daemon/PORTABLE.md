# BDDevCrew Windows x64 portable

Extract the whole ZIP to a writable folder and launch `BDDevCrew.exe`. For a headless daemon, run `start_serv.bat` or `BDDevCrew.exe --serv`. The launcher runs the independent updater before loading any Electron or application JavaScript. It does not require Node.js, npm, or an installer on the target PC.

The launcher obtains the pinned official Electron ZIP the first time if no matching cache is available. It checks SHA-256 before extraction. The bundled app does not include the three harness CLI executables. A remote-only client does not need local harnesses; install whichever CLI you use in local mode.

GitHub uses `badung2/BDDevCrew`. A private release requires a read-only, repo-scoped token supplied locally to the updater as `BDDEVCREW_GITHUB_TOKEN`. Do not put a publishing credential in the portable folder or send it in chat. No credential is bundled or forwarded to Electron.

The release must contain `bddevcrew-patch.json`, `bddevcrew-patch.sig`, and `BDDevCrew-app-<version>.zip` under `v<version>`. A newer valid manifest and ZIP are checked before version files are installed. The first portable ZIP is separate. If the Electron runtime or dependencies change, distribute a new portable base ZIP. Patches do not modify the launcher; no automatic rollback is included. Updates only restart portable Crew processes from this install that were running, in addition to opening the requested mode.

## When the daemon stays on an older version

The repository `start_serv.bat` runs `release/portable-current/BDDevCrew.exe`.
The launcher selects the installed app via `app/current.txt`, not the checkout’s
`package.json`. If the published patch targets a different baseline than
`app/baseline.txt`, install the matching full portable ZIP as a unit. Stop the
old server before replacing `release/portable-current` and keep the old folder
as a backup. Do not edit `current.txt` or `baseline.txt` to force an update.

## Windows startup and launcher updates

The portable EXE opens a native progress window when desktop startup takes
longer than a moment. It shows the active step, recent completed steps and
bytes downloaded when the total is known. `start_serv.bat` keeps console mode.

Install the layout 2 portable ZIP once. Future app patches may optionally
include a Windows launcher using the fourth argument to `pack-patch.mjs`:
the official Electron ZIP SHA-256 used for this baseline. That build is
included as `crew-launcher.exe` plus a detached Ed25519 signature. The
installed version changes only after the existing signed patch validates and
the new launcher signature passes. The next start uses that launcher without
replacing the running Windows EXE. App-only patches retain it; the original
bootstrap remains for recovery and falls back if a candidate fails integrity
verification. The bootstrap, trust key and runtime baseline still require a
new portable ZIP to change.
