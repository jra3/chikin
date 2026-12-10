# Automation traces of a chromedriver-launched Chrome (Selenium Grid) vs chikin today

Research note, 2026-12-10. Nothing here is decided and no ADR records it.

**Question.** A Selenium Grid node launches headed Google Chrome under Xvfb
through chromedriver, and an MCP client then drives it over CDP. Which
automation traces does that leave in the page? Which ones do
`--disable-blink-features=AutomationControlled` and
`excludeSwitches: ["enable-automation"]` remove? What changes when the CDP
client is Patchright, plain Playwright, or Puppeteer/chrome-devtools-mcp? And
what should bot.sannysoft.com and CreepJS flag in each case, compared with
today's chikin, where `entrypoint.sh` launches Chrome directly?

**Short answer.** Grid plus chromedriver can be made to pass the
`navigator.webdriver` checks that sannysoft and CreepJS run. It still leaves
things today's chikin does not have: eight `window.cdc_adoQpoasnfa76pfcZLmcfl_*`
globals in every tab chromedriver attached to, chromedriver's own
`Runtime.enable` on those tabs, `--disable-popup-blocking`, and a fresh temp
profile for each session. None of these come from the CDP client, so Patchright
over `connectOverCDP` cannot remove them. Its launch-flag patches never run on a
Chrome it did not launch, and its protocol patches only cover its own traffic.

## Sources and versions

Every file:line below refers to these checkouts, cloned 2026-12-10.

| Source | Version |
|---|---|
| Chromium (chromedriver + Chrome) | `chromium/chromium` main `d2e80682fc`, `chrome/VERSION` 161.0.8214.0. A stable chromedriver may lag main, but the code cited here has looked the same for many milestones (*unverified per milestone*). |
| Patchright driver | `Kaliiiiiiiiii-Vinyzu/patchright` `1ebd42b`, latest tag v1.65.2 |
| Patchright Node package (README) | `Kaliiiiiiiiii-Vinyzu/patchright-nodejs` `6aed4bd` |
| Playwright | `microsoft/playwright` tag v1.65.2 (`be480cb5ad`) |
| Puppeteer | `puppeteer/puppeteer` tag puppeteer-v26.1.0 |
| chrome-devtools-mcp used by chikin | 1.1.1 (`gateway/package.json`), which bundles puppeteer-core 25.1.0 (`gateway/node_modules/chrome-devtools-mcp/build/src/third_party/index.js`, `packageVersion = '25.1.0'`) |
| undetected-chromedriver | `ultrafunkamsterdam/undetected-chromedriver` `757ed6a` (2025-07-05), v3.5.5 |
| docker-selenium | release 4.54.0-20261124, `NodeChrome/wrap_chrome_binary` on master |
| bot.sannysoft.com | `index.html`, `fpCollect.min.js`, `fpScanner.js` fetched 2026-12-10 |
| CreepJS | `abrahamjuliot/creepjs` `10aa672` (2026-06-11) |
| Brotector (detector by the Patchright author) | `kaliiiiiiiiii/brotector` `98b3309` (2024-12-03) |
| Castle (detection vendor) | <https://castle.io/blog/why-a-classic-cdp-bot-detection-signal-suddenly-stopped-working-and-nobody-noticed> (A. Vastel, 2025-08-28) |

Chromium paths below are relative to `chrome/test/chromedriver/` for
chromedriver, or to the repo root otherwise.

---

## 1. What chromedriver leaves in Chrome

### 1.1 Default switches

chromedriver adds these to every desktop launch (`chrome_launcher.cc:87-114`,
merged in `GetDesktopSwitches()` at `:985-995`):

- Common: `--disable-popup-blocking`, `--enable-automation`,
  `--allow-pre-commit-input`, `--disable-features=IgnoreDuplicateNavs,Prewarm`
  (merged; `capabilities.cc:1250-1256` treats `disable-features` as
  multi-valued), `--disable-background-networking`,
  `--disable-background-timer-throttling`,
  `--disable-backgrounding-occluded-windows`.
- Desktop: `--disable-hang-monitor`, `--disable-prompt-on-repost`,
  `--disable-sync`, `--no-first-run`, `--disable-client-side-phishing-detection`,
  `--disable-default-apps`, `--log-level=0`, `--password-store=basic`,
  `--use-mock-keychain`, `--test-type=webdriver`, `--no-service-autorun`.
