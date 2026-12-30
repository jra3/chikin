// String form of the probe evaluated in-page via Runtime.evaluate.
// Returns a JSON-serializable object consumed by interpretProbe.
export const PROBE_EXPRESSION = `
  (() => {
    const gl = document.createElement("canvas").getContext("webgl");
    const dbg = gl && gl.getExtension("WEBGL_debug_renderer_info");
    return {
      userAgent: navigator.userAgent,
      webdriver: navigator.webdriver,
      pluginsLength: navigator.plugins.length,
      languages: Array.from(navigator.languages || []),
      hasWindowChrome: !!window.chrome,
      hasWindowChromeRuntime: !!(window.chrome && window.chrome.runtime),
      webglVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
      webglRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
    };
  })()
`;

// True only when chrome://sandbox AFFIRMATIVELY reports the renderer is
// sandboxed (H1). Anchored to Chrome's full success phrase so it does NOT also
// match the failure wording "You are NOT adequately sandboxed." — a bare
// /adequately sandboxed/ matches both and would report PASS on an unsandboxed
// browser.
export function isAdequatelySandboxed(text) {
  return /you are adequately sandboxed/i.test(String(text || ""));
}

export function interpretProbe(raw) {
  const rows = [];

  const uaOk = typeof raw.userAgent === "string" && !raw.userAgent.includes("HeadlessChrome");
  rows.push({
    id: "userAgent",
    label: "User-Agent does not contain 'HeadlessChrome'",
    status: uaOk ? "pass" : "fail",
    required: true,
    value: raw.userAgent,
  });

  // #134: the reduced "Chrome/<major>.0.0.0" form is what WAF blocklists key
  // on; entrypoint.sh turns reduction off so the UA carries the real version.
  const ver = typeof raw.userAgent === "string" && raw.userAgent.match(/Chrom(?:e|ium)\/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
  const fullOk = !!ver && !(ver[2] === "0" && ver[3] === "0" && ver[4] === "0");
  rows.push({
    id: "userAgentFullVersion",
    label: "User-Agent carries the full Chrome version, not the reduced <major>.0.0.0",
    status: fullOk ? "pass" : "fail",
    required: true,
    value: ver ? ver[0] : null,
  });

  const wdOk = raw.webdriver === undefined || raw.webdriver === false;
  rows.push({
    id: "webdriver",
    label: "navigator.webdriver is undefined/false",
    status: wdOk ? "pass" : "fail",
    required: true,
    value: raw.webdriver,
  });

  const plOk = typeof raw.pluginsLength === "number" && raw.pluginsLength > 0;
  rows.push({
    id: "plugins",
    label: "navigator.plugins is non-empty",
    status: plOk ? "pass" : "fail",
    required: true,
    value: raw.pluginsLength,
  });

  const langOk = Array.isArray(raw.languages) && raw.languages.length > 0;
  rows.push({
    id: "languages",
    label: "navigator.languages is non-empty",
    status: langOk ? "pass" : "fail",
    required: true,
    value: raw.languages,
  });

  // Informational: window.chrome is defined on headed Chrome, Chromium, and
  // modern --headless=new. It's undefined only on legacy --headless (pre-2023).
  // The UA substring check above is the strong, version-stable signal.
  rows.push({
    id: "windowChrome",
    label: "window.chrome is defined (informational — undefined only on legacy --headless)",
    status: "info",
    required: false,
    value: raw.hasWindowChrome,
  });

  // Informational: window.chrome.runtime. Real user browsers have it
  // because of the extension host; a clean containerized Chrome may not.
  // Client-side stealth (e.g. puppeteer-extra-plugin-stealth) patches it.
  rows.push({
    id: "windowChromeRuntime",
    label: "window.chrome.runtime is defined (informational — client-side stealth patches this)",
    status: "info",
    required: false,
    value: raw.hasWindowChromeRuntime,
  });

  rows.push({
    id: "webgl",
    label: "WebGL vendor/renderer (informational — expected leak without client-side stealth)",
    status: "info",
    required: false,
    value: { vendor: raw.webglVendor, renderer: raw.webglRenderer },
  });

  return rows;
}
