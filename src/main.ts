// Startup. Each module wires its own handlers when it loads; this file loads them and fills the list.
import { oops } from "./util";
import { checkAll, refresh } from "./home";
import "./graph";
import "./editor";
import "./compareView";
import "./pdf";
import "./preview";
import "./sync";
import "./layout";
import "./account";
import "./agent";
import "./backlog";
import "./plugins";

refresh().then(checkAll).catch(oops);
