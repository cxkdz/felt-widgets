# Felt Media Bridge

Windows GSMTC helper owned by this project. It uses official
`Windows.Media.Control` / `Windows.Storage.Streams` APIs and does not log in,
inject code into a player, or change player settings. Diagnostics are read-only;
explicit one-shot transport commands target a specific media source.

## Build

```powershell
dotnet publish native/system-media/Felt.MediaBridge.csproj -c Release --self-contained false -o native/system-media/publish
```

The local publish requires the .NET 9 runtime (present on the development PC).
For distribution to machines without .NET, publish with a chosen Windows RID
and `--self-contained true`; preserve the entire output folder. The process
must be launched with `windowsHide: true`.

The app's transport-control build is self-contained Windows x64, so it does
not require an installed .NET runtime:

```powershell
dotnet publish native/system-media/Felt.MediaBridge.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true -p:DebugType=None -p:DebugSymbols=false -o native/system-media/control
```

Keep `control/felt-media-bridge.exe` alongside the application. .NET native
components are bundled in the executable and extracted by the runtime as needed.
The app should spawn this helper without a visible console and enforce an outer
timeout of 8 seconds. No installer or elevation is needed for media commands.

## Targeted controls

```text
felt-media-bridge.exe --control <play|pause|next|previous> --session <SourceAppUserModelId>
```

- Looks up the exact source ID (case-sensitive); never falls back to another
  current/global session or sends media keys.
- Checks the session's current advertised capability before calling its
  official `TryPlayAsync`, `TryPauseAsync`, `TrySkipNextAsync`, or
  `TrySkipPreviousAsync` method.
- Writes one UTF-8 JSON object to stdout:
  `{ "ok": true, "action": "pause", "sessionId": "cloudmusic.exe", "error": null }`.
- `ok` is true only if the target application accepted the WinRT request;
  the app must still observe its subsequent real playback state rather than
  optimistically changing the icon.
- Failure errors are `invalid-action`, `no-session`, `unsupported`,
  `failed`, `unavailable`, or `timeout`.
- Exits 0 on accepted request and 1 on failure. Manager acquisition plus the
  WinRT request is bounded at 6 seconds. No diagnostic snapshots precede the
  command result, and detailed exception data is not exposed.
- `--once` retains the read-only diagnostic protocol described below.

## Targeted seek

```text
felt-media-bridge.exe --seek <positionMs> --session <SourceAppUserModelId> --track <JSON-[title,artist,albumTitle]> --duration <verifiedDurationMs>
```

- Uses the official `TryChangePlaybackPositionAsync` method. Title, artist and
  album must still exactly match both before and immediately before the command.
- **Does not pre-reject on `IsPlaybackPositionEnabled`**: several players
  (QQ音乐 / QQMusic.exe observed 2026-11-23) leave the capability flag unset
  while the positioned seek actually succeeds. When the flag is false the helper
  now attempts one real seek and reports success/failure from its return value;
  a `false` result still surfaces as `unsupported` to the caller.
- The app IPC is `seekSystemMedia(positionMs, sessionId, trackKey)`. The bridge
  rejects an obsolete session or track key and shares an operation lock with
  play/pause/skip. The native helper checks the Windows track again to cover
  changes occurring after IPC validation.
- Positions must be finite and nonnegative; the request is clamped to the
  verified current duration. A real Windows duration takes precedence in the
  helper if available. Milliseconds convert to the Windows 100 ns ticks.
- The result contains `action: "seek"`, `sessionId`, `trackIdentity`,
  `positionMs` (the accepted target), `ok` and `error`. It does not claim that
  playback has already moved: the UI waits for subsequent actual snapshots or
  playback logs. Identity and requested result bounds are checked by Node.
- Unsupported seek returns `unsupported`; other errors include
  `invalid-position`, `track-changed`, `no-session`, `failed`, `unavailable`,
  `timeout`. The same 6 second native / 7.5 second outer timeouts apply.
- The session reader now uses this helper through the supported npm
  `createSessionManager({ backendPath })` option. Both speak protocol 1;
  `ready`, `sessions`, `currentSessionId`, error messages and timeline shapes
  stay compatible. The npm session clone preserves the added `controls.canSeek`
  field. The app exposes this plus `seekAvailable`, which also requires a
  verified finite duration and an available helper. If the helper is missing,
  the npm bundled reader remains the fallback and seek stays unavailable.

## Protocol

- UTF-8 newline-delimited JSON on stdout, no console diagnostics on stdout.
- First message: `{ "type": "ready", "version": "felt-1.0.0", "protocol": 1 }`.
- Subsequent messages: `{ "type": "sessions", "sessions": [...], "currentSessionId": "..." }`.
- stdin accepts `refresh` and `exit` lines; EOF also exits.
- `--once` prints one snapshot and exits for diagnostics.
- Polls at 750 ms. Thumbnail data is cached by track; missing art is retried
  after 5 seconds because players can publish artwork after the title.
- `timeline.positionMs` is compensated from Windows `Position` and
  `LastUpdatedTime` while playing. `sampledAtMs`, `sourceUpdatedAtMs`, and
  `rawPositionMs` record the exact anchors. Zero/zero source timelines are
  emitted as unknown (`positionMs: null`, `durationMs: null`).
