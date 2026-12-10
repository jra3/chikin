# Attaching CDP clients through Selenium Grid's `se:cdp` proxy

Research note, 2026-12-10. Not an ADR: nothing here is decided.

**Question.** If each MCP session leased a headed Chrome from a Selenium Grid 4
pool instead of a chikin-provisioned container, could the CDP clients chikin
cares about attach through Grid's `se:cdp` WebSocket at full fidelity?
The clients: Playwright `chromium.connectOverCDP`, Playwright MCP
`--cdp-endpoint`, and chrome-devtools-mcp `--browserUrl` / `--wsEndpoint`
(Puppeteer `connect`). chikin today spawns chrome-devtools-mcp children with
`--browserUrl` (`gateway/src/cdm-spawn.ts:29`) and opens its own page-level
sockets for `chikin_snapshot`/`chikin_act` (`gateway/src/snapshot/index.ts:173`,
ADR 0007).

**Short answer.** Yes for `--wsEndpoint` and `connectOverCDP(ws://…)`: `se:cdp`
is a byte-faithful proxy of the **browser-level** target, so tabs, popups and
flatten auto-attach behave as they do against bare Chrome. No for `--browserUrl`
or any `http://` endpoint, because Grid serves no `/json/version`. Two
operational catches: Grid counts a session as idle unless the **browser** sends
frames, and only the browser-level socket is proxied (no `/devtools/page/<id>`).

**Sources and versions read.**

| Source | Version / commit |
|---|---|
| SeleniumHQ/selenium | trunk `920b024` (2026-12-10), after `selenium-4.54.0` (2026-11-23) |
| microsoft/playwright | `2bd9365` (1.66.0-next) |
| microsoft/playwright-mcp | `954f81a` (0.0.86, pins playwright 1.66.0-alpha-2026-12-09) |
| ChromeDevTools/chrome-devtools-mcp | `6bf1ebc` (1.16.0); chikin pins 1.1.1 |

Selenium paths below are relative to `java/src/org/openqa/selenium/` at
<https://github.com/SeleniumHQ/selenium/tree/920b02483bb5ab84a6a888b10fbca3209da0ac23/java/src/org/openqa/selenium>.

---

## 1. What `se:cdp` is

