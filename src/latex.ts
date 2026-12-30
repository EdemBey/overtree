// What the editor offers after a backslash and inside \begin{…}, \usepackage{…} and the like. Pure text in, lists out,
// so that node can test it.

/** Commands with their arguments: `#` is a place to fill in, the Tab key goes from one to the next. */
const COMMANDS = String.raw`
\part{#} \chapter{#} \section{#} \subsection{#} \subsubsection{#} \paragraph{#} \section*{#} \subsection*{#}
\title{#} \author{#} \date{#} \maketitle \tableofcontents \listoffigures \listoftables \appendix
\documentclass{#} \usepackage{#} \input{#} \include{#} \includegraphics[width=#\textwidth]{#} \graphicspath{{#}}
\newcommand{#}{#} \renewcommand{#}{#} \newenvironment{#}{#}{#} \newtheorem{#}{#} \DeclareMathOperator{#}{#}
\begin{#} \end{#} \item \caption{#} \label{#} \centering \footnote{#} \footnotemark \footnotetext{#} \marginpar{#}
\ref{#} \eqref{#} \autoref{#} \nameref{#} \pageref{#} \cref{#} \Cref{#}
\cite{#} \citep{#} \citet{#} \citeauthor{#} \citeyear{#} \parencite{#} \textcite{#} \autocite{#} \footcite{#} \nocite{#}
\bibliography{#} \bibliographystyle{#} \addbibresource{#} \printbibliography
\textbf{#} \textit{#} \textsc{#} \texttt{#} \textsf{#} \textrm{#} \emph{#} \underline{#} \textcolor{#}{#} \color{#} \colorbox{#}{#}
\textsuperscript{#} \textsubscript{#} \enquote{#} \verb|#| \url{#} \href{#}{#} \hyperref[#]{#}
\tiny \scriptsize \footnotesize \small \normalsize \large \Large \LARGE \huge \Huge \bfseries \itshape \ttfamily
\hline \toprule \midrule \bottomrule \cmidrule{#} \cline{#} \multicolumn{#}{#}{#} \multirow{#}{*}{#} \rowcolor{#} \resizebox{\textwidth}{!}{#}
\newpage \clearpage \pagebreak \linebreak \newline \noindent \indent \par \vspace{#} \hspace{#} \vfill \hfill \smallskip \medskip \bigskip \quad \qquad
\textwidth \linewidth \columnwidth \textheight \baselineskip \parindent \parskip \setlength{#}{#} \addtolength{#}{#} \setcounter{#}{#} \pagestyle{#} \thispagestyle{#}
\ldots \dots \cdots \vdots \ddots \LaTeX \TeX \today \textbackslash \textasciitilde \textdegree \S \copyright \pounds
\frac{#}{#} \dfrac{#}{#} \tfrac{#}{#} \sqrt{#} \binom{#}{#} \text{#} \mathrm{#} \mathbf{#} \mathit{#} \mathcal{#} \mathbb{#} \mathfrak{#} \boldsymbol{#} \operatorname{#}
\sum_{#}^{#} \prod_{#}^{#} \int_{#}^{#} \iint \oint \lim_{#} \max \min \sup \inf \arg \log \ln \exp \sin \cos \tan \det \dim \ker \Pr
\hat{#} \bar{#} \tilde{#} \vec{#} \dot{#} \ddot{#} \overline{#} \overbrace{#}^{#} \underbrace{#}_{#} \overset{#}{#} \underset{#}{#} \stackrel{#}{#}
\left(#\right) \left[#\right] \left\{#\right\} \left|#\right| \langle \rangle \lfloor \rfloor \lceil \rceil \lvert \rvert \lVert \rVert
\alpha \beta \gamma \delta \epsilon \varepsilon \zeta \eta \theta \vartheta \iota \kappa \lambda \mu \nu \xi \pi \rho \sigma \tau \upsilon \phi \varphi \chi \psi \omega
\Gamma \Delta \Theta \Lambda \Xi \Pi \Sigma \Upsilon \Phi \Psi \Omega \partial \nabla \infty \hbar \ell \Re \Im \aleph \emptyset \varnothing
\leq \geq \neq \approx \equiv \sim \simeq \cong \propto \ll \gg \pm \mp \times \div \cdot \ast \star \circ \bullet \oplus \otimes
\in \notin \ni \subset \subseteq \supset \supseteq \cup \cap \setminus \forall \exists \neg \land \lor \mid \parallel \perp \angle
\to \rightarrow \leftarrow \Rightarrow \Leftarrow \leftrightarrow \Leftrightarrow \iff \implies \mapsto \longrightarrow \uparrow \downarrow \xrightarrow{#}
\tag{#} \notag \nonumber \allowbreak \displaystyle \textstyle \substack{#}
\SI{#}{#} \si{#} \num{#} \qty{#}{#} \unit{#} \ang{#}
\plot{#} \datatable{#} \datastat{#}{#}{#} \datacell{#}{#}{#}
\draw \node \fill \path \coordinate \usetikzlibrary{#} \begin{tikzpicture}`
  .trim()
  .split(/\s+/);