- Conditional: `--enable-logging` (`:163-172`), `--ignore-certificate-errors`
  when `acceptInsecureCerts` is set (`:174-176`), and
  **`--remote-debugging-port=0`** unless the caller supplied a port or pipe
  (`:199-202`).
- With no `--user-data-dir`, chromedriver creates a **fresh temp profile** and
  opens `data:,` (`:225-233`).

docker-selenium's Chrome wrapper also prepends `--no-sandbox` and any
`SE_BROWSER_ARGS_*` env values to every launch (`NodeChrome/wrap_chrome_binary`).

### 1.2 `navigator.webdriver` and the AutomationControlled feature

- `Navigator::webdriver()` returns true when the Blink runtime feature
  `AutomationControlled` is on, or when CDP `Emulation.setAutomationOverride`
  asks for it (`third_party/blink/renderer/core/frame/navigator.cc:81-88`). The
  IDL attribute is unconditional (`navigator_automation_information.idl`), so
  without automation the value is `false`, never `undefined`.
- Four inputs turn `AutomationControlled` on (`content/child/runtime_features.cc`):
  `--enable-automation` (`:338`), `--headless` (`:339`),
  `--remote-debugging-pipe` (`:340`), and **`--remote-debugging-port=0`**
  (`:377-392`). The comment there says the port-0 rule exists because "this is
  how ChromeDriver launches the browser by default". A specific non-zero port
  does not turn it on.
- `--disable-blink-features=...` is applied **last**, after all of the above
  (`runtime_features.cc:638-646`). So `--disable-blink-features=AutomationControlled`
  beats every one of the four inputs.

Consequence: under chromedriver, **excluding `enable-automation` alone does not
fix `navigator.webdriver`**, because `--remote-debugging-port=0` still turns the
feature on. Fixing it takes the blink flag, or an explicit non-zero
`--remote-debugging-port` in `args`, which chromedriver keeps (`:195-202`).

### 1.3 The infobars

- "Chrome is being controlled by automated test software" is shown only when
  `--enable-automation` is on the command line
  (`chrome/browser/ui/startup/infobar_utils.cc:96-99, :198-208`). Excluding the
  switch removes it.
- An "unsupported command-line flag" infobar appears for flags in `kBadFlags`
  (`chrome/browser/ui/startup/bad_flags_prompt.cc`). That list includes
  `--no-sandbox` **and `--disable-blink-features`**. It is skipped entirely
  when `--test-type` or `--enable-automation` is present
  (`infobar_utils.cc:227-232` return early before `ShowBadFlagsPrompt` at
  `:249-250`). Under chromedriver, `--test-type=webdriver` hides it. Under
  chikin, which has no `--test-type`, it is shown (see section 4). Both infobars
  can be turned off by the `CommandLineFlagSecurityWarningsEnabled` policy
  (`infobar_utils.cc:75-90`).
- Infobars are browser UI and invisible to page script, apart from shrinking
  `innerHeight` on the tab that shows one (*inferred, not measured*).

### 1.4 `cdc_` globals

Each time chromedriver attaches a page-level DevTools client, it runs a script
both via `Page.addScriptToEvaluateOnNewDocument` and immediately via
`Runtime.evaluate` (`chrome/devtools_client_impl.cc:630-670`). The script sets:

```
window.cdc_adoQpoasnfa76pfcZLmcfl_{Array,Object,Promise,Proxy,ShadowRoot,Symbol,JSON,Window}
```

The globals are enumerable window properties. Brotector finds them with
`for (prop in window) prop.match(/cdc_[a-z0-9]/i)` (`brotector.js:198-205`).
**No switch or capability turns this off.** It is not the legacy
`document.$cdc_asdjflasutopfhvcZLmcfl_` that older write-ups (and sannysoft)
look for.

Scope (*inferred from source, not observed at runtime*): chromedriver attaches
to a tab only when a WebDriver command enumerates windows, via
`ChromeImpl::UpdateWebViews` from `GetWebViewIdForFirstTab` /
`GetTopLevelWebViewIds` (`chrome/chrome_impl.cc:91-150`). Session creation
attaches the initial tab. Once registered, the new-document script runs on every
later navigation in that tab. A tab opened afterwards purely over CDP is not
attached until some WebDriver command (for example a window-handles call)
enumerates it.