- Thumbnails are capped at 4 MiB; MIME type is detected from image bytes when
  Windows reports a generic or missing content type.

## Verified on this PC (2026-11-21)

The NetEase 3.1.43 SMTC session supplies a real thumbnail through both this
helper and `windows-media-sessions@1.0.3`. NetEase reports a comma-separated
MIME type (`image/jpeg,image/jpe,image/jpg`), which the app's previous strict
data-URL filter rejected. This helper detects the MIME type from bytes and
returns a clean data URL. NetEase's raw Windows timeline fields are all zero
and `LastUpdatedTime` is 1601-01-01, so the missing position/duration are
actually missing from this source and must be supplemented elsewhere.

The read-only seek capability probe on 2026-11-21 returned
`controls.canSeek: false` for NetEase 3.1.43 (`cloudmusic.exe`), with all seek
and timeline bounds still zero. Consequently this version cannot seek through
Windows SMTC. The separate NetEase protocol adapter below supplies its seek.
The Windows capability probe is saved
in `verification/system-media-seek-capabilities.json` at the application root.
No playback position was changed during this capability check. A copy of the
previous control executable is in `verification/felt-media-bridge-before-seek.exe`.

## NetEase desktop protocol fallback

The project-owned `netease-seek.js` uses NetEase's installed desktop handler:
the app's per-launch ordinary Node broker and standalone probes use
`cloudmusic.exe --webcmd=orpheus://<base64 JSON>`. The payload is
`{"cmd":"seek","value":seconds}`. It neither changes the client nor accesses
account files. The format was found in public MediaDuet source
(`windows/core/src/handoff/Handoff.cpp`) and independently verified on this PC's
NetEase 3.1.43. The verified calls sought from about 20.6s to 25.6s and restored
22.4s, accounting for the time elapsed during the check; both produced actual
`setPlayingPosition` events for the same song. Evidence is at
`verification/netease-protocol-seek.json` in the app root.

The adapter is enabled only for the followed NetEase source after its current
log song ID matches the verified catalogue identity. It checks a fresh bounded
log tail twice before dispatch and continuously checks session/track identity
while waiting. Success requires a newly appended seek event from that same
player process at the requested target; process launch alone is insufficient.
The deadline is 6.5 seconds. It shares the app's media-operation lock and never
sets the displayed position optimistically. `seekSource` is `netease-protocol`;
`controls.canSeek` continues to report the actual Windows capability (`false`).
The dispatch promise is observed without blocking this deadline; a stalled
Windows protocol handler cannot leave the request pending forever. Handler
completion alone does not acknowledge a seek.

On this development PC a read-only `TokenIntegrityLevel` comparison found the
Electron 33 main process at Low integrity (RID 4096), while standalone Node,
Explorer and the existing NetEase process were High (RID 12288). Electron's
direct CloudMusic launch and `shell.openExternal` produced no player seek log;
the same adapter from standalone Node produced and acknowledged both seek and
restore events. Routing through Explorer from Electron also produced no seek
acknowledgement. The app therefore starts its ordinary Node broker before
Electron; it does not adjust tokens, client files, security settings or
privileges. All dispatches still require an actual log acknowledgement.
Diagnostics are in
`verification/media-process-integrity.json` and
`verification/netease-module-seek-probe.json` at the app root.

The protocol accepts only a position and has no atomic song-ID binding. Track
changes during dispatch or acknowledgement are reported as `track-changed`.
Positions are clamped to the verified duration at 0.1 second precision. Future
client versions may change this undocumented command; missing acknowledgement
is reported as failure instead of pretending the progress changed.

## Per-launch Node broker and entry points

`node scripts/launch.cjs --no-sandbox` starts an ephemeral HTTP broker on a
random `127.0.0.1` port, generates a 32-byte random Bearer token, then launches
Electron with the endpoint/token in its private environment. The broker accepts
only authenticated `POST /seek` JSON with exactly `positionMs`, `songId`, and
`durationMs`. Bodies are capped at 2 KiB; requests with any Origin are rejected.
It exposes no executable, arbitrary command, path, file read, login, or general
media-control endpoint. The existing seek adapter checks the current song and
player process and waits for a new seek event. The Electron client preserves
session/track-key checks, operation locking, and a separate request deadline.

The launcher owns Electron and the broker. Electron exit (including a second
instance that immediately exits) closes that launcher's broker and one-shot
player launcher. No persistent service or scheduled job is installed.
`start.cmd`, `start.vbs`, desktop shortcuts and `npm start` all use this entry.
`start.vbs` hides the Node console; it detects the installed Node or uses
`FELT_NODE_EXE` and reports a missing installation without downloading anything.
Direct diagnostic Electron launches lack the broker and report
`seekUnavailableReason: "launcher-required"` instead of advertising a working
NetEase seek. Test applications can use the same entry:

```powershell
node scripts/launch.cjs --no-sandbox scripts/verify-seek-ui.cjs
```

The complete Electron UI/main/IPC/broker/player path passed on 2026-11-21:
NetEase's《我不难过》moved from 38.6s to the requested 176.9s (actual snapshot
177.3s), produced a new log acknowledgement, and restored its original position
accounting for elapsed time. A separate generated paused 30-second WAV also
accepted local slider seeking without playing or dragging the player card.
The real verification is `verification/seek-ui.json` at the application root.