/** Offered first, in this order, when what is typed fits several. */
export const COMMON = "begin section subsection cite ref label textbf textit emph item includegraphics caption footnote input usepackage subsubsection citep citet parencite textcite cref eqref frac end sum sqrt text mathbf centering".split(" ").map((n) => `\\${n}`);

export const ENVIRONMENTS =
  "document abstract itemize enumerate description figure figure* table table* tabular tabular* tabularx longtable center flushleft flushright quote quotation verse equation equation* align align* gather gather* multline multline* split cases matrix pmatrix bmatrix vmatrix array minipage subfigure wrapfigure adjustbox landscape verbatim lstlisting minted algorithm algorithmic theorem lemma proof definition corollary remark example tikzpicture axis scope frame columns column block titlepage appendices threeparttable tablenotes thebibliography".split(" ");

export const PACKAGES =
  "amsmath amssymb amsthm mathtools bm siunitx physics graphicx xcolor tikz pgfplots booktabs tabularx longtable multirow array colortbl caption subcaption float wrapfig adjustbox geometry fancyhdr titlesec setspace parskip enumitem hyperref cleveref url natbib biblatex csquotes babel fontenc inputenc fontspec polyglossia unicode-math microtype lmodern listings minted algorithm algpseudocode todonotes pdfpages pdflscape appendix acronym glossaries nomencl lipsum xspace etoolbox tcolorbox threeparttable makecell standalone import".split(" ");

export const CLASSES = "article report book letter beamer memoir scrartcl scrreprt scrbook standalone IEEEtran acmart llncs elsarticle".split(" ");

/** `\name` of every command, with the text to insert as a CodeMirror snippet. The first form of a name wins. */
export const commands = (() => {
  const out = new Map<string, string>();
  for (const c of COMMANDS) {
    const name = /^\\(?:left[^a-zA-Z]|(?:begin\{\w+\}|[a-zA-Z]+\*?))/.exec(c)![0];
    let n = 0;
    // in a snippet a field is ${n}, and \{ is a brace: \\{ keeps LaTeX's own \{
    if (!out.has(name)) out.set(name, c.replace(/\\([{}])/g, "\\\\$1").replace(/#/g, () => `\${${++n}}`));
  }
  return out;
})();

/** The commands and environments a text defines, each with the line that does. */
export function definitions(text: string) {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/^[^%\n]*?\\(?:(?:(?:re)?new|provide)command|DeclareRobustCommand|DeclareMathOperator|(?:New|Renew|Provide|Declare)DocumentCommand|def|let)\*?\s{0,20}\{?(\\[a-zA-Z]+\*?)(?![a-zA-Z@_:]).*/gm)) out.set(m[1], m[0].trim().slice(0, 300));
  for (const m of text.matchAll(/^[^%\n]*?\\(?:(?:re)?newenvironment|newtheorem\*?|(?:New|Renew|Provide|Declare)DocumentEnvironment|newtcolorbox)(?:\[[^\]\n]*\])?\{([a-zA-Z]+\*?)\}.*/gm)) out.set(`\\begin{${m[1]}}`, m[0].trim().slice(0, 300));
  return out;
}

/** The commands a text defines or uses, and the environments it defines: those of the project's own and of its packages. */
export function ownNames(text: string) {
  const [used, envs] = [new Set<string>(), new Set<string>()];
  const code = text.replace(/(^|[^\\])%.*$/gm, "$1");
  for (const m of code.matchAll(/\\[a-zA-Z]{2,40}\*?/g)) used.add(m[0]);
  for (const m of code.matchAll(/\\(?:begin|newenvironment|newtheorem\*?)[ \t]{0,20}\{([a-zA-Z*]{1,40})\}/g)) envs.add(m[1]);
  return { used, envs };
}