### 1.5 chromedriver's own `Runtime.enable`

`FrameTracker::OnConnected` sends `Runtime.enable` on every web view
chromedriver attaches (`chrome/frame_tracker.cc:80-95`; FrameTracker is created
for every `WebViewImpl`, `chrome/web_view_impl.cc:537`). `ConsoleLogger` does
the same when browser logging is on (`chrome/console_logger.cc:49`).

### 1.6 What the two common fixes remove

| Trace | `--disable-blink-features=AutomationControlled` | `excludeSwitches:["enable-automation"]` | Both |
|---|---|---|---|
| `navigator.webdriver === true` | removed | **not removed** (port 0 still enables it, 1.2) | removed |
| "controlled by automated test software" infobar | no | removed | removed |
| `window.cdc_*` globals | no | no | **remains** |
| chromedriver `Runtime.enable` on attached tabs | no | no | **remains** |
| `--disable-popup-blocking` (page can `window.open` without a gesture) | no | no | **remains** unless also excluded |
| Fresh temp profile (no history, cookies or storage) | no | no | **remains** unless `--user-data-dir` is set |
| `--test-type=webdriver`, `--password-store=basic`, `--use-mock-keychain`, `--log-level=0`, `--disable-sync` … | no | no | remain; not visible to page script (*inferred*) |
| `--no-sandbox` from docker-selenium's wrapper | no | no | remains; infobar hidden by `--test-type` |

`excludeSwitches` can remove any chromedriver default (`chrome_launcher.cc:177-179`)
except `remote-debugging-port` and `user-data-dir`, which only log a warning
(`:203-208`). It cannot remove flags added by docker-selenium's wrapper script.
`useAutomationExtension` is now a no-op (`capabilities.cc:1151-1152`,
`IgnoreDeprecatedOption`).

### 1.7 How undetected-chromedriver gets around this (for comparison)

uc 3.5.5 does two things:

1. It launches Chrome itself with `--remote-debugging-host/port=<fixed port>`
   and no `--enable-automation`, then hands chromedriver a `debuggerAddress`
   (`undetected_chromedriver/__init__.py:275-293, :447-462`). chromedriver's
   launch switches never apply, and a non-zero port leaves
   `AutomationControlled` off.
2. It rewrites the chromedriver binary in place, replacing the bytes matched by
   `\{window\.cdc.*?;\}` with an equal-length `{console.log("undetected chromedriver 1337!")}`
   (`patcher.py:366-392`). The regex should still match the current injected
   block (`{window.cdc_…Window;}`) (*inferred, not run*).

It does nothing about chromedriver's `Runtime.enable`. Brotector lists uc as
detected (`README.md`). A Grid node starts chromedriver itself, so uc does not
drop in. The equivalent on Grid is a node image with a patched chromedriver
binary, plus `SE_BROWSER_ARGS_*` / capabilities for the flags.

---

## 2. The CDP client on top

### 2.1 The classic `Runtime.enable` leak is dead in Chrome ≥ 138

