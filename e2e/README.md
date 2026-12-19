# Browser tests of the extension

Playwright starts its own Chromium with `chrome-extension/` loaded unpacked, in a temporary profile, so the tests can
open and click the extension's own pages (`chrome-extension://…`), which Claude in Chrome and other extensions can't.
Your Chrome and its profile are not touched.

The tests run against a running Joget with the BlackBox plugin. They log in, add a recording to the extension's
storage, upload it through the real upload form and check what the server did. Every recording they upload is
deleted at the end.

## Run

```bash
cd e2e
npm install                      # once
npx playwright install chromium  # once: Chromium for Playwright (~100 MB, in ~/.cache/ms-playwright)
npx playwright test              # headless
BB_HEADED=1 npx playwright test  # watch it in a window
```

Needs a Joget with the BlackBox plugin and j8213's iService app (the tests' recordings open one of its assignments).
The all-server log test in `liveness.spec.js` ticks **All server log lines** itself; it needs a user in **Who can capture and see other users' server data**.

### Settings the suite needs

No user has built-in rights: Joget admins follow the BlackBox settings too. `check-settings.js` runs before the suite
and stops it, naming the settings, when `BB_USER` lacks one of the first four (`BB_SKIP_SETTINGS_CHECK=1` skips it,
e.g. to run a single spec as a restricted user).

| Setting | Value |
|---|---|
| Who can upload | includes `BB_USER` (and `BB_INCOGNITO_USER`) |
| Allow exporting the apps used in the recording, Allow apps data from apps they don't administer, Allow capturing apps data, Allow masking apps data | ticked |
| Who can export apps they don't administer | includes `BB_USER` (the default, Is Admin, for `admin`) |
| Allow recording System Info secrets unmasked, Allow recording license secrets unmasked (Enterprise) | ticked |
| Who can capture and see other users' server data | includes `BB_USER` (ZIP imports keep their server data: `export-import`, `legacy-names`; the all-server log test). Saved empty = nobody |
| Allow capturing Glowroot traces…, Allow capturing other users' traces, Allow capturing Glowroot data | ticked (`other-traces`, `glowroot-standalone`) |
| Allow recordings that start before login | ticked (`armed-start`; it skips itself otherwise) |

On j8213, the `blackbox-test-settings-j8213` skill's `bb-settings.sh` backs up, sets and restores them.