/** The environment that is open where `before` ends: what \end{ closes. */
export function openEnvironment(before: string) {
  const open: string[] = [];
  for (const m of before.replace(/(^|[^\\])%.*$/gm, "$1").matchAll(/\\(begin|end)\{([a-zA-Z*]{1,40})\}/g))
    if (m[1] === "begin") open.push(m[2]);
    else if (open[open.length - 1] === m[2]) open.pop();
  return open.pop() ?? null;
}

/** The environment whose \end comes first after `after` begins without its \begin: the one around this place. */
export function closingEnvironment(after: string) {
  let depth = 0;
  for (const m of after.replace(/(^|[^\\])%.*$/gm, "$1").matchAll(/\\(begin|end)\{([a-zA-Z*]{1,40})\}/g))
    if (m[1] === "begin") depth++;
    else if (!depth--) return m[2];
  return null;
}

/** The commands of overtree-data.sty, which reads CSV files, and what their options are. */
export const DATA = ["\\plot", "\\datatable", "\\datastat", "\\datacell"];
const ROWS = "where rows every sort sep header tex digits";
export const DATA_OPTIONS: Record<string, string[]> = {
  plot: `type x y group error trend names caption label title xlabel ylabel legend log xmin xmax ymin ymax bins values markers smooth grid width height place axis style ${ROWS}`.split(" "),
  datatable: `columns names align bold font fit long caption label place ${ROWS}`.split(" "),
  datastat: ROWS.split(" "),
  datacell: ROWS.split(" "),
};
/** What an option can be, where that is one of a few words. */
export const DATA_VALUES: Record<string, string[]> = {
  type: "line scatter bar hbar stacked area step hist box heatmap".split(" "),
  legend: ["none", "outside", "north west", "north east", "south west", "south east"],
  log: ["x", "y", "xy"],
  bold: ["max", "min"],
};
/** One of these commands with its file. */
export const READS_DATA = /\\(plot|dataplot|datatable|datastat|datacell)(?:\[(?:[^\]{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\])?\{[^{}]+\.(?:csv|tsv|dat|txt)\}/i;
/** The options that name columns of the file. */
export const DATA_COLUMNS = /^(x|y|group|error|columns|sort|where|bold)$/;
export const STATS = "mean sd median min max sum count".split(" ");

/** Where the cursor stands in one of these commands: at an option, at the value of one, in the file, or in a column or a
 * statistic after it. `typed` is what is there of the word so far. */
export function dataPlace(before: string, after: string) {
  const m = /\\(plot|dataplot|datatable|datastat|datacell)((?:\[[^\]]*)?)((?:\]?\{[^{}]*\}?){0,3})$/.exec(before.slice(-1000));
  if (!m) return null;
  const command = m[1] === "dataplot" ? "plot" : m[1];
  if (!m[3] || !m[2] !== !m[3].startsWith("]")) {
    // still between the brackets; a group like y={a, b} may be open
    const inside = (m[2] + m[3]).slice(1);
    if (!m[2]) return null;
    const file = /^[^\]]*\]\s*\{([^{}]+)\}/.exec(after)?.[1] ?? null;
    const flat = inside.replace(/\{[^{}]*\}/g, (g) => "_".repeat(g.length)); // commas in a closed group part nothing
    const open = flat.lastIndexOf("{");
    const part = open < 0 ? flat.slice(flat.lastIndexOf(",") + 1) : flat.slice(flat.lastIndexOf(",", open) + 1);
    const eq = part.indexOf("=");
    if (eq < 0) return { command, at: "option" as const, option: "", typed: /[^\s]*$/.exec(part)![0], file };
    return { command, at: "value" as const, option: part.slice(0, eq).trim(), typed: /[^{,=<>!-]*$/.exec(part.slice(eq + 1))![0].trimStart(), file };
  }
  const args = m[3].replace(/^\]/, "").split("{").slice(1);
  if (args[args.length - 1].endsWith("}")) return null;
  const typed = args[args.length - 1];
  const file = args[0].replace(/\}$/, "");
  if (args.length === 1) return { command, at: "file" as const, option: "", typed, file: null };
  if (command !== "datastat" && command !== "datacell") return null;
  return { command, at: args.length === 2 ? ("column" as const) : ("stat" as const), option: "", typed, file };
}
