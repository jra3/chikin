# Selenium Grid 4: static `node-chrome` replicas vs Dynamic Grid (`node-docker`)

Research note, 2026-12-10. Not an ADR: nothing here is decided.

**Question.** For a pool where each MCP session leases one headed Google Chrome
from a Selenium Grid on one Docker host, should the browsers come from static
`selenium/node-chrome` replicas (`SE_NODE_MAX_SESSIONS=1`) or from Dynamic Grid
(`selenium/node-docker`, one fresh container per session)? Today chikin gives
each Name a sticky Profile Volume (`chikin-profile-<name>`), clears Chrome's
`Singleton*` files before launch (`entrypoint.sh:50-56`,
`gateway/src/provisioner.ts:393`) and reaps idle Browsers (`IDLE_TTL_SEC` 900,
`ATTACHED_IDLE_TTL_SEC` 14400, `gateway/src/config.ts:93-107`).

**Sources, pinned.**

| Short name | What | Version read |
|---|---|---|
| `DS` | <https://github.com/SeleniumHQ/docker-selenium> | `f7a000a` (2026-11-26); image tag `4.54.0-20261124` |
| `SE` | <https://github.com/SeleniumHQ/selenium>, `java/src/org/openqa/selenium/{grid,docker}` | `920b024` (2026-12-10, trunk) |
| `CR` | Chromium `main`, `chrome/test/chromedriver/` and `chrome/browser/process_singleton_posix.cc` | fetched from chromium.googlesource.com 2026-12-10 |
| `DOCS` | <https://www.selenium.dev/documentation/grid/configuration/cli_options/> | last modified 2026-09-03 |

Links below use `DS@f7a000a` = `https://github.com/SeleniumHQ/docker-selenium/blob/f7a000a54be4652b890381cf26876e9e202af81e/`
and `SE@920b024` = `https://github.com/SeleniumHQ/selenium/blob/920b02483bb5ab84a6a888b10fbca3209da0ac23/java/src/org/openqa/selenium/`.

Not measured: no container was started for this note. Latency below is a
structural account from the code, not a benchmark.

---

## 1. State left behind on a static node

**chromedriver gives each session a fresh temp profile unless the caller
passes `--user-data-dir`.** `PrepareDesktopCommandLine` checks for the switch;
without it, it calls `user_data_dir_temp_dir.CreateUniqueTempDir()` and sets
`--user-data-dir` to that path (`CR chrome_launcher.cc:209-231`). The
`ScopedTempDir` is handed to `ChromeDesktopImpl` (`:776`) and deleted when the
session is quit. Two exceptions:

- If Chrome "quit unexpectedly", the destructor deliberately **leaves the temp
  profile behind "for debugging"** (`CR chrome_desktop_impl.cc:115-130`). Same
  if chromedriver itself dies.
- `QuitImpl` sends SIGKILL straight away for temp profiles, and tries
  `Browser.close` + 10 s wait only for a caller-supplied profile
  (`CR chrome_desktop_impl.cc:203-228`).

