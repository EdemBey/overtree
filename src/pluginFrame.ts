// The page a plugin runs in. Pure text, so that node can test it: the host puts it in a sandboxed frame (no
// allow-same-origin: the frame has no origin, and nothing of the app's page is reachable from it).

/** What the frame may do: run the scripts written here, known by their hashes, and its own inline style, show images it carries (data: or blob:). It may not fetch,
 * open frames or forms, or load anything from anywhere: that is what keeps the plugin's code from calling out. */
export const csp = (scripts: string) => `default-src 'none'; script-src ${scripts}; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'`;

// WebRTC is the one way out that a page policy does not close (Chromium: Windows); WebKit's frames have none. A frame
// that the plugin opens has it anew, but the policy holds there too, and lets run only a script that starts with this.
const NO_WEBRTC = `["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel"].forEach(function(n){ try { Object.defineProperty(window, n, { value: undefined }); } catch (e) {} });`;

/** The CSS custom properties the plugin gets, as `:root{…}`, and base styles in the app's own look. The plugin's own
 * style comes after and wins. */
export const themeCss = (vars: Record<string, string>) => `:root{${Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(";")}}`;

const BASE = `html,body{margin:0;background:var(--surface);color:var(--fg);font:13px/1.45 var(--font)}
button,input,select,textarea{font:inherit;color:inherit;height:var(--control);padding:0 12px;border:1px solid var(--border);border-radius:var(--radius);background:var(--surface)}
textarea{height:auto;padding:6px 8px}
button:hover{background:var(--tint)}
button.primary{background:var(--accent);border-color:transparent;color:#fff}
a{color:var(--accent-fg)}`;

/** The script that makes the global `overtree` in the frame. Plain old JavaScript, and short on purpose: it is the one
 * piece of the plugin's page that the host wrote. Calls wait for the host's port (the handshake), then go over it. */
const BOOT = `(function(){
"use strict";
var port, next = 0, pending = {}, lines = {}, queue = [], last = {}, subs = { project: [], theme: [] };
function theme(v){ document.getElementById("ot-theme").textContent = v; }
function send(m){ if (port) port.postMessage(m); else queue.push(m); }
function call(m, a, onLine){
  return new Promise(function(resolve, reject){
    var id = ++next;
    pending[id] = { resolve: resolve, reject: reject };
    if (onLine) lines[id] = onLine;
    send({ id: id, m: m, a: a });
  });
}
function got(d){
  if (d.ev === "line") { if (lines[d.id]) try { lines[d.id](d.line); } catch (e) {} return; }
  if (d.ev) {
    last[d.ev] = d.v;
    if (d.ev === "theme") theme(d.css);
    subs[d.ev].slice().forEach(function(f){ try { f(d.v); } catch (e) {} });
    return;
  }
  var p = pending[d.id];
  if (!p) return;
  delete pending[d.id]; delete lines[d.id];
  if (d.err === undefined) p.resolve(d.v); else p.reject(new Error(d.err));
}
// the host sends its port once, to the frame it made: nothing else is taken for it
window.addEventListener("message", function(e){
  if (e.source !== parent || port || !e.ports[0] || !e.data) return;
  port = e.ports[0];
  port.onmessage = function(m){ got(m.data); };
  theme(e.data.css);
  last.project = e.data.project;
  queue.splice(0).forEach(function(m){ port.postMessage(m); });
});
// ⇧⌘B, ⇧⌘X and ⌘, are the app's (src/main.ts), wherever the focus is
window.addEventListener("keydown", function(e){
  var code = e.shiftKey ? (e.code === "KeyB" || e.code === "KeyX") && e.code : (e.key === "," || (e.code === "Comma" && !/^[ -~]$/.test(e.key))) && "Comma";
  if (!code || !(e.metaKey || e.ctrlKey) || e.altKey) return;
  e.preventDefault(); e.stopImmediatePropagation();
  if (!e.repeat) parent.postMessage({ ot: "key", code: code }, "*");
}, true);
var api = {
  api: 2,
  project: function(){ return call("project", []); },
  on: function(name, f){
    if (!subs[name] || typeof f !== "function") throw new TypeError("overtree.on: 'project' or 'theme', and a function");
    subs[name].push(f);
    return function(){ subs[name] = subs[name].filter(function(x){ return x !== f; }); };
  },
  files: {
    list: function(){ return call("files.list", []); },
    read: function(rel){ return call("files.read", [rel]); },
    picture: function(rel){ return call("files.picture", [rel]); },
    write: function(rel, text){ return call("files.write", [rel, text]); }
  },
  run: function(program, args, opts, onLine){ return call("run", [program, args || [], opts || {}], onLine); },
  stop: function(){ return call("stop", []); },
  programs: function(){ return call("programs", []); },
  install: function(program){ return call("install", [program]); },
  backlog: function(){ return call("backlog", []); },
  compare: function(){ return call("compare", []); },
  editor: {
    open: function(rel, line){ return call("editor.open", [rel, line]); },
    get: function(){ return call("editor.get", []); },
    replace: function(from, to, text, select){ return call("editor.replace", [from, to, text, select]); }
  },
  link: function(url){ return call("link", [url]); },
  status: function(text, error){ return call("status", [String(text), !!error]); },
  storage: {
    get: function(key){ return call("storage.get", [key]); },
    set: function(key, value){ return call("storage.set", [key, value]); }
  },
  ui: { pane: { close: function(){ return call("pane.close", []); } } }
};
Object.freeze(api.files); Object.freeze(api.editor); Object.freeze(api.storage); Object.freeze(api.ui.pane); Object.freeze(api.ui);
Object.defineProperty(window, "overtree", { value: Object.freeze(api) });
parent.postMessage({ ot: "ready" }, "*");
})();`;

/** Text that goes inside a `<script>` or `<style>` without ending it: `</script` and `<!--` are the two things the
 * HTML parser looks for there. Written as the same text for JavaScript (in a string, a comment or a regex) and CSS. */
export const inlined = (code: string) => code.replace(/<\/(script|style)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");

/** The whole page for a plugin, whose policy names its scripts by their hashes (`sha256` gives one in hex): the policy first (nothing before it can run), the theme, the plugin's style, the host's
 * script, then the plugin's. */
export async function frameDoc(main: string, style: string | null, vars: Record<string, string>, sha256: (text: string) => Promise<string>): Promise<string> {
  const scripts = [BOOT, inlined(main)].map((s) => (NO_WEBRTC + s).replace(/\r\n?/g, "\n")); // as the HTML parser reads them
  const hashes = await Promise.all(scripts.map(sha256));
  const policy = csp(hashes.map((h) => `'sha256-${btoa(h.replace(/../g, (b) => String.fromCharCode(parseInt(b, 16))))}'`).join(" "));
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width,initial-scale=1"><style id="ot-theme">${themeCss(vars)}</style><style>${BASE}</style>${style === null ? "" : `<style>${inlined(style)}</style>`}</head><body>${scripts.map((s) => `<script>${s}</script>`).join("")}</body></html>`;
}
