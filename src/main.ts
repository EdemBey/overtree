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
import { checkUpdate } from "./account";
import { openBacklog } from "./backlog";
import { openPlugins } from "./plugins";
import { project } from "./editor";

// Backlog and Plugins are in the menu bar's Tools menu (set_menu in lib.rs)
listen<string>("menu", ({ payload }) => {
  if (payload === "update") return void checkUpdate(true);
  if (document.querySelector("dialog[open], #backlog-overlay:not([hidden])")) return; // one window at a time
  if (payload === "plugins") void openPlugins();
  else if (payload === "backlog") $("work").hidden || !project ? say("Open a project to see its backlog") : void openBacklog();
}).catch(oops);

refresh().then(checkAll).catch(oops);