| Variable | Default | |
|---|---|---|
| `BB_JOGET` | `http://localhost:3128/jw` | The Joget to test against (j8213) |
| `BB_USER` | `admin` | |
| `BB_PASSWORD` | the user name | Local test servers use the user name as password |
| `BB_INCOGNITO_USER` | `cat` | The user `incognito.spec.js` logs in as in the incognito window (password = user name) |
| `BB_EXTENSION` | `../chrome-extension` | The extension to load. It must have this repo's manifest `key` (ID `anmfmkacddnmmgdcnkgkfjhagnilmkmp`): any other ID, like the released 1.2.0's unpacked, is refused unless **Allowed Chrome extension IDs** is emptied |
| `BB_ARM_MINUTES` | — | `armed-start.spec.js` checks the prepared one-time token lasts this many minutes (j8213's **Before-login recordings expire after (minutes)**) |
| `BB_CONTAINER`, `BB_WFLOW` | `j8213`, `/opt/wflow` | Where `legacy-names.spec.js` edits a `meta.json` (`docker exec`) |
| `BB_DB_CONTAINER`, `BB_DB` | `mariadb`, `jw8` | Where `export-import.spec.js`, `glowroot-standalone.spec.js` and `other-traces.spec.js` read and lock iService's tables (`docker exec`) |
| `BB_OTHER_USER`, `BB_OTHER_PASSWORD` | `BB_USER`, the user name | The second session in `other-traces.spec.js` (must be able to read iService's list: not `cat`) |
| `BB_GLOWROOT_UI` | `http://j8213.local:4001` | j8213's Glowroot, whose Servlet plugin setting `other-traces.spec.js` sets and puts back |
| `BB_GLOWROOT_SERVLET_PLUGIN` | `servlet` | The Glowroot plugin that holds that setting. On Joget 9 (`jakarta.servlet`) it is `jakartaservlet` |
| `BB_GLOWROOT_DISTS` | `~/Joget/glowroot-0.14.2-dist.zip,~/Joget/glowroot-0.14.4-dist.zip` for `data.h2.db`; `~/Joget/glowroot-0.14.6-dist.zip` for `data.mv.db` | The standalone Glowroot dists `glowroot-standalone.spec.js` opens the data in, chosen by the data's H2 file |
| `BB_GLOWROOT_PORT`, `BB_JAVA_IMAGE` | `14000`, `eclipse-temurin:17-jdk` | The standalone Glowroot's host port (localhost only) and its throwaway container's image |

### Against Joget 9 (j912)

```bash
BB_JOGET=https://localhost:4219/jw BB_CONTAINER=j912 BB_DB=jw9 npx playwright test tests/<spec>.js
# other-traces.spec.js also needs j912's Glowroot and its jakarta plugin:
#   BB_GLOWROOT_UI=http://j912.local:4000 BB_GLOWROOT_SERVLET_PLUGIN=jakartaservlet
```

- HTTPS and a custom login page work: `loginAs` fills Joget's own (possibly hidden) login form and clicks its submit.
- Import iService from j8213 first (export `iService` v2 there, import and publish it on j912).
- Still expected to fail there, from test data rather than Joget 9: the apps-data checks of `upload-form`,
  `quick-settings` and `export-import` need iService rows and process instances (j912's are empty);
  `time-limit.spec.js` waits for **Max recording length**, so it takes about an hour at the default 30 minutes;
  `armed-start.spec.js` skips itself while **Allow recordings that start before login** is off.
- `glowroot-standalone` and `other-traces` pass there (j912 runs Glowroot 0.14.6).

## How it works

- `tests/fixtures.js` copies the extension to a temporary folder and adds the Joget origin and `http://127.0.0.1`
  (the stub backend) to its manifest's `host_permissions`, so discovery and uploads don't ask for host access
  (Playwright can't click Chrome's permission dialog). The extension finds the Joget endpoint from the tab's address
  itself; the recordings the tests add name it in `serverCapture.endpoint`, as real ones do. `openPopup` loads the
  popup with a given page as the active tab.
- Pages call the extension's own code (`idbAddRecording`, `Store`, `Actions`) through `page.evaluate`, since a real
  recording needs Chrome's screen picker.
- `tests/quick-settings.spec.js`: the popup's quick settings (shown as `me.options` allows, remembered), the app export
  at `recording-stop` kept by the upload, apps turned off at stop, and the automatic upload sending the choices saved
  with the recording; apps data without Mask data keeps real values (skipped when the user may not capture apps data).
- `tests/legacy-names.spec.js`: recordings and ZIPs of 8.2.1 (capture summary `systemLog`) work: the extension's own
  capture start and upload, a kept recording with `systemLog`, a `meta.json` with `systemLog`, and an old ZIP imported
  on the server and in the extension.
- `tests/incognito.spec.js`: turns on Allow in Incognito, logs in as `BB_INCOGNITO_USER` (default `cat`) in an
  incognito window and checks that the incognito copy of the extension calls the server as that user (the normal copy
  as `BB_USER`), shows its note, and keeps its own recording state, capture rule and badge. Playwright can't see
  incognito windows, so it uses the browser's DevTools port (`--remote-debugging-port=0`, `openIncognito` in
  `fixtures.js`). Skipped for an extension without `"incognito": "split"`.
- `tests/normal-recording.spec.js`: a real screen recording in the normal window as `BB_USER`, from `start` to the
  automatic upload: its console and network logs, the attached server capture and the video. It records the screen,
  so it runs only with `BB_HEADED=1` (picker auto-selected, as below).
- `tests/incognito-recording.spec.js`: a real screen recording in incognito, from `start` to the automatic upload:
  the picker is skipped by `--auto-select-desktop-capture-source=Entire screen` (`fixtures.js`), then MediaRecorder,
  the console and network logs, the server capture, stop, and the upload as `BB_INCOGNITO_USER` with its video. It
  records the screen, so it runs only with `BB_HEADED=1` (windows open on your desktop for about 15 s; page sound off,
  as tab sound needs a click on the icon). "Record this tab" can't be tested: `chrome.tabCapture` needs that click.
- `tests/discard.spec.js`: a headless screen recording discarded from the recorder (two clicks) keeps nothing: no
  recording, no crash-safety parts, no replay page, badge cleared; the server's pending folder is deleted (read with
  `docker exec`). The popup shows Discard only while recording. `recording-discard` through the API: another user
  (`BB_INCOGNITO_USER`) gets 404 and the capture stays; the owner deletes it. Nothing is uploaded.
- `tests/heartbeat.spec.js`: a headless screen recording (blank video) pings the server (`lastSeenAt`, `lastSavedAt`,
  `videoBytes` in the capture's `meta.json`, read with `docker exec`), stops with `server-stopped: stopped` after the
  server stopped the capture, and goes on after a 401 with "Server capture ended: logged out". Nothing is uploaded.
  Set the test override first (`{"pingMs":2000}`, see [Storage](../guide/storage.md)) or each test waits about a minute.
  It waits for the recorder page to close to know the recording was kept, not for `getState()` to clear: the state
  clears before the recorder saves, and opening the Recordings page in that gap recovers the half-saved recording as
  interrupted.
- `tests/lost-browser.spec.js`: through the API, a capture pinged once and then left silent is stopped by the server
  at its last ping (`stopReason` `browser-lost`, read with `docker exec`); one never pinged stays open. Set the test
  override first (`{"lostMs":5000,"checkMs":2000}`) or it waits over 3 minutes. Nothing is uploaded.
- `tests/recovery-stop.spec.js`: a partial recording left in IndexedDB as after a crash, for captures started and
  pinged through the API: `recoverPartials()` stops each capture at its `lastSavedAt` when it is within the bounds,
  else at `lastSeenAt` (read with `docker exec`). Needs no override (a short `lostMs` works too). Nothing is uploaded.
- `tests/time-limit.spec.js`: a headless screen recording shows the time left and the 2-minute warning, the capture's
  `meta.json` has `maxUntil`, and the recording stops itself with reason `time-limit`. Nothing is uploaded. Set the
  test override first (`{"minLimitMs":20000}`) or it runs for the full **Max recording length** (30 min).
- `tests/time-limit-no-capture.spec.js`: without server capture the recorder still has the time limit and no size
  guard: 30 minutes when no server was found, and the server's `maxRecordingMs` from an error answer that carries it (stubbed in
  the service worker's `fetch`). Needs no override. Nothing is uploaded.
- `tests/size-limit.spec.js`: the start response carries `maxSizeMb`, the recorder's bitrate is 1.5 Mbit/s, and with
  its size limit lowered to 1 byte it stops itself with reason `size-limit`. A headless blank recording delivers 0-byte
  chunks, so the spec feeds the real `ondataavailable` handler a 0-byte chunk (no stop) and then a 1 KB chunk (stop).
  Needs no override. Nothing is uploaded.
- `tests/liveness.spec.js`: recording liveness with real headless recordings, checked in the capture's `meta.json`:
  a normal stop (the app export runs), a crash (`pkill -9` on the test's own Chromium) stopped by the server as
  `browser-lost` at the last ping and kept through recovery and upload, a restart before `lostMs` whose recovery stop
  sets the last save (it keeps the Joget login with Chrome's "Continue where you left off"; without it the restarted
  browser is logged out and the server's lost-browser check closes the capture instead), the time limit with upload,
  a server stop, and the all-server log stopping after a crash (skipped for a user not in **Who can capture and see other users' server data**, like `cat`). The spec writes its own test override
  (`{"pingMs":5000,"lostMs":20000,"checkMs":5000,"minLimitMs":60000}`, with `docker exec` as your user) and puts back
  the file that was there after; about 4 minutes. Uploads are deleted.
- `tests/mask.spec.js`: the recorder's credential masking (`mask.js`) in node, no browser or server: URLs, headers,
  form and JSON bodies, free text, look-alike names left alone, the server's offer and the box, and long inputs.
- `tests/system-secrets.spec.js`: three headless screen recordings (blank video) as `BB_USER` (an admin, so both boxes
  are offered): no box ticked, **Record System Info secrets unmasked** only, **Record license secrets unmasked** only.
  The server-info snapshot is unmasked only for its own box (`secretsMasked`, `licenseMasked`); on Enterprise,
  `platform.systemKey` and `platform.net.address` stay `****` unless the license box is ticked (so does a non-empty
  `platform.license.signature`). The recordings are kept
  on the server; set `BB_CLEANUP=1` to delete them.
- `tests/curl.spec.js`: **Copy as cURL** (`toCurl` from `viewer.js`) in node: the command runs through a real bash with
  `curl` replaced by a function that prints its arguments, so a crafted method, URL, header or body stays one plain
  argument and runs nothing; real methods are kept.
- `tests/extension-trust.spec.js`: `Server.resolve` gives links only for http(s) on the upload server's own host and
  port; in the `theme.js` content script's world (reached over the DevTools protocol) `chrome.storage` is blocked and
  `get-state` gets no answer, while `display` still returns the theme.
- `tests/other-traces.spec.js`: against j8213's Glowroot, the recorded tab and a second session in its own browser
  (`BB_OTHER_USER`, default the same user) make the same slow request at the same moment (table lock, 4 s). The
  recording keeps only its own trace (Glowroot tag), and with **Include other users' traces** the second session's
  arrives about 30 s after the stop as `other`, with its user. It sets Glowroot's Servlet plugin **Session user
  attribute** through Glowroot's UI API (`BB_GLOWROOT_UI`, default `http://j8213.local:4001`) and puts the old
  config back after. About 1 minute.
- `tests/upload-form.spec.js`: the apps data and Mask data choices on the upload form, the `sampleData` parameter it sends, and the
  App data the server builds.

- `tests/export-import.spec.js`: for apps without data, with real data and with masked data: the server's Download
  ZIP (recording, server data, `app/apps.json`, the `.jwa`, same as the App tab's **Download .jwa**), the `.jwa`'s
  `data/` rows (real: original ids; masked: the idMap's new ids, `userN`), Import ZIP on the server, and the `.jwa`
  imported over iService through App Center's import form (a new iService version, its rows in the tables). The test
  deletes the version and the masked rows afterwards. Also Download HTML opened from disk with Joget blocked (App tab),
  its Theme and Text size pickers (kept after a reload and shared with the standalone viewer), the standalone viewer (`dist/blackbox-viewer.html`) with the server ZIP and with `session.json`, Import ZIP in the
  extension, and the extension's Download ZIP imported on the server. About 6 minutes (each ZIP waits for Glowroot data).

- `tests/server-recordings.spec.js`: a recording uploaded straight to the server is not listed on the Recordings page
  (it lists this browser's recordings only); one uploaded from this browser shows as upload history, linked to the
  server copy.
- `tests/server-detection.spec.js`: finding the server with no settings. Unit checks of the context rule and of
  `endpointFrom` (paths on the tab's own origin only). Against `e2e/stub-server.js`, a non-Joget backend on a free
  local port: `hello` refuses HTML, redirects, another service or API version, over 4 KB, a non-JSON type and a slow
  answer, and sends no cookies; discovery order (path override, `/.well-known/blackbox`, the Joget rule); a
  well-known answer pointing at another site is ignored; nothing is sent to a site without access (`localhost`); each
  recording uploads only to its own server, and **No server** and imported ones not at all; server capture follows
  the tab; masking follows the recording server's offer; the in-tab check (`Server.peek`): refused with nothing sent
  without access to the tab, same-origin and cookieless with it; the popup's **Allow**, "no server" note and fallback
  offer. Automation can't click the toolbar icon (activeTab), so the popup gets a real tab as its active tab, and the
  manifest's access to 127.0.0.1 stands in for activeTab while the popup is told it has no host access; and the move of an old Upload URL. Needs `BB_JOGET`
  for the Joget part only; uploads nothing to Joget.
- `tests/glowroot-standalone.spec.js`: a recording (quick settings: Glowroot trace files and data on) whose tab makes
  one slow request (a datalist read while the test holds a table lock for 4 s) and one failed one (a form load whose
  waiting query is killed: 500). BlackBox saves both traces; **Download Glowroot data** equals `glowroot/<node>.zip` in
  the Download ZIP, which holds only `data/` and `README.txt`; then, for each dist, the README's steps (`java -jar
  glowroot.jar`, the offline viewer) in a throwaway Java container (an `admin.json` with only `bindAddress` `0.0.0.0`,
  the port published on localhost only): the slow trace (≥ 2 s) and the error
  trace in the recording's window, both tagged with the capture id, and the Transactions page. Screenshots of each
  Glowroot's pages are in the test's output folder. About 2 minutes.

A failed test keeps a trace in `test-results/` (`npx playwright show-trace <trace.zip>`).