1. **The Node fills it in from chromedriver.** After session creation,
   `DriverServiceSessionFactory.readDevToolsEndpointAndVersion` reads
   `goog:chromeOptions.debuggerAddress` (chromedriver's `localhost:<port>`) and
   sets `se:cdp = http://<debuggerAddress>` and `se:cdpVersion = <browserVersion>`
   (`grid/node/config/DriverServiceSessionFactory.java:247-282`,
   `devtools/CdpEndpointFinder.java:107-133`).
2. **`LocalNode` rewrites it to a Grid URL** before returning caps to the
   client: `ws[s]://<public grid uri>/session/<id>/se/cdp`
   (`grid/node/local/LocalNode.java:1191-1206`, `rewrite` at `:1252`). The host
   is `--grid-url` if set, else the client-advertised `se:remoteUrl` (added in
   4.47.0, #17790; `resolvePublicGridUri` at `:1276`). Set `--grid-url` on iris
   so the URL is reachable from the gateway.
3. **The socket is browser-level.** When a client opens `/session/<id>/se/cdp`,
   `ProxyNodeWebsockets.findCdpEndpoint` GETs `/json/version` from chromedriver's
   debugger address and connects to its `webSocketDebuggerUrl`
   (`grid/node/ProxyNodeWebsockets.java:156-196`, `CdpEndpointFinder.java:61-88`).
   That URL is always `ws://…/devtools/browser/<id>`. There is no route to a
   page target: the only WS templates are `/se/cdp`, `/se/bidi`, `/se/fwd`,
   `/se/vnc` (`ProxyNodeWebsockets.java:63-66`).
4. **`se:cdpVersion` is not an alternative endpoint.** It is the browser
   version string, used by Selenium's own Java/.NET DevTools bindings to pick
   generated protocol classes. It carries no URL.
5. **Transport is a frame relay, not a CDP-aware proxy.** Since 4.45.0 (#17545)
   the Node installs `WebSocketFrameProxy` after the handshake and forwards
   text/binary frames verbatim (`ProxyNodeWebsockets.java:318-331`,
   `netty/server/WebSocketFrameProxy.java:88-155`). Since 4.42.0 (#17146) the
   Router splices a raw TCP tunnel to the Node by default (`--tcp-tunnel`,
   default `true`, `grid/router/httpd/RouterFlags.java:76-87`), so the Router is
   out of the data path. Message size is unbounded: server handshaker max frame
   is `Integer.MAX_VALUE` (`netty/server/WebSocketUpgradeHandler.java:159-161`),
   and the JDK client reassembles partial frames
   (`remote/http/jdk/JdkHttpClient.java:188-198`).

Consequence: whatever a client can do on Chrome's browser socket, it can do
through `se:cdp`, because Grid never parses a CDP message.

## 2. Per-capability check

| Capability | Through `se:cdp` | Basis |
|---|---|---|
| Browser-level target | Yes | §1.3 |
| `Target.setAutoAttach {flatten:true}`, sessions multiplexed by `sessionId` | Yes | Frames are relayed opaquely (§1.5). Playwright issues it on the browser session (`server/chromium/crBrowser.ts:91-98`); Puppeteer does the same in `connect`. |
| New tabs / popups / `window.open` | Yes | They are new targets on the same browser socket, picked up by auto-attach. Nothing in Grid sees them. |
| Page-level socket (`/devtools/page/<id>`) | **No** | No route (§1.3). chikin's ADR 0007 sockets must become `Target.attachToTarget {flatten:true}` sessions on a browser socket. |
| `/json/version`, `/json/list` over HTTP | **No** | Grid serves only the WS upgrade at `/se/cdp`. An HTTP GET under `/session/<id>/…` is routed to the Node's `executeWebDriverCommand` (`grid/node/Node.java:164, :244`) and on to chromedriver, which has no such command. Inferred from source, not run. |
| Screenshots | Yes | Large base64 messages pass whole (§1.5). Each one is buffered in memory on the Node. |
| File upload | Depends on the client, not Grid | `DOM.setFileInputFiles` takes paths on the **browser's** host. Playwright `connectOverCDP` without `isLocal` marks the browser remote and inlines files ≤50 MB as buffers (`server/fileUploadUtils.ts:62-75`, `chromium.ts:167-168`). chrome-devtools-mcp `upload_file` passes paths straight to `uploadFile` (`src/tools/input.ts:613-619`); a remote host gets zero-byte files (cdm issue #3727, closed 2026-12-09 and moved to crbug 595086002). chikin works around this today with a mirrored host path (`gateway/src/provisioner.ts:113-140`); Grid nodes would need the same mount. |
| Downloads | Depends on the client, not Grid | Chrome writes to a path on the **node**. Playwright `connectOverCDP` sends `Browser.setDownloadBehavior` with a `downloadPath` on the Playwright host (`crBrowser.ts:388-393`, `chromium.ts:150-158`), which does not exist on the node (Playwright #15999 is that failure on Grid 4.3). Playwright MCP passes `noDefaults: true`, which skips that call and leaves Chrome's default directory (`chromium.ts:145`; `packages/playwright-core/src/tools/mcp/browserFactory.ts:144-155`). Grid's own `--enable-managed-downloads` sets `download.default_directory` and exposes `/session/<id>/se/files` (`LocalNode.java:722`, `NodeFlags.java:283-292`); a CDP client that overrides download behaviour bypasses it. |
| Multiple concurrent CDP sockets | Up to 10 per session by default | `--connection-limit-per-session`, default 10 (`NodeOptions.java:77, :271-277`, enforced at `ProxyNodeWebsockets.java:109-114`; added 4.26.0, #14410). A cdm child plus per-call gateway sockets counts against it. |
| Ping/pong | Hop-by-hop | `WebSocketUpgradeHandler` answers pings itself (`:229-230`) and the Node pings every 30 s of write-idle (`WebSocketKeepAliveHandler.java:45`). Puppeteer's `keepAlive` (cdm ≥ the version with `wsOptions.keepAlive`, `src/BrowserManager.ts:482-483`) gets pongs from Grid, not Chrome. |

## 3. Idle and session timeouts with a CDP-only client

This is the main hazard.

1. **The session clock is `expireAfterAccess`.** `LocalNode.currentSessions` is
   a Caffeine cache with `expireAfterAccess(sessionTimeout)`; expiry stops the
   session and its browser (`LocalNode.java:255-259`, `stopTimedOutSession` at
   `:349`). Default `--session-timeout` is 300 s (`NodeOptions.java:75`); the
   flag text says it kills "a session that has not had any activity in the last
   X seconds" (`NodeFlags.java:75-79`).
2. **Only browser→client frames count as activity.** The CDP listener calls
   `node.isSessionOwner(id)` (a cache `getIfPresent`, i.e. an access) in
   `onText`/`onBinary` for frames arriving **from Chrome**
   (`ProxyNodeWebsockets.java:122, :458-477`). Client→browser frames go through
   `WebSocketFrameProxy` and touch nothing. Every CDP command still counts,
   because its response comes back from Chrome. Pings never count.
3. **So an idle MCP session dies at the session timeout.** Puppeteer and
   Playwright send no periodic CDP commands of their own. An agent that leaves
   a leased browser untouched for 5 minutes loses it unless a page happens to
   emit events on an enabled domain. Mitigations: raise `--session-timeout` to
   the lease length, or have the gateway send a cheap CDP command (e.g.
   `Browser.getVersion`) or a WebDriver `GET /session/<id>/url` on a timer.
   The WebDriver path also refreshes the cache via `getIfPresent`.
4. **The transport stays up on its own.** With the TCP tunnel, the Router
   closes after 120 s with no bytes in a direction
   (`netty/server/TcpUpgradeTunnelHandler.java:319-337`), but the Node's 30 s
   pings and the client library's automatic pongs keep both directions busy.
   Fixed in 4.42.0 (#17197), 4.45.0 (#17578).
5. **Disconnecting does not end the session.** Closing the CDP socket only
   releases a connection slot. The lease owner must `DELETE /session/<id>`.
6. **Known open bug.** SeleniumHQ/selenium#18062 (opened 2026-09-21, open):
   on 4.48.0/4.49.0 the Node stops a timed-out session but the Hub keeps it in
   `/status` and the Session Map, so slots leak until restart. Last reported
   good: 4.44.0. Pin a version and check this before relying on timeouts.

## 4. Per-client verdict

### chrome-devtools-mcp

- `--wsEndpoint` / `-w` takes a browser-level `ws://` URL and passes it to
  `puppeteer.connect({browserWSEndpoint})`; `--wsHeaders` (JSON) only applies
  with `--wsEndpoint` (`docs/configuration.md:77-87`,
  `src/BrowserManager.ts:455-492`). Added in 0.9.0 (2025-10-22, #404), so
  chikin's pinned 1.1.1 has both (`build/src/browser.js:46-53`).
- `--browserUrl` makes Puppeteer GET `<url>/json/version`, which Grid does not
  serve (§2). **Use `--wsEndpoint=<se:cdp>`.** Alternatively the gateway, which
  already answers `/json/version` for its CDP lane (ADR 0005,
  `gateway/src/cdp.ts:56-64`), could synthesise one pointing at the Grid URL.
- cdm docs say a page-level URL attaches but browser-wide tools then fail with
  `Target.getBrowserContexts: Not allowed` (issue #3689). `se:cdp` is
  browser-level, so this does not apply.
- Fidelity otherwise matches today's attach mode: same Puppeteer `connect`, same
  limits as any `--browserUrl` user (e.g. PWA tools need a pipe connection,
  `docs/configuration.md:63`).

### Playwright `chromium.connectOverCDP`

- Accepts a `ws://` URL directly and skips discovery (`urlToWSEndpoint`,
  `server/chromium/chromium.ts:427-429`); an `http://` URL triggers
  `/json/version/`, which fails on Grid. Docs:
  `docs/src/api/class-browsertype.md:172-230`.
- Playwright already uses `se:cdp` this way in its experimental
  `SELENIUM_REMOTE_URL` mode (`chromium.ts:278-287`), and docs flag that mode
  as at risk if Selenium drops CDP
  (<https://github.com/microsoft/playwright/blob/main/docs/src/selenium-grid.md>).
- Fidelity caveat comes from Playwright itself, not Grid: "significantly lower
  fidelity than the Playwright protocol connection", and Chrome launched
  without Playwright's argument list may break some features
  (`class-browsertype.md:184-190`). chromedriver's launch flags apply here.

### Playwright MCP `--cdp-endpoint`

- Calls `connectOverCDP(cdpEndpoint, {headers, timeout, noDefaults: true,
  maxPageAttachTime: 10000})` (`packages/playwright-core/src/tools/mcp/browserFactory.ts:144-155`
  in microsoft/playwright; flags in playwright-mcp `README.md:417-419`).
  Pass the `se:cdp` ws URL. `noDefaults` means it does not hijack download
  behaviour (§2).

## 5. BiDi as an alternative

Request `webSocketUrl: true` and Grid returns
`ws://<grid>/session/<id>/se/bidi`, proxied the same way (`LocalNode.java:1208-1240`,
`--enable-bidi` default true). It is not a drop-in for these clients:
chrome-devtools-mcp and Playwright's Chromium path speak CDP only. Puppeteer
has a WebDriver BiDi mode, but cdm does not expose it. Playwright's Grid page
links a Selenium maintainer comment that CDP exposure may not last
(<https://github.com/SeleniumHQ/selenium/issues/11590#issuecomment-1436113950>).

## 6. Version floor and Grid flags

- Selenium ≥ 4.45.0 for the frame fast path and WS proxy race fixes (#17435,
  #17543, #17545, #17578); 4.42.0 for the TCP tunnel and idle-disconnect fixes
  (#17146, #17197); 4.40.0 for WS connection-counter leaks (#17106).
  Avoid 4.48.0–4.49.0 until #18062 is resolved (source: `java/CHANGELOG`).
- Node flags: `--grid-url`, `--session-timeout` (sized to the lease),
  `--connection-limit-per-session`, `--enable-cdp true` (default).
- chrome-devtools-mcp ≥ 0.9.0 for `--wsEndpoint`/`--wsHeaders`.

## 7. Not verified here

- Nothing was run against a live Grid. The `/json/version` 404 and the idle
  kill are read from source, not observed.
- Whether chromedriver's own CDP client interferes with a second client's
  `waitForDebuggerOnStart` auto-attach. Chrome supports multiple clients; no
  Grid-specific issue was found.
- Grid docs on selenium.dev (CLI options:
  <https://www.selenium.dev/documentation/grid/configuration/cli_options/>)
  were not checked line by line against trunk; the flag defaults above come
  from source.
