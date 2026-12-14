# Moving files onto and off a leased Selenium Grid node

Research note, 2026-12-14. Not an ADR: nothing here is decided.

**Question.** On a Grid-leased Chrome, chrome-devtools-mcp's `upload_file`
passes a path from the gateway's machine to `DOM.setFileInputFiles`, so the page
gets a zero-byte file (cdm #3727), and Chrome saves downloads on the node. How
can the gateway put a file on the node before `DOM.setFileInputFiles`, and get a
download back? The pool allows chikin only three kinds of WebDriver traffic:
create session, delete session and a keepalive that opens no window. Any
chromedriver command that attaches to a tab leaks automation traces
(see `research/chromedriver-stealth`).

**Short answer.** Use Grid's own file endpoints for both directions. Neither
reaches chromedriver.

- **Upload:** the gateway POSTs the file to `/session/<id>/se/file`. The Node
  unzips it into a temp dir inside the node container and returns its absolute
  path. The gateway then replaces the path in the outgoing CDP
  `DOM.setFileInputFiles` frame, or in the `upload_file` MCP arguments, with the
  node path.
- **Download:** create the session with `se:downloadsEnabled: true`.
  `selenium/node-chrome` already starts with managed downloads on. Chrome then
  saves to a per-session directory the Node owns. Optionally, the gateway sends
  `Browser.setDownloadBehavior {behavior:"default", eventsEnabled:true}` on its
  own browser-level CDP session to get `downloadWillBegin` and `downloadProgress`
  events (with `filePath` on completion) without moving the destination. It then
  fetches the file with `POST /session/<id>/se/files`
  `{"name":…, "format":"application/octet-stream"}`.

CDP alone cannot read a file off the browser host:
`Network.loadNetworkResource` refuses `file://`, and `IO.read` takes only stream
handles. CDP has no command that writes a file either. `Fetch` interception can
capture network downloads in flight, but it misses `blob:`/`data:` downloads
that pages generate in JavaScript. chrome-devtools-mcp has no remote-file flag
or download tool in 1.1.1 or in trunk.

Everything below was read from source and docs. Nothing was run against a live
Grid or Chrome.

## Sources and versions read

| Source | Version / commit |
|---|---|
| SeleniumHQ/selenium | trunk `86ce4f2` (2026-12-14), after `v4.55.0` in `java/CHANGELOG` |
| SeleniumHQ/docker-selenium | trunk `e1485ae52a` (2026-12-14), via GitHub API |
| Selenium docs | <https://www.selenium.dev/documentation/grid/configuration/cli_options/> fetched 2026-12-14 |
| ChromeDevTools/devtools-protocol | `1b97eb9` (2026-12-12, "Roll protocol to r1770789"), `json/browser_protocol.json` |
| Chromium | main `c3e5e8b3f5` (2026-12-14): `content/browser/devtools/protocol/{network,browser,dom}_handler.cc`, `devtools_download_manager_delegate.cc`, `content/public/browser/devtools_agent_host_client.cc` |
| ChromeDevTools/chrome-devtools-mcp | tag `chrome-devtools-mcp-v1.1.1` (`3ba70d35`, 2026-05-27, chikin's pin) and trunk `111def78` (v1.16.0+30) |
| chrome-devtools-mcp as installed | `gateway/node_modules/chrome-devtools-mcp` 1.1.1, bundling puppeteer-core 25.1.0 (`build/src/third_party/index.js`) |
| jra3/chikin | `main` `075a430` |

Selenium paths are relative to `java/src/org/openqa/selenium/` at
<https://github.com/SeleniumHQ/selenium/tree/86ce4f2e05a95425fd609b758ca60925c36b3111/java/src/org/openqa/selenium>.

---

## 1. Grid's file endpoints

### 1.1 Routing: the Node answers them itself

- The Node binds `POST /session/{id}/se/file` → `UploadFile`, and
  `GET|POST|DELETE /session/{id}/se/files` → `DownloadFile`
  (`grid/node/Node.java:167-178`). `Route.combine` checks routes in reverse
  order (`remote/http/Route.java:326-333`), so these match before the
  catch-all `ForwardWebDriverCommand` that relays to chromedriver
  (`Node.java:162-164`, whose comment says it "needs to be the last route").
- The Router passes everything under `/session/` to the session's Node
  (`grid/router/Router.java:68`).
- `LocalNode.uploadFile` and `downloadFile` touch the Node's filesystem only.
  They hand off to `executeWebDriverCommand` only when
  `ActiveSession.isRemoteFileSystem()` is true (`LocalNode.java:893-899,
  1071-1081`). That is true only for Docker, Kubernetes and relay sessions
  (`grid/node/docker/DockerSession.java:81`, `kubernetes/KubernetesSession.java:83`,
  `relay/RelaySessionFactory.java:218`; default `false` at
  `grid/node/ActiveSession.java:53`, forwarding added in 4.48.0, #17914). A
  static `selenium/node-chrome` runs chromedriver as a local driver service, so
  neither call reaches chromedriver, and neither attaches to a tab or touches a
  window.
- One side effect helps: `downloadFile`/`uploadFile` call
  `currentSessions.getIfPresent(id)`. `currentSessions` is the
  `expireAfterAccess` cache that decides session idle timeout
  (`LocalNode.java:255-259`), so these calls also count as keepalive. Inferred
  from Caffeine semantics; not observed.

So these endpoints are Grid HTTP traffic, not chromedriver traffic. They fit the
constraint as long as the pool's allowlist is defined as "no chromedriver
commands" and not as "only these three HTTP routes". The allowlist needs an
entry for `/se/file` and `/se/files`.

### 1.2 Upload: `POST /session/{id}/se/file`

- Body: `{"file": "<base64 zip>"}`. The zip must hold exactly one file. Anything
  else fails with "Expected there to be only 1 file" (`LocalNode.java:1071-1104`).
- The Node unzips into
  `TemporaryFilesystem.getDefaultTmpFS()/session<id>/upload…file/`
  (`getUploadsFilesystem`, `LocalNode.java:825-832`) and returns
  `{"value": "<absolute path>"}` (`:1106`). The file keeps its zip entry name, so
  the page sees the real filename. Since 4.40.0 the zip also keeps mtime
  (#16935).
- Selenium's own client builds the body the same way:
  `RemoteWebElement.upload` → `Zip.zip(localFile)` →
  `DriverCommand.UPLOAD_FILE` (`remote/RemoteWebElement.java:119-127`,
  `remote/DriverCommand.java:348-349`). Normally `sendKeys` then gives that path
  to chromedriver. chikin would skip `sendKeys` and give the path to CDP.
- The path is valid for Chrome because in `selenium/node-chrome` the Node JVM and
  Chrome share one container. The temp dir is deleted when the session ends
  (`LocalNode.java:231-240`). Node restarts after each lease clean it anyway.
- Costs: the file is held in memory as a base64 JSON string, about 1.33× its
  size plus the zip. No Netty aggregator limit turned up in
  `netty/`, but large uploads were not tested.
- The selenium.dev docs do not document this endpoint. It is an internal Grid
  route that Selenium's clients use. It has existed since Grid 4's first
  releases (`java/CHANGELOG`: "Added file upload endpoint to the new grid").

### 1.3 Download: managed downloads and `/session/{id}/se/files`

- The Node must run with `--enable-managed-downloads true`. docker-selenium sets
  `SE_NODE_ENABLE_MANAGED_DOWNLOADS="true"` in `NodeChrome/Dockerfile`, and
  `NodeBase/start-selenium-node.sh:65-66` turns that into the flag. The upstream
  default without the image is `false` (selenium.dev CLI options).
- The session request must carry `"se:downloadsEnabled": true`
  (`remote/CapabilityType.java:33`). The Distributor then matches only Nodes with
  managed downloads on (selenium.dev docs). This is a capability on the
  create-session call chikin already makes, so it adds no traffic.
- At session creation the Node creates a per-session temp dir and merges Chrome
  prefs `download.prompt_for_download=false`, `download.default_directory=<dir>`
  and `savefile.default_directory=<dir>` into `goog:chromeOptions`
  (`LocalNode.java:595-614, 706-725`). chromedriver writes those prefs at launch.
  No later WebDriver command is involved.
- Endpoints (`LocalNode.java:893-1069`):
  - `GET …/se/files` → `{"value":{"names":[…],"files":[{name, creationTime, lastModifiedTime, size}]}}`.
  - `POST …/se/files {"name": "<file>"}` → zipped base64 JSON, or with
    `"format":"application/octet-stream"` a raw binary body with
    `Content-Length`/`Last-Modified` (`fileAsBinaryResponse`, `:1011-1019`;
    added in 4.39.0, #16627 "download large files"). Use the binary form.
  - `DELETE …/se/files` empties the directory.
- Watch for: in-progress `.crdownload` files appear in the listing. Chrome may
  rename the file on collision (`name (1).pdf`). Filenames with spaces returned
  500 before 4.49.0 (#17968). The old `GET …/se/files/{name}` was removed in
  4.49.0 (#17982).
- `se:downloadsEnabled` only sets Chrome prefs. Any CDP client that calls
  `Browser.setDownloadBehavior` with `allow`/`allowAndName` and its own
  `downloadPath` moves downloads out of the managed dir, and `/se/files` will not
  list them (§3.1). Playwright `connectOverCDP` without `noDefaults` does this
  (see `research/grid-cdp-proxy` §2). cdm does not: neither 1.1.1 nor trunk
  passes a `downloadBehavior`, and Puppeteer's `_attach` calls
  `setDownloadBehavior` only when one is given (bundled puppeteer-core 25.1.0,
  `third_party/index.js:65000-65004`).

### 1.4 Version floor

Selenium ≥ 4.39.0 for binary downloads and ≥ 4.49.0 for the filename-with-spaces
fix. The earlier `grid-cdp-proxy` note says to avoid 4.48.0–4.49.0 because of
#18062 (still open on 2026-12-14). The pool is already on ≥ 4.45, so **≥ 4.50.0**
covers both.

## 2. Gateway-side rewrite of uploads

The gateway relays cdm's CDP socket to the lease's `se:cdp`, so it sees every
client→browser frame. It also parses MCP `tools/call` frames already
(`gateway/src/bridge.ts:558-590`). The rewrite can sit at either layer.

### 2.1 Where cdm's upload ends up

- cdm 1.1.1 `upload_file` takes a single `filePath` (`src/tools/input.ts:447-495`
  at v1.1.1). It calls `ElementHandle.uploadFile(filePath)`. If that throws, it
  clicks the element and calls `FileChooser.accept([filePath])`.
- Both paths reach the same CDP call. Puppeteer's `uploadFile` resolves relative
  paths against **its own** cwd and sends
  `DOM.setFileInputFiles {objectId, files, backendNodeId}` on the page's
  session (`third_party/index.js:58587-58620`). `FileChooser.accept` calls
  `element.uploadFile` (`:56839-56842`). Nothing checks that the file exists.
  Upstream treats that as intended: #2944, closed 2026-10-13, says file validity
  "is only checked when the browser uses the path".
- Trunk takes `filePaths: string[]` (multi-file since v1.8.0, #2257) and
  describes them as "local to the browser instance (not the MCP)"
  (`src/tools/input.ts:579-655` at `111def78`). The API change matters for an
  MCP-layer rewrite.

### 2.2 Option A: rewrite the CDP frame

On a client→browser frame with `method: "DOM.setFileInputFiles"`:

1. Hold the frame. For each `params.files[i]`, read the file from the gateway
   host (today the per-name scratch dir, `gateway/src/provisioner.ts:112-143`),
   zip it as a single entry, and `POST /session/<id>/se/file`.
2. Replace `files[i]` with the returned node path and forward the frame. The
   reply comes back under the same `id`, so cdm sees nothing different.
3. Treat `Page.handleFileChooser {paths}` (new browser-side chooser
   interception, experimental) and `Input.dispatchDragEvent {data.files}` the
   same way. Both take paths on the browser host. cdm does not send either today.

Pros: works with any CDP client on the lane (cdm, Playwright CDP lane,
`chikin_act`), for any cdm version and either `upload_file` API, and runs after
cdm's own path validation. Cons: the gateway parses every client frame, or at
least filters on the method string. It must hold one frame while other frames
on the same session keep flowing. Files that do not exist on the gateway need
an error mapped back as a CDP error reply.

### 2.3 Option B: rewrite `upload_file` arguments

In the MCP bridge, intercept `tools/call` `upload_file`. Stage the file via
`/se/file` and rewrite `filePath` (1.1.1) or `filePaths[]` (≥1.8.0) to the node
path before cdm sees the call. The pinned version needs no CDP parsing.

Catches:
- cdm 1.1.1 runs `context.validatePath(filePath)` against MCP roots, but only
  when the client negotiated roots (`src/McpContext.ts:183-215` at v1.1.1). A
  node path will not resolve on the gateway, so this fails if roots are set.
- In trunk, `upload_file` paths are validated only when cdm thinks the browser
  is local: `browser.process()` exists or the ws endpoint is localhost or this
  machine (`src/ToolHandler.ts:161-185`, `src/utils/url.ts:117-133`; since
  v1.8.0, #2573). If cdm reaches the lease through a gateway proxy at
  `localhost`, trunk would check the node path against `--workspace` (default
  OS temp dir) on the gateway host. Either point cdm at a non-local hostname or
  use Option A.
- The success text echoes the node path, not the agent's path. Cosmetic.

Neither option helps an MCP client on another machine. The gateway can only
stage files it can read itself, which is the same limit as today's shared
scratch dir.

## 3. CDP-only routes

### 3.1 `Browser.setDownloadBehavior` and the download events

- Params: `behavior` (`deny|allow|allowAndName|default`), `browserContextId`,
  `downloadPath` (required for `allow`/`allowAndName`), `eventsEnabled`
  (default false). Experimental (`browser_protocol.json`).
- Implementation (`browser_handler.cc:553-612`,
  `devtools_download_manager_delegate.cc:58-121`): one override per browser
  context, last writer wins. The override handle belongs to the CDP session that
  set it, and the behavior falls back to `DEFAULT` when that handle is released,
  i.e. when the session that set it disconnects. `DEFAULT` hands the download to
  Chrome's normal delegate, which uses the prefs. In headed Chrome on a managed
  node that is Grid's directory. `allowAndName` saves as `<downloadPath>/<guid>`.
  `eventsEnabled` is turned on per session whatever the behavior is
  (`SetDownloadEventsEnabled`).
- Events: `Browser.downloadWillBegin {frameId, guid, url, suggestedFilename}`
  and `Browser.downloadProgress {guid, totalBytes, receivedBytes, state,
  filePath?}`. `filePath` is experimental and set when `state=completed` from
  `DownloadItem::GetTargetFilePath()` (`browser_handler.cc:789-806`); `downloadWillBegin` is gated only on `download_events_enabled_` (`:829-843`).
  `Page.downloadWillBegin`/`Page.downloadProgress` and `Page.setDownloadBehavior`
  are deprecated in favour of the `Browser.*` ones.
- Use with Grid: `behavior:"default", eventsEnabled:true` on the gateway's own
  browser-level socket gives completion events and the final filename without
  moving downloads out of the managed dir. Fetch the file with
  `POST /se/files {name: basename(filePath)}`. Using `allow`/`allowAndName` with
  some other path is also possible, but then nothing can read the file back
  (below).

### 3.2 Reading a file off the browser host over CDP: not possible

- `Network.loadNetworkResource` would return an `IO.StreamHandle` for a URL, but
  `CreateNetworkFactoryForDevTools` returns no loader for `file:`
  (`network_handler.cc:4485-4498`), so a `file://` URL fails with "Unsupported
  URL scheme" (`:4513-4516`, `:4600-4602`). It accepts only http(s) and
  embedder non-network schemes.
- `IO.read` reads only stream handles: a handle from another method, or
  `blob:<uuid>` (`IO.StreamHandle` type). Neither names a path.
- Getting at the file by loading `file://` into a tab is page-visible work, and
  binary data loses fidelity. Not considered further.

### 3.3 `Fetch` interception of the download response

- `Fetch.enable {patterns:[{requestStage:"Response"}]}` →
  `Fetch.requestPaused` with response headers →
  `Fetch.takeResponseBodyAsStream` (must be paused at HeadersReceived; then the
  request must be fulfilled or failed) → `IO.read` chunks (base64) → `IO.close`.
  The alternative is `Fetch.getResponseBody`, a single string, which conflicts
  with taking a stream.
- This gets bytes to the gateway without the disk or Grid. Gaps:
  - Downloads that pages build in JavaScript (`blob:`/`data:` URLs with
    `<a download>`) never touch the network, so `Fetch` misses them. Many
    "Export CSV" buttons work this way.
  - The gateway has to recognise a download from headers alone
    (`Content-Disposition: attachment`, a non-renderable MIME type) before
    Chrome decides.
  - Whether `<a download href=https://…>` downloads go through DevTools'
    interception (they are started by the browser's download manager, not a
    frame loader) was **not verified**. Playwright, for example, captures
    downloads with `setDownloadBehavior` rather than `Fetch`.
  - Fetch has to be enabled on every page/popup session, alongside cdm's own
    Network use.
- Verdict: a supplement at most, not the main path.

### 3.4 Writing a file onto the browser host over CDP: only as a download side effect

No CDP command writes a file. `DOM.setFileInputFiles`, `Page.handleFileChooser`
and `Input.dispatchDragEvent` all take paths that must already exist on the
browser host. The one way to write is to trigger a download whose bytes the
gateway controls: `Browser.setDownloadBehavior {allowAndName, downloadPath}`,
then make a frame fetch a URL the gateway answers with
`Fetch.fulfillRequest {body, Content-Disposition: attachment}`, then wait for
`downloadProgress completed` and use `filePath`. This needs a navigation or
fetch in a page the agent is using. Whether that fires `beforeunload` or shows
in history was not checked. It also overrides download behavior for the whole
context while it runs. `/se/file` does the same job with no page involvement.

A file can also be set without any file on disk: script in an isolated world
builds a `File`, sets `input.files = dataTransfer.files`, and dispatches
`input`/`change` (the approach OpenClaw #216221 took, per cdm #3727).
`DOM.setFileInputFiles` fires the events from the browser. The script route's
events are `isTrusted: false`, it cannot serve native file choosers or the File
System Access API, and the bytes go through `Runtime` calls. It is a fallback
for non-Grid remotes, not a better option here.

## 4. chrome-devtools-mcp flags and later versions

- 1.1.1's CLI options (`src/bin/chrome-devtools-mcp-cli-options.ts`) include no
  remote-file, upload-source or download option. The only file-related check is
  MCP-roots `validatePath`.
- Trunk adds `--workspace`/`--filesystem-root` (default OS temp dir) and the
  deprecated `--allowUnrestrictedPaths` (`src/config/mcp-options.ts:284-304`).
  These restrict **local** paths. Since v1.8.0, `upload_file` paths are not
  validated for remote browsers (#2573). Still no download tool or
  `downloadBehavior` option.
- Upstream issues, all migrated to crbug when GitHub issues closed on 2026-12-09
  (#3648):
  - #3727 "Support uploading MCP-host files to remote Chrome" → crbug 595086002.
    Proposes a `localFilePaths` mode that streams bytes, modelled on OpenClaw
    #216221. Not implemented in trunk `111def78`.
  - #2397 "Add MCP tool to configure download behavior" closed NOT_PLANNED →
    crbug 537321812. The maintainer would consider it "via a server startup
    flag rather than allowing arbitrary filesystem paths". #284 is a duplicate.
  - #2944: upload path validity is checked only by the browser, by design.

## 5. Recommendation sketch (for the decision, not decided)

1. **Upload:** Option A (CDP frame rewrite of `DOM.setFileInputFiles`) plus
   `/se/file` staging. It is version-proof for cdm and covers the CDP lane.
   Option B is fewer lines on the pinned 1.1.1 but breaks on the trunk API
   change and local-path validation.
2. **Download:** `se:downloadsEnabled:true` at create-session, gateway
   `Browser.setDownloadBehavior {default, eventsEnabled}` for completion events,
   `POST /se/files` binary fetch. Expose it through a gateway tool, since cdm has
   none.
3. Pool allowlist: allow `POST /session/<id>/se/file` and
   `GET|POST|DELETE /session/<id>/se/files` alongside create, delete and
   keepalive. They never reach chromedriver (§1.1).

## 6. Not verified here

- No live Grid or Chrome run. Routing, the absence of chromedriver traffic, the
  keepalive side effect and download prefs come from reading source.
- Whether chromedriver's prefs survive if the pool launches Chrome with its own
  `--user-data-dir` profile (chromedriver writes prefs into the profile it
  uses).
- Upload size limits through Router and Node, and memory use for large files.
- `Fetch` coverage of `<a download>` downloads (§3.3) and page-visible side
  effects of the download-to-write trick (§3.4).
- `Browser.downloadProgress.filePath` is experimental and "not guaranteed to be
  set" per the protocol docs. Fall back to `GET /se/files` and diff the
  listing.
