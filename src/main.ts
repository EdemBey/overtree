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
import "./account";
import { openBacklog } from "./backlog";
import { openPlugins } from "./plugins";
import { project } from "./editor";

// macOS: Backlog and Plugins are in the menu bar's Tools menu (lib.rs), so the project's toolbar has no buttons for them
document.documentElement.classList.toggle("menubar", navigator.userAgent.includes("Mac OS X"));
listen<string>("menu", ({ payload }) => {
  if (document.querySelector("dialog[open], #backlog-overlay:not([hidden])")) return; // one window at a time
  if (payload === "plugins") void openPlugins();
  else if (payload === "backlog") $("work").hidden || !project ? say("Open a project to see its backlog") : void openBacklog();
}).catch(oops);

refresh().then(checkAll).catch(oops);