Those orphans are why docker-selenium ships an opt-in janitor:
`SE_ENABLE_BROWSER_LEFTOVERS_CLEANUP` (default `false`) runs hourly, kills
`chrome/chrome` processes older than `SE_BROWSER_LEFTOVERS_PROCESSES_SECS`
(7200) and deletes `/tmp/*com.google.Chrome.*` and `*org.chromium.Chromium.*`
dirs older than `SE_BROWSER_LEFTOVERS_TEMPFILES_DAYS` (1)
(`DS NodeChrome/chrome-cleanup.sh`; README "Automatic browser leftovers
cleanup"). Its 2 h process cap would kill chikin's long-attached browsers
(`ATTACHED_IDLE_TTL_SEC` = 4 h) if enabled with defaults.

**What survives between sessions on the same static container** (outside the
per-session profile):

| State | Location | Survives? | Source |
|---|---|---|---|
| Cookies, localStorage, cache, history, extensions | temp `--user-data-dir` | No (deleted on quit); yes on crash | `CR` above |
| Downloads | `/home/seluser/Downloads` (`SEL_DOWNLOAD_DIR`) | **Yes**, unless the session sets `se:downloadsEnabled: true` | `DS Base/Dockerfile:39,120` |
| Managed downloads | per-session temp dir from the Node | No: deleted when the session ends or times out | `SE grid/node/local/LocalNode.java:244-252,707-722`; `DOCS` |
| NSS cert store (client certs, imported CAs) | `/home/seluser/.pki/nssdb` | **Yes**: Chrome on Linux keeps it outside the profile | `DS README` "Install certificates for Chromium-based browsers" |
| Anything else written under `$HOME` or `/tmp` | container fs | Yes, until the container is recreated | — |

`SE_NODE_ENABLE_MANAGED_DOWNLOADS` defaults to `true` in the images
(`DS ENV_VARIABLES.md:78`), but the Node only redirects downloads when the
request also carries `se:downloadsEnabled` (`LocalNode.java:707-710`).

`SE_DRAIN_AFTER_SESSION_COUNT=1` (`--drain-after-session-count`) makes a static
node exit after one session; with a restart policy that approximates "fresh
container per session" without node-docker (`DS README` "Stopping the
Node/Standalone after N sessions"; `SE grid/node/config/NodeFlags.java:239-243`).

Dynamic Grid leaves nothing behind in the browser: the child is created with
`AutoRemove: true` (`SE docker/ContainerConfig.java:131,360`) and stopped when
the session ends (`SE grid/node/docker/DockerSession.java:88-97`).

## 2. Session start latency

- **Static:** the Node is already registered and Xvfb/VNC are already up; a
  session costs chromedriver spawn + Chrome launch.
- **Dynamic:** per session, node-docker `create`s and `start`s a container from
  a **`selenium/standalone-chrome`** image (a full Selenium server on the JVM,
  under supervisord, with Xvfb/VNC), polls `GET /status` until 200
  (`FluentWait`, timeout `--docker-server-start-timeout`, default 60 s), *then*
  forwards the New Session to the child's chromedriver
  (`SE grid/node/docker/DockerSessionFactory.java:161-245,558-573`;
  `DockerOptions.java:68`). A child that misses the timeout is stopped and the
  request re-queued as `RetrySessionRequestException` (`:207-224`).

So Dynamic Grid adds a container boot plus a JVM/Grid start to every lease, on
top of the same Chrome launch. Neither repo publishes a number; measure on
iris before deciding if lease latency matters.

## 3. Reaping abandoned sessions

- **`--session-timeout` / `SE_NODE_SESSION_TIMEOUT`**, default 300 s
  (`SE grid/node/config/NodeOptions.java:75`; `DS ENV_VARIABLES.md:77`):
  "The Node will automatically kill a session that has not had any activity in
  the last X seconds" (`NodeFlags.java:75-81`). Implemented as a Caffeine cache
  with `expireAfterAccess(sessionTimeout)` swept every 30 s
  (`LocalNode.java:255-271`), so the effective kill lands between X and X+30 s.
- **What counts as activity:** any WebDriver command routed through the Node,
  and **every CDP/BiDi websocket frame in either direction** — the forwarding
  listener calls `node::isSessionOwner` (a cache read that resets the timer) on
  each `onText`/`onBinary` (`SE grid/node/ProxyNodeWebsockets.java:120-140,459-477`).
  **VNC traffic does not count**: the VNC path passes a no-op consumer
  (`:128-131`). Consequence for chikin: a session driven purely over CDP stays
  alive while frames flow; a human watching via live view without driving
  does not keep it alive; an abandoned client that leaves a CDP socket open on
  a chatty page (subscribed events still flowing) may never expire.
- **Heartbeat** (`--heartbeat-period`, default 60 s) is Node→Distributor
  liveness, not session liveness (`NodeFlags.java:212-218`). It does not reap
  sessions.
- **One knob for both models.** node-docker forwards every `SE_*` env var to
  each child (`DockerSessionFactory.java:390-395`; `DS README` "Configuring the
  child containers"), so `SE_NODE_SESSION_TIMEOUT` applies in node-docker's
  own LocalNode and inside the child. On expiry node-docker stops the child
  (`DockerSession.stop` → `container.stop(stopGracePeriod)`, default 60 s,
  `--docker-stop-grace-period`), and AutoRemove deletes it. On a static node the
  slot's driver is quit and the container stays.
- Neither model has a two-tier policy like chikin's (900 s detached / 4 h
  attached). Grid has one inactivity timer per Node, and `SE_NODE_SESSION_TIMEOUT`
  must be set ≥ the longest pause a live agent takes between calls.
- Grid UI can delete a session only with `--delete-session-on-ui true`
  (`NodeFlags.java:246-250`).

## 4. Persistent per-name profile (`user-data-dir` volume)

**Neither model has a per-session volume mount.** The only per-session inputs
node-docker turns into container config are `se:recordVideo`,
`se:screenResolution`, `se:timeZone` (env vars) and the assets bind for video
(`DockerSessionFactory.java:350-410`). Everything else in `HostConfig` is copied
from **node-docker's own container** for the keys listed in
`host-config-keys` (`DockerOptions.java:161,189,273-275`;
`docker/ContainerConfig.java:263-281,357-370`), so every child gets the **same**
`Binds`.

The workable pattern is the same in both models:

1. Mount one shared volume (say `/profiles`) on every static replica, or on
   node-docker with `host-config-keys = [..., "Binds"]` so children inherit it
   (`DS README` "Share volumes config of Dynamic Grid container to node browser
   containers"; default `DS NodeDocker/config.toml` already lists `Binds`).
2. The client sends `goog:chromeOptions.args: ["--user-data-dir=/profiles/<name>"]`.
   chromedriver then uses that dir and skips the temp profile
   (`CR chrome_launcher.cc:209-224`), and quits it gracefully
   (`chrome_desktop_impl.cc:203-209`).

This replaces chikin's one-Docker-volume-per-Name with subdirectories of one
volume; Seed Volume cloning would move to copying a subdirectory. Files must be
writable by `seluser` (UID 1200, `DS Base/Dockerfile:22`).

**The SingletonLock trap gets worse.** Chrome's `SingletonLock` is a symlink to
`<hostname>-<pid>`. If the lock names a different host and that pid is not a
local Chrome, Chrome treats the profile as in use "on another computer" and, on
Linux, shows a modal dialog (`CR process_singleton_posix.cc:21-31,358-380,844-853`).
Hostnames are per container, so any profile not shut down cleanly (crash,
SIGKILL, container stop past the grace period) blocks the next lease on a
*different* container — every lease under Dynamic Grid, and most under a static
pool. chikin solves this by deleting `Singleton*` before launch; Grid has no
pre-launch hook. The client cannot reach the node's filesystem, and `Hostname`
is container `Config`, not `HostConfig`, so node-docker cannot pin it. The
nearest hook is a custom image that extends docker-selenium's Chrome wrapper
script (`DS NodeChrome/wrap_chrome_binary`, which already rewrites the command
line and always adds `--no-sandbox`) to delete `Singleton*` in the
`--user-data-dir` it receives. That works for static nodes and for a custom
`standalone-chrome` child image alike.

Grid also does not stop two leases opening the same Name at once; chikin's
volume lock (ADR 0004) would have to stay in the gateway.

## 5. Live view (VNC / noVNC / Grid UI)

- Every node-chrome and standalone-chrome container runs its own Xvfb + x11vnc
  (5900) + noVNC (7900), password `secret` by default, `SE_VNC_NO_PASSWORD`,
  `SE_VNC_VIEW_ONLY` (`DS NodeBase/start-vnc.sh:8-61`; `DS README:131,2082-2087`).
  Headed Chrome needs Xvfb on: since Chrome 132 even `--headless` requires
  `SE_START_XVFB=true` (`DS README` "Running in Headless mode").
- The Grid UI live view goes through Grid: the Node advertises
  `se:vncLocalAddress`, rewrites it to `se:vnc` = `/session/<id>/se/vnc` on the
  Router (`SE grid/node/config/DriverServiceSessionFactory.java:284-297`;
  `LocalNode.java:1242-1247`), and the Router proxies the websocket. The README
  says `SE_NODE_GRID_URL` "is needed if you want to see the live view while
  sessions are executing" (`DS README` "Grid Url and Session Timeout").
- **Static:** one display per replica = one display per session, because
  `max-sessions=1`. Direct noVNC means a host port per replica, or Docker-network
  access.
- **Dynamic:** node-docker publishes no ports for children when it runs in
  Docker (`DockerSessionFactory.java:374-376`), so a child's 7900 is reachable
  only on the Docker network or through the Grid's `/se/vnc` proxy.
- CDP: on a static node the Router proxies `se:cdp`; under Dynamic Grid
  node-docker adds `se:forwardCdp` to tunnel to the child
  (`DockerSessionFactory.java:303-315`). Both work for chikin's
  `chrome-devtools-mcp` and CDP lanes.

## 6. Video recording

- **Static:** a `selenium/video` sidecar per node (1:1), or "video in node"
  with `SE_RECORD_VIDEO=true` (`DS docker-compose-v3-video-in-node.yml`).
  Per-session opt-in/out via `se:recordVideo`, which beats `SE_RECORD_VIDEO`
  (`DS README` "Video recording with dynamic file name"). Budget about 1 CPU per
  recorder (`DS README` "Video recording").
- **Dynamic:** `se:recordVideo: true` per session. With `video-image` unset
  (now `"false"` by default, `DockerOptions.java:66`), the child records inline
  into `<assets>/<sessionId>/` (`DockerSessionFactory.java:317-335,369-372`).
  With `video-image` set, node-docker starts a separate recorder container per
  session (`:413-447`). Open bug: duplicate recorder processes in that mode
  (docker-selenium #3153).

## 7. Per-browser CPU / memory / shm limits

- **Static:** ordinary per-service Compose settings (`shm_size`,
  `deploy.resources.limits`, `cpus`, `mem_limit`), set per replica. The README
  recommends 1 CPU per browser and `--shm-size=2g`.
- **Dynamic:** `ShmSize` is **hard-coded to 2 GiB** for every child
  (`DockerSessionFactory.java:355,363`). Memory/CPU are set only by listing
  HostConfig keys such as `Memory`, `NanoCpus`, `ShmSize` in
  `host-config-keys`, which copies **node-docker's own** values
  (`ContainerConfig.java:263-281,366-369`). So node-docker must run with the
  limits you want each browser to have, and every child gets the same ones.
  No per-request sizing. Concurrency is capped by `SE_DYNAMIC_MAX_SESSIONS`
  (defaults to node-docker's CPU count; `DS ENV_VARIABLES.md:169-170`;
  `DockerOptions.java:67,201`).
- Dynamic Grid needs `/var/run/docker.sock` mounted into node-docker (`DS
  README` "Dynamic Grid"). That is root on the host, the same trust chikin's
  gateway already holds.

## 8. Maintenance status of node-docker

Active. In `SE`, `grid/node/docker/` has had commits through 2026-11-02,
including per-session video subfolders (#17856, 2026-08), forwarded file
upload/download for Docker/Kubernetes/relay sessions (#17914, 2026-08) and a
configurable stop grace period (#17222, 2026-03). In `DS`, `NodeDocker/` is
rebuilt with every release (4.54.0-20261124). A sibling **Kubernetes** dynamic
node (`grid/node/kubernetes/`, `DS NodeKubernetes/`) gets the same features in
parallel; node-docker is not being replaced by it. Open Dynamic Grid bugs as of
2026-12-10: docker-selenium #3153 (duplicate recorders), #3151 (`getImage`
after pull in standalone-docker 4.39.0), #2956 (JdkWebSocket error on a dynamic
node).

---

## 9. Comparison

| | Static `node-chrome` × N, `max-sessions=1` | Dynamic Grid `node-docker` |
|---|---|---|
| Fresh browser state per session | Profile: yes (chromedriver temp dir). Downloads dir, nssdb, `$HOME`, crash leftovers: no | Yes, whole container |
| Start latency | Chrome launch | Container start + JVM/Grid boot + Chrome launch |
| Idle reaping | `SE_NODE_SESSION_TIMEOUT` (one tier, WebDriver + CDP frames count, VNC doesn't) | Same timer, plus container stop/remove |
| Persistent per-Name profile | Shared volume + `--user-data-dir=/profiles/<name>`; needs a custom wrapper for `SingletonLock` | Same, via `Binds` in `host-config-keys`; same wrapper in a custom child image |
| Live view | Per-replica noVNC or Grid UI | Grid UI (children publish no ports) |
| Video | Sidecar or in-node, per-session opt-in | Per-session `se:recordVideo`, inline |
| Per-browser limits | Native Compose, per service | Copied from node-docker; shm fixed at 2 GiB unless `ShmSize` is copied |
| Capacity | Fixed N containers always running | Up to `SE_DYNAMIC_MAX_SESSIONS`; zero browsers when idle |
| Maintenance | Core path | Active, fewer users, a few open bugs |

## 10. Answer

With sticky per-Name profiles on a shared volume, the "fresh container"
advantage of Dynamic Grid mostly evaporates: the state that matters lives in
`/profiles/<name>` either way, and both models need the same custom wrapper
for `SingletonLock`. Static replicas are the simpler fit: lower lease
latency, native per-container limits, a fixed and visible pool, and the
leftover state they keep (Downloads, nssdb) can be closed with
`se:downloadsEnabled` or `SE_DRAIN_AFTER_SESSION_COUNT=1` plus a restart
policy. Pick Dynamic Grid only if idle browsers must cost zero RAM or a
fully clean container per lease is a hard requirement.

## Open questions

1. Measure lease latency on iris for both models (static Chrome launch vs
   container + standalone boot).
2. Does chromedriver hang or fail fast on the Linux "profile in use" dialog
   under Xvfb? Determines whether a missed `SingletonLock` cleanup surfaces as a
   60 s timeout or an immediate error.
3. Is `SE_NODE_SESSION_TIMEOUT` = 14400 (chikin's attached tier) acceptable as
   a single timer, or does the gateway keep its own reaper and `DELETE` the
   session itself?