The well-known check logs an `Error` with a `stack` getter and watches whether
the DevTools preview reads it. That only fires when a CDP client has sent
`Runtime.enable`. Castle reports that V8 stopped invoking user-defined getters
during previews. The two commits are `61a907540d` "[inspector] Prevent side
effects during object preview" (2025-05-07) and `e08e973474` "[inspector]
Prevent side effects during error preview" (2025-05-09). `gh api
repos/v8/v8/compare` shows both on `branch-heads/13.8` and not on 13.7, which
puts them in **V8 13.8 = Chrome 138** (my mapping; Castle gives no milestone).
Castle says it "still detect[s] CDP-based automation using other JavaScript
signals that leak in certain setups" without naming them. Claims in third-party
blogs (Crawlex, ProxyHat) that a Proxy-based variant still works are
**unverified**. sannysoft's `CHR_DEBUG_TOOLS` probe
(`console.debug(regexp)` with an instrumented `toString`) belongs to the same
family; whether it still fires on current Chrome is **unverified**.

So `Runtime.enable` is no longer the decisive tell it was in 2024. Patchright's
headline patch matters less on current Chrome, but anti-bot vendors may still
have variants they don't publish.

### 2.2 Patchright over `connectOverCDP` (Chrome launched by chromedriver)

Patchright patches Playwright's server code with ts-morph
(`patchright_driver_patch.ts`, `driver_patches/*`). Split by whether the patch
needs Patchright to have launched the browser:

**Still applies over `connectOverCDP`** (it changes what the client sends):

- No `Runtime.enable` on pages, workers, service workers or devtools sessions
  (`crPagePatch.ts:121-135, :435-440`, `crServiceWorkerPatch.ts:31-34`,
  `crDevToolsPatch.ts:22-27`). Evaluation runs in isolated worlds by default
  (README "Extended Patchright API", `isolatedContext` defaults to `true`).
- No `Console.enable`; console events are not reported (README "Console.enable
  Leak").
- Init scripts and bindings are installed after the target resumes, without
  `Runtime.enable` (`crPagePatch.ts:203-224, :474-479`). The main-world
  `__playwright__binding__controller__` property is removed
  (`utilityScriptSerializersPatch.ts:8-10`), and bindings dispatch to a
  fallback context (`crPagePatch.ts:444-470`).
- Focus emulation is skipped when `focusControl` is set (`crPagePatch.ts:187-200`).
- Network-cache behaviour is kept as in normal Chrome unless routes are active
  (`crNetworkManagerPatch.ts`).

**Does not apply** (needs control of the launch):

- Every flag change in `chromiumSwitchesPatch.ts`: adding
  `--disable-blink-features=AutomationControlled`; removing `--enable-automation`,
  `--disable-popup-blocking`, `--disable-component-update`,
  `--disable-default-apps`, `--disable-extensions`, `--allow-pre-commit-input`,
  `--disable-background-timer-throttling`, `--force-color-profile=srgb` and
  others. `connectOverCDP` never builds Chrome args
  (`pw/.../chromium/chromium.ts:84-115`).
- Anything chromedriver does on its own connection: `cdc_` globals (1.4) and
  its `Runtime.enable` (1.5). Patchright has no say over another CDP client's
  traffic.

**Patchright's Selenium path is a middle case** (*inferred from source*). With
`SELENIUM_REMOTE_URL`, Playwright/Patchright `launch()` POSTs a new-session
request whose `goog:chromeOptions.args` are its own (patched) default args plus
`--remote-debugging-port=0`, then connects over the Grid's `se:cdp` endpoint
(`pw/.../chromium/chromium.ts:255-317`). Patchright's flag set therefore reaches
Chrome, but chromedriver still adds its defaults on top, including
`--enable-automation`. Two gotchas follow:

- Excluding it means passing `SELENIUM_REMOTE_CAPABILITIES`.
- That merge is shallow (`{...desiredCapabilities, ...remoteCapabilities}`, `:263-266`),
  so any `goog:chromeOptions` you supply **replaces** Patchright's `args`
  instead of extending them.

Patchright's README says it passes CreepJS, sannysoft, Cloudflare, DataDome
and others, but only with `launchPersistentContext(channel:"chrome",
headless:false, viewport:null)`. That is a claim about a browser Patchright
launched, not one it attached to.

### 2.3 Plain Playwright over CDP

- Sends `Runtime.enable` on every page (`crPage.ts:536`), worker
  (`chromium.ts:197`), service worker (`crServiceWorker.ts:69`) and devtools
  session (`crDevTools.ts:67`).
- Registers an empty `Page.addScriptToEvaluateOnNewDocument` in the
  `__playwright_utility_world_<guid>` isolated world (`crPage.ts:537-540`).
  The page cannot see isolated worlds.
- Puts `__playwright__binding__controller__` / `__playwright__binding__` in the
  main world **only** once `exposeBinding`/`exposeFunction` is used
  (`browserContext.ts:343-351`, `page.ts:1057-1068`). Brotector's `PWinitScript`
  check looks for exactly these (`brotector.js:207-215`).
- `connectOverCDP`'s default context has no viewport emulation
  (`noDefaultViewport: true`, `chromium.ts:141-143`). A `browser.newContext()`
  emulates 1280×720 by default (Playwright docs), which no longer matches the
  real window and screen.
- Playwright ≥ v1.60 no longer passes `--enable-automation` even when it
  launches (removed in `4b1b9d681f`, 2026-04-14, "remove cdp port from launch
  options"). This is irrelevant over CDP.

### 2.4 Puppeteer / chrome-devtools-mcp over CDP

- puppeteer-core sends `Runtime.enable` and creates the
  `__puppeteer_utility_world__<version>` isolated world on every frame target
  (`cdp/FrameManager.ts:310-330, :724-760`; the same code is in the bundle used
  by chikin's chrome-devtools-mcp 1.1.1, `third_party/index.js:60977`).
- chrome-devtools-mcp's `--browserUrl/--wsEndpoint` path calls
  `puppeteer.connect` with `defaultViewport: null` and passes no Chrome args
  (`build/src/browser.js:37-104`). Its launch path is not used by chikin.
- When Puppeteer launches Chrome itself, it does pass `--enable-automation`,
  `--disable-popup-blocking` and similar flags (`node/ChromeLauncher.ts:218-245`).
  This does not apply over CDP.

---

## 3. What sannysoft and CreepJS check, and what they should flag

### 3.1 What the two pages actually test

**bot.sannysoft.com** (`index.html`):

- "WebDriver" fails if `navigator.webdriver` is truthy.
- "WebDriver Advanced" (`runBotDetection`) looks for legacy Selenium/PhantomJS
  keys on `window`/`document`, the legacy `document.$cdc_asdjflasutopfhvcZLmcfl_`,
  and any `document` key matching `/\$[a-z]dc_/` with a `cache_` field. **It
  does not look for the current `window.cdc_adoQ…` globals.**
- Also checks `window.chrome`, the Notification-vs-Permissions mismatch,
  plugins, and languages.
- WebGL: fails a vendor of `Brian Paul`/`Google Inc.` (exact match), or a
  renderer of `Mesa OffScreen` or one containing `Swift`.
- The fpScanner table adds `CHR_DEBUG_TOOLS` (the console probe from 2.1) and
  `SELENIUM_DRIVER` (legacy keys again).

**CreepJS** (`src/headless/index.ts:29-150`):

- `headless.webDriverIsOn`: `navigator.webdriver` is truthy, **or `undefined`
  on a modern Chrome**, or its getter has been tampered with (a "lie").
- `hasHeadlessUA` / `hasHeadlessWorkerUA`.
- `likeHeadless`: no `chrome`, permissions bug, no plugins, `hasSwiftShader`
  (worker WebGL renderer), `noTaskbar` (`screen.height === availHeight`),
  `hasVvpScreenRes`, `pdfIsDisabled`, and others.
- `stealth`: iframe proxy, high `chrome` key index, a fake `chrome.runtime`,
  a `Function.toString` proxy, worker vs main-thread WebGL mismatch.
- CreepJS has **no** `cdc_` or CDP-specific check (grep of `src/`).

### 3.2 Expected results

None of these were run; every row is derived from the source above. The planned
Grid setup was not available to test, and chikin-farm cannot reach the LAN.

| Combination | navigator.webdriver | cdc_ | sannysoft | CreepJS |
|---|---|---|---|---|
| **chikin today** (Chrome direct, port 9223, chrome-devtools-mcp) | `false` | none | all rows pass except **WebGL Renderer** (SwiftShader). `CHR_DEBUG_TOOLS` probably passes on Chrome ≥ 138 (*unverified*) | headless 0%. likeHeadless includes `hasSwiftShader`, probably `noTaskbar` (Xvfb, no WM) |
| **Grid, chromedriver defaults**, any CDP client | `true` | in chromedriver-attached tabs | **WebDriver fails**. WebDriver Advanced passes (looks for legacy keys only). WebGL Renderer fails | `webDriverIsOn` → headless 33%. likeHeadless as above |
| **Grid + `excludeSwitches:[enable-automation]` only** | `true` (port 0) | yes | same as defaults | same as defaults |
| **Grid + both fixes** | `false` | yes | same as chikin today: cdc_ is invisible to both pages | same as chikin today |
| **…+ Patchright `connectOverCDP`** | `false` | yes (chromedriver's) | same as above | same |
| **…+ plain Playwright `connectOverCDP`** | `false` | yes | same | same; `newContext()` viewport mismatch can also move `hasVvpScreenRes` |
| **…+ Puppeteer / chrome-devtools-mcp** | `false` | yes | same | same |

**Takeaway.** sannysoft and CreepJS separate the chromedriver-defaults case from
the rest, then go blind. They can't tell Grid-with-both-fixes from chikin today,
or Patchright from Puppeteer. A test that can tell them apart, such as
Brotector's `window.cdc` and `PWinitScript` checks or a vendor's undisclosed CDP
checks, is needed to measure the difference. Brotector also crashes Selenium on
purpose when chromedriver injects a script (`SeleniumScriptInjection`,
`brotector.js:375-392`), meaning any WebDriver `executeScript` or find-element.

Tampering with `navigator.webdriver` in JS (deleting it or overriding its
getter) is worse than the native flag. CreepJS treats `undefined` and a modified
getter as positive signals (`headless/index.ts:98-102`). Fix it with the flag,
not a script.

---

## 4. Today's chikin, for contrast

`entrypoint.sh` runs `google-chrome` directly with
`--remote-debugging-port=9223` (bridged by socat), `--remote-allow-origins=*`,
`--user-data-dir=/data` (persistent per-name volume), `--no-first-run`,
`--no-default-browser-check`, `--disable-dev-shm-usage`, `--no-sandbox` only on
the sandbox fallback path, `--disable-blink-features=AutomationControlled`,
`--window-size`, and `$EXTRA_CHROME_ARGS`. No chromedriver, no
`--enable-automation`, no `--test-type`, no popup-blocking change.

- **The blink flag is redundant here.** A non-zero port with no
  `--enable-automation`, `--headless` or pipe never turns `AutomationControlled`
  on (1.2), so `navigator.webdriver` is `false` either way. Without
  `--test-type`, the flag (and `--no-sandbox` when present) brings up the
  "unsupported command-line flag" infobar on the startup tab (1.3). That is
  cosmetic and limited to that tab. Setting the policy
  `CommandLineFlagSecurityWarningsEnabled: false` in
  `chrome-policies/chikin.json` would hide it while keeping the flag as
  belt-and-braces (*not tested*).
- **README nit.** The README says `navigator.webdriver` is `undefined`. Per the
  IDL it is `false`. `verify/probe.js` accepts both, so nothing breaks, but
  CreepJS would flag `undefined`.
- The "What you do NOT get" list (no `chrome.runtime` rebuild, SwiftShader
  WebGL, default plugins, no TLS or behavioural defence) applies equally to the
  Grid setup. Neither setup addresses those, and SwiftShader is the one row both
  pages flag.

## 5. Ways to close the gap on Grid (not decided, not tested)

1. Flags via capabilities: `args: ["--disable-blink-features=AutomationControlled"]`,
   `excludeSwitches: ["enable-automation", "disable-popup-blocking"]`. Or pass a
   fixed non-zero `--remote-debugging-port` in `args`, which works with one
   Chrome per node container.
2. `cdc_`: build the node image with a chromedriver whose
   `cdc_adoQpoasnfa76pfcZLmcfl_` string is replaced by an equal-length random
   one (the uc technique, 1.7). That renames the globals but still leaves eight
   odd window properties, so blanking the block as uc does is cleaner. Another
   option is to open work tabs over CDP and close chromedriver's initial tab
   (*inferred from 1.4*).
3. Persistent profile: pass `--user-data-dir` pointing at a per-lease volume.
   Otherwise every session is a cookie-less fresh profile, which sites judge
   on reputation rather than on JS.
4. Keep WebDriver commands to session create and delete only. Any
   `executeScript` or find-element injects chromedriver JS that Brotector-style
   hooks can catch.

## Open questions

- Does Selenium Grid's node `--session-timeout` (idle reaping) count CDP
  traffic through `se:cdp` as activity? If not, a CDP-only MCP session would be
  reaped mid-use. *Unverified; check Grid source or test.*
- Are there current, published, post-Chrome-138 `Runtime.enable` detections?
  Castle says yes without details. Third-party blogs claim a Proxy variant.
  Neither is verified here.
- Run sannysoft, CreepJS and Brotector against a real Grid node with each
  combination to replace the inferred rows in 3.2. That needs a publicly
  reachable node, because chikin-farm cannot reach LAN hosts.
