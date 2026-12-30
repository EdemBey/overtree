// Startup. Each module wires its own handlers when it loads; this file loads them and fills the list.
import { listen } from "@tauri-apps/api/event";
import { $, oops, say } from "./util";
import { checkAll, refresh } from "./home";
import "./graph";
import "./editor";
import "./compareView";
import "./pdf";
import "./preview";
import "./sync";
import "./layout";
import "./zotero";
import { checkUpdate } from "./account";
import { openBacklog } from "./backlog";
import { openPlugin, toolsMenu } from "./pluginHost";
import { openPlugins } from "./plugins";
import { openSettings } from "./settings";
import { askServer, commitForm, commitNow, discardChanges } from "./sync";
import { project } from "./editor";
import { showOnDisk } from "./files";

// Project notes, the plugins and Plugins… are in the menu bar's Tools menu (set_menu in lib.rs)
function choose(item: string) {
  if (item === "update") return void checkUpdate(true);
  if (document.querySelector("dialog[open], #backlog-overlay:not([hidden])")) return; // one window at a time
  if (item.startsWith("plugin:")) openPlugin(item.slice(7));
  else if (item === "commit") commitNow();
  else if (item === "commitform") void commitForm(true);
  else if (item === "sync") $("gsync").click();
  else if (item === "publish") askServer();
  else if (item === "discard") void discardChanges();
  else if (item === "reveal") project && showOnDisk();
  else if (item === "gitsettings") void openSettings(2);
  else if (item === "plugins") void openPlugins();
  else if (item === "settings") void openSettings();
  else if (item === "backlog") $("work").hidden || !project ? say("Open a project to see its notes") : void openBacklog();
}
listen<string>("menu", ({ payload }) => choose(payload)).catch(oops);
new MutationObserver(toolsMenu).observe($("work"), { attributes: true, attributeFilter: ["hidden"] });
toolsMenu();

// Their shortcuts, ⇧⌘B and ⇧⌘X (Ctrl+Shift on Linux and Windows), and ⌘, for Settings are the menu's own, but on Windows the web view
// keeps the keys from the menu. By .code: a non-Latin layout has another .key. From a plugin's pane: src/pluginHost.ts.
window.addEventListener("keydown", (e) => {
  const item = e.shiftKey ? { KeyB: "backlog", KeyX: "plugins" }[e.code] : (e.key === "," || (e.code === "Comma" && !/^[ -~]$/.test(e.key))) && "settings";
  if (!item || !(e.metaKey || e.ctrlKey) || e.altKey) return;
  e.preventDefault();
  e.stopPropagation();
  if (!e.repeat) choose(item);
}, true);

refresh().then(checkAll).catch(oops);
