// What the editor says about a command: how it is written, what it does, an example, the package it needs.
// Pure text in, a record out, so that node can test it. hints.ts shows it.
import { dataPlace } from "./latex.ts";

export type Doc = { sig: string; text: string; example?: string; pkg?: string };

/** One a line: how it is written :: what it does :: an example :: its package. The last two may be missing. */
const parse = (lines: string) =>
  lines
    .trim()
    .split("\n")
    .map((l): Doc => {
      const [sig, text, example, pkg] = l.split(" :: ").map((s) => s.trim());
      return { sig, text, example: example || undefined, pkg };
    });

const DOCS = parse(String.raw`
\part{title} :: A part, the largest division of a document. It has a number and is in the table of contents.
\chapter{title} :: A chapter. Only in classes such as book and report, not in article.
\section[short title]{title} :: A section with a number. The short title, if there is one, is used in the table of contents and the page header. :: \section{Methods}\label{sec:methods}
\subsection[short title]{title} :: A subsection with a number.
\subsubsection[short title]{title} :: A division under a subsection.
\paragraph{title} :: A short heading at the start of a paragraph; the text goes on in the same line.
\section*{title} :: A section without a number. It is not in the table of contents.
\subsection*{title} :: A subsection without a number. It is not in the table of contents.
\title{title} :: The title of the document. \maketitle prints it.
\author{text} :: The authors, with \and between them. \maketitle prints them. :: \author{Anna Lee \and Ben Ito}
\date{text} :: The date under the title. Leave it empty for no date. :: \date{\today}
\maketitle :: Prints the title, the authors and the date. Goes after \begin{document}.
\tableofcontents :: The table of contents. It is right after a full build.
\listoffigures :: A list of the captions of all figures.
\listoftables :: A list of the captions of all tables.
\appendix :: From here on sections (or chapters) are appendices and have letters: A, B, C.
\documentclass[options]{class} :: The kind of document; the first line of the main file. Common options: 10pt, 11pt, 12pt, a4paper, twocolumn, draft. :: \documentclass[11pt, a4paper]{article}
\usepackage[options]{package} :: Loads a package, or several with commas between them. Goes before \begin{document}. :: \usepackage[margin=2.5cm]{geometry}
\RequirePackage[options]{package} :: The same as \usepackage, for use in .sty and .cls files.
\input{file} :: Puts the text of another .tex file here. The path starts at the folder of the main file; .tex can be left out. :: \input{sections/intro}
\include{file} :: As \input, but the file starts on a new page, and \includeonly can leave it out. It cannot stand inside another \include. :: \include{chapters/methods}
\subfile{file} :: Puts a file here that can also be built alone. :: \subfile{sections/intro} :: subfiles
\includegraphics[options]{file} :: A picture: pdf, png or jpg. Options: width, height, scale, angle, keepaspectratio, page=2 (of a PDF), and trim=left bottom right top with clip to cut the edges. :: \includegraphics[width=0.8\textwidth]{figures/setup.pdf} :: graphicx
\includepdf[options]{file} :: Whole pages of a PDF, each on a page of its own. pages=- means all of them. :: \includepdf[pages=1-3]{form.pdf} :: pdfpages
\graphicspath{folders} :: Folders where \includegraphics looks for pictures. Each is in braces of its own and ends with a slash. :: \graphicspath{{figures/}{photos/}} :: graphicx
\newcommand{\name}[number of arguments][default of the first]{definition} :: Makes a new command. #1, #2 and so on stand for its arguments. With a default, the first argument is optional. It is an error if the command exists. :: \newcommand{\vect}[1]{\mathbf{#1}}
\renewcommand{\name}[number of arguments][default of the first]{definition} :: Changes a command that exists. Written as \newcommand. :: \renewcommand{\arraystretch}{1.2}
\newenvironment{name}[number of arguments][default of the first]{start}{end} :: Makes a new environment: what is put where it begins, and where it ends. :: \newenvironment{note}{\begin{quote}\small}{\end{quote}}
\newtheorem{name}[counter]{heading}[within] :: Makes a theorem-like environment. "counter" names another one to share its numbers; "within" starts the numbers again in every section or chapter. :: \newtheorem{lemma}[theorem]{Lemma}
\DeclareMathOperator{\name}{text} :: A new operator in upright letters, such as \sin. Goes before \begin{document}. With a star, limits go under it. :: \DeclareMathOperator*{\argmin}{arg\,min} :: amsmath
\begin{environment} :: Opens an environment. \end with the same name closes it.
\end{environment} :: Closes the environment that is open.
\item[label] :: An entry of a list. In a description, the label is the term. Without brackets it gets a bullet or a number.
\caption[short text]{text} :: The caption of a figure or a table, with its number. Put \label after it, not before. The short text is for the list of figures. :: \caption{Loss by epoch.}\label{fig:loss}
\label{name} :: Gives a place a name, for \ref. In a figure or a table it goes after \caption. Usual beginnings: fig:, tab:, sec:, eq:. :: \label{fig:setup}
\centering :: Centres what follows, up to the end of the group or environment. In a figure it is better than center, which adds space.
\footnote{text} :: A footnote. It goes after the punctuation. :: It was tested twice.\footnote{In May and in June.}
\footnotemark[number] :: Only the mark of a footnote. \footnotetext gives its text. For places where \footnote fails, such as in a table.
\footnotetext[number]{text} :: The text of a footnote whose mark \footnotemark made.
\marginpar{text} :: A note in the margin.
\ref{label} :: The number of what has this label. ~ keeps it on the same line as the word before it. :: Figure~\ref{fig:setup}
\eqref{label} :: The number of an equation, in parentheses. :: see \eqref{eq:loss} :: amsmath
\autoref{label} :: The number, with the word for it: "Figure 3", "section 2". All of it is a link. :: \autoref{fig:setup} :: hyperref
\nameref{label} :: The title of the section, or the caption, that has this label. ::  :: hyperref
\pageref{label} :: The page where the label is. :: on page~\pageref{sec:proof}
\cref{labels} :: The number, with the word for it, for one label or several: "figs. 1 and 3". Load cleveref after hyperref. :: \cref{fig:a,fig:b} :: cleveref
\Cref{labels} :: As \cref, with a capital letter, for the start of a sentence. :: \Cref{fig:setup} shows :: cleveref
\crefrange{first label}{last label} :: A range: "eqs. (1) to (5)". :: \crefrange{eq:a}{eq:e} :: cleveref
\vref{label} :: The number, and the page if it is another one. ::  :: varioref
\cite[note]{keys} :: Cites one source or several, by their keys in the .bib file. The note goes after it, for example a page. :: \cite[p.~12]{knuth1984}
\citep[before][after]{keys} :: A citation in parentheses: (Knuth, 1984). With one pair of brackets the note goes after. :: \citep[see][p.~12]{knuth1984} :: natbib
\citet[before][after]{keys} :: A citation in the sentence: Knuth (1984). :: \citet{knuth1984} shows that :: natbib
\citeauthor{key} :: Only the names of the authors. With natbib or biblatex.
\citeyear{key} :: Only the year. With natbib or biblatex.
\parencite[before][after]{keys} :: A citation in parentheses. With one pair of brackets the note goes after. :: \parencite[12]{knuth1984} :: biblatex
\textcite[before][after]{keys} :: A citation in the sentence: Knuth (1984). :: \textcite{knuth1984} shows that :: biblatex
\autocite[before][after]{keys} :: A citation in the form that the autocite option of biblatex sets. ::  :: biblatex
\footcite[before][after]{keys} :: A citation in a footnote. ::  :: biblatex
\nocite{keys} :: Puts a source in the list of references without a citation in the text. * means all of them. :: \nocite{*}
\bibliography{files} :: Prints the list of references from .bib files, their names without .bib. For BibTeX; \bibliographystyle must be set. :: \bibliography{refs}
\bibliographystyle{style} :: How BibTeX writes the references: plain, unsrt, alpha, abbrv; with natbib plainnat, abbrvnat, unsrtnat. :: \bibliographystyle{plainnat}
\addbibresource{file.bib} :: A .bib file for biblatex, with its ending. Goes before \begin{document}. :: \addbibresource{refs.bib} :: biblatex
\printbibliography[options] :: Prints the list of references. Options: title=…, heading=bibintoc puts it in the table of contents. :: \printbibliography[title={Sources}] :: biblatex
\textbf{text} :: Bold text.
\textit{text} :: Italic text.
\textsc{text} :: Small capitals.
\texttt{text} :: Typewriter text, for code.
\textsf{text} :: Text without serifs.
\textrm{text} :: Text with serifs.
\emph{text} :: Emphasis: italic, or upright inside italic text.
\underline{text} :: Underlined. It does not break over lines.
\textcolor[model]{color}{text} :: Text in a colour: red, blue, gray and so on, a mix such as blue!50!black, or one from \definecolor. :: \textcolor{red}{check this} :: xcolor
\color[model]{color} :: Everything after it, up to the end of the group, is in this colour. :: {\color{blue} text} :: xcolor
\colorbox[model]{color}{text} :: Text on a background of this colour. :: \colorbox{yellow}{new} :: xcolor
\textsuperscript{text} :: Raised text outside math. :: 2\textsuperscript{nd}
\textsubscript{text} :: Lowered text outside math. :: H\textsubscript{2}O
\enquote{text} :: Quotation marks as the language of the document has them. ::  :: csquotes
\verb|code| :: Prints what is between the two signs exactly as typed. Any sign that is not in the code can stand for |. It does not work inside the argument of another command. :: \verb|\alpha_1|
\url{address} :: A web address in typewriter letters, which may break over lines. With hyperref it is a link. ::  :: url
\href{address}{text} :: Text that links to an address. :: \href{https://ctan.org}{CTAN} :: hyperref
\hyperref[label]{text} :: Text that links to a label. The label is in brackets. :: \hyperref[sec:proof]{the proof} :: hyperref
\tiny :: The smallest letters. For all text up to the end of the group.
\scriptsize :: Very small letters, the size of indices. Up to the end of the group.
\footnotesize :: Letters the size of a footnote. Up to the end of the group.
\small :: Letters a little smaller than the text. Up to the end of the group. :: {\small text}
\normalsize :: The normal size of the document.
\large :: Letters a little larger than the text. Up to the end of the group.
\Large :: Larger than \large.
\LARGE :: Larger than \Large.
\huge :: Larger than \LARGE.
\Huge :: The largest letters.
\bfseries :: Bold for all text up to the end of the group. For a few words use \textbf. :: {\bfseries text}
\itshape :: Italic for all text up to the end of the group. For a few words use \textit.
\ttfamily :: Typewriter letters for all text up to the end of the group.
\hline :: A line across the table. Goes after \\ or at the top.
\toprule :: The thick line over a table. ::  :: booktabs
\midrule :: The thin line under the header of a table. ::  :: booktabs
\bottomrule :: The thick line under a table. ::  :: booktabs
\cmidrule(trim){columns} :: A line under some columns only. (lr) makes it shorter at the left and the right, so that two in a row do not touch. :: \cmidrule(lr){2-3} :: booktabs
\cline{columns} :: A line under some columns only. :: \cline{2-3}
\multicolumn{number of columns}{alignment}{text} :: A cell over several columns. The alignment is that of a column: l, c, r, with | for lines. :: \multicolumn{2}{c}{Accuracy}
\multirow{number of rows}{width}{text} :: A cell over several rows. * is the width of the text. The cells under it stay empty. :: \multirow{2}{*}{Model} :: multirow
\rowcolor{color} :: The background of a row. Goes at its start. For mixes such as gray!20 load \usepackage[table]{xcolor}. :: \rowcolor{yellow} :: colortbl
\resizebox{width}{height}{text} :: Scales what is in it to a size. ! keeps the proportions. It changes the size of the letters too. :: \resizebox{\textwidth}{!}{…} :: graphicx
\newpage :: Starts a new page, or a new column in two-column text.
\clearpage :: Prints all figures and tables that still wait, then starts a new page.
\pagebreak[strength] :: Asks for a page break here, and stretches the page to its full height. Strength is 0 to 4; 4 is a must.
\linebreak[strength] :: Breaks the line and stretches it to the full width. Strength is 0 to 4; 4 is a must.
\newline :: Ends the line and does not stretch it.
\noindent :: No indent for this paragraph.
\indent :: An indent, where there would be none.
\par :: Ends the paragraph, as an empty line does.
\vspace{length} :: Vertical space; a negative length takes space away. With a star it also works at the top of a page. :: \vspace{1em}
\hspace{length} :: Horizontal space; a negative length moves back. With a star it also works at the start of a line. :: \hspace{1cm}
\vfill :: Vertical space that fills what is left of the page.
\hfill :: Horizontal space that fills what is left of the line. :: left \hfill right
\smallskip :: A small vertical space between paragraphs, about a quarter of a line.
\medskip :: A vertical space of about half a line.
\bigskip :: A vertical space of about one line.
\quad :: A space as wide as the size of the letters. In math too.
\qquad :: Twice \quad.
\textwidth :: The width of the text on the page. :: width=0.8\textwidth
\linewidth :: The width of the line here: in a column, a list or a minipage less than \textwidth.
\columnwidth :: The width of one column.
\textheight :: The height of the text on the page.
\baselineskip :: The distance from one line to the next.
\parindent :: The indent at the start of a paragraph. :: \setlength{\parindent}{0pt}
\parskip :: The space between paragraphs. :: \setlength{\parskip}{6pt}
\setlength{\name}{length} :: Sets a length. :: \setlength{\parindent}{0pt}
\addtolength{\name}{length} :: Makes a length larger, or smaller with a minus. :: \addtolength{\textheight}{1cm}
\setcounter{counter}{number} :: Sets a counter: page, section, figure, table, equation, enumi, tocdepth, secnumdepth. The next one counts on from there. :: \setcounter{page}{1}
\pagestyle{style} :: The header and footer of the pages: empty, plain, headings, or fancy with fancyhdr.
\thispagestyle{style} :: The header and footer of this page only. :: \thispagestyle{empty}
\ldots :: Three dots on the baseline: a, b, … In text and in math.
\dots :: Three dots; with amsmath their height fits what stands beside them.
\cdots :: Three dots at the height of a plus sign. Math.
\vdots :: Three dots, one over another, for matrices. Math.
\ddots :: Three dots going down, for matrices. Math.
\LaTeX :: The LaTeX logo.
\TeX :: The TeX logo.
\today :: The date of the build.
\textbackslash :: The sign \ in text.
\textasciitilde :: The sign ~ in text.
\textdegree :: The sign ° in text. :: 20\,\textdegree C
\S :: The section sign, §.
\copyright :: The sign ©.
\pounds :: The sign £.
\frac{numerator}{denominator} :: A fraction. Math. :: \frac{a}{b}
\dfrac{numerator}{denominator} :: A fraction at full size, also within a line of text. Math. ::  :: amsmath
\tfrac{numerator}{denominator} :: A small fraction. Math. ::  :: amsmath
\sqrt[degree]{math} :: A square root, or another one with a degree. Math. :: \sqrt[3]{x}
\binom{math}{math} :: A binomial coefficient, "n choose k". Math. :: \binom{n}{k} :: amsmath
\text{text} :: Words inside math. Spaces are kept. :: x > 0 \text{ for all } x :: amsmath
\mathrm{math} :: Upright letters. Math. :: x_{\mathrm{max}}
\mathbf{math} :: Bold upright letters. Math. For Greek letters use \boldsymbol.
\mathit{math} :: Italic letters set as one word. Math.
\mathcal{math} :: Calligraphic capitals. Math. :: \mathcal{L}
\mathbb{math} :: Blackboard capitals: ℝ, ℕ, ℤ. Math. :: x \in \mathbb{R}^n :: amssymb
\mathfrak{math} :: Fraktur letters. Math. ::  :: amssymb
\boldsymbol{math} :: Bold math, also for Greek letters and signs. :: \boldsymbol{\theta} :: amsmath
\operatorname{text} :: The name of a function in upright letters, once. For one you use often there is \DeclareMathOperator. :: \operatorname{rank}(A) :: amsmath
\sum_{from}^{to} :: A sum, ∑, with its limits. Math. :: \sum_{i=1}^{n} x_i
\prod_{from}^{to} :: A product, ∏, with its limits. Math. :: \prod_{i=1}^{n} p_i
\int_{from}^{to} :: An integral, ∫, with its limits. Math. :: \int_{0}^{1} f(x)\,dx
\iint :: A double integral, ∬. Math. ::  :: amsmath
\oint :: An integral around a closed curve, ∮. Math.
\lim_{what} :: A limit. Math. :: \lim_{n \to \infty} a_n
\hat{math} :: A hat over one letter: x̂. Math. \widehat is for more.
\bar{math} :: A short bar over one letter: x̄. Math. \overline is for more.
\tilde{math} :: A tilde over one letter: x̃. Math. \widetilde is for more.
\vec{math} :: An arrow over one letter: x⃗. Math.
\dot{math} :: A dot over the letter: ẋ. Math.
\ddot{math} :: Two dots over the letter: ẍ. Math.
\overline{math} :: A line over an expression. Math.
\overbrace{math}^{label} :: A brace over an expression, with something over it. Math. :: \overbrace{a+b}^{n}
\underbrace{math}_{label} :: A brace under an expression, with something under it. Math. :: \underbrace{a+b}_{n}
\overset{math}{math} :: Puts the first over the second. Math. :: \overset{!}{=} :: amsmath
\underset{math}{math} :: Puts the first under the second. Math. :: \underset{x}{\max} :: amsmath
\stackrel{math}{math} :: Puts the first, small, over a relation sign. Math. :: \stackrel{d}{=}
\left( … \right) :: Brackets as tall as what is between them. Every \left needs its \right; a dot stands for none. Math. :: \left. \frac{x}{2} \right|_{x=1}
\right) :: Closes a \left. A dot stands for no bracket. Math. :: \left. x \right|_{0}
\to :: An arrow, →. Math. :: x \to 0
\xrightarrow[below]{above} :: An arrow as long as the text over it. Math. :: \xrightarrow{n \to \infty} :: amsmath
\tag{text} :: Gives this equation a number or a name of its own. :: \tag{1a} :: amsmath
\notag :: No number for this line of an equation. ::  :: amsmath
\nonumber :: No number for this line of an equation.
\allowbreak :: A line may break here, in a formula.
\displaystyle :: The size of math in a displayed equation, also in a line of text.
\textstyle :: The size of math in a line of text, also in a displayed equation.
\substack{lines} :: Several lines under a sum, with \\ between them. Math. :: \sum_{\substack{i<n \\ i \neq j}} :: amsmath
\SI[options]{number}{unit} :: A number with its unit. In siunitx since version 3 it is \qty. :: \SI{9.81}{\metre\per\second\squared} :: siunitx
\si[options]{unit} :: A unit alone. In siunitx since version 3 it is \unit. :: \si{\kilo\gram} :: siunitx
\num[options]{number} :: A number with thin spaces between the thousands, from five digits on; e becomes a power of ten. :: \num{1.5e-3} :: siunitx
\qty[options]{number}{unit} :: A number with its unit. Units are commands (\metre) or letters (m.s^{-1}). :: \qty{9.81}{m/s^2} :: siunitx
\unit[options]{unit} :: A unit alone. :: \unit{\kilo\gram} :: siunitx
\ang[options]{degrees} :: An angle, in degrees, or in degrees;minutes;seconds. :: \ang{12;30;0} :: siunitx
\plot[options]{file.csv} :: A plot from a data file. The braces take the path of a .csv or .tsv, from the folder of the main file. Without options the first column is x, and every column of numbers is a line (bars, if x is text). Type [ before the braces for the options: type, x, y, group, error, caption, label… :: \plot[type=bar, x=task, y=accuracy, group=model]{runs.csv} :: overtree-data
\datatable[options]{file.csv} :: A table from a data file. The path starts at the folder of the main file. Type [ before the braces for the options: columns, names, where, sort, digits, bold, caption, label… :: \datatable[columns={model, loss}, bold=min, digits=2]{runs.csv} :: overtree-data
\datastat[options]{file.csv}{column}{statistic} :: One number from a column: mean, sd, median, min, max, sum or count. The column is its name in the first line of the file, or its number. :: \datastat[digits=1]{runs.csv}{accuracy}{mean} :: overtree-data
\datacell[options]{file.csv}{column}{row} :: One cell of a data file. Rows count from 1, without the line of names, and after where, sort, rows and every. :: \datacell{runs.csv}{loss}{3} :: overtree-data
\draw[options] path; :: Draws a path in a tikzpicture, and ends with a semicolon. -- is a line, circle (1) and rectangle (2,1) are shapes. Options: a colour, thick, dashed, ->. :: \draw[->, thick] (0,0) -- (2,1); :: tikz
\node[options] (name) at (x,y) {text}; :: Text at a place in a tikzpicture. The name is for lines to it. Options: draw, circle, fill=…, right=of other (with the positioning library). :: \node[draw] (a) at (0,0) {Start}; :: tikz
\fill[options] path; :: Fills a path in a tikzpicture. :: \fill[blue!20] (0,0) circle (1); :: tikz
\path[options] path; :: A path in a tikzpicture that is not drawn, unless an option says so: draw, fill. :: \path (0,0) -- node {text} (2,0); :: tikz
\coordinate (name) at (x,y); :: Gives a point of a tikzpicture a name. :: \coordinate (A) at (1,2); :: tikz
\usetikzlibrary{libraries} :: Loads parts of TikZ: positioning, calc, arrows.meta, shapes, fit, backgrounds. Goes before \begin{document}. :: \usetikzlibrary{positioning, calc} :: tikz
\addplot[options] :: A line of an axis: coordinates {…}, table {file} or {formula}, and a semicolon. :: \addplot[blue] {x^2}; :: pgfplots
`);

/** Functions in upright letters. */
const FUNCTIONS = String.raw`\max \min \sup \inf \arg \log \ln \exp \sin \cos \tan \det \dim \ker \Pr`.split(" ");
/** Signs, which need no more than to be seen. */
const SIGNS = String.raw`\langle ⟨ \rangle ⟩ \lfloor ⌊ \rfloor ⌋ \lceil ⌈ \rceil ⌉ \lvert | \rvert | \lVert ‖ \rVert ‖
\alpha α \beta β \gamma γ \delta δ \epsilon ϵ \varepsilon ε \zeta ζ \eta η \theta θ \vartheta ϑ \iota ι \kappa κ \lambda λ \mu μ \nu ν \xi ξ \pi π \rho ρ \sigma σ \tau τ \upsilon υ \phi ϕ \varphi φ \chi χ \psi ψ \omega ω
\Gamma Γ \Delta Δ \Theta Θ \Lambda Λ \Xi Ξ \Pi Π \Sigma Σ \Upsilon Υ \Phi Φ \Psi Ψ \Omega Ω \partial ∂ \nabla ∇ \infty ∞ \hbar ℏ \ell ℓ \Re ℜ \Im ℑ \aleph ℵ \emptyset ∅ \varnothing ∅
\leq ≤ \geq ≥ \neq ≠ \approx ≈ \equiv ≡ \sim ∼ \simeq ≃ \cong ≅ \propto ∝ \ll ≪ \gg ≫ \pm ± \mp ∓ \times × \div ÷ \cdot ⋅ \ast ∗ \star ⋆ \circ ∘ \bullet ∙ \oplus ⊕ \otimes ⊗
\in ∈ \notin ∉ \ni ∋ \subset ⊂ \subseteq ⊆ \supset ⊃ \supseteq ⊇ \cup ∪ \cap ∩ \setminus ∖ \forall ∀ \exists ∃ \neg ¬ \land ∧ \lor ∨ \mid ∣ \parallel ∥ \perp ⊥ \angle ∠
\rightarrow → \leftarrow ← \Rightarrow ⇒ \Leftarrow ⇐ \leftrightarrow ↔ \Leftrightarrow ⇔ \iff ⟺ \implies ⟹ \mapsto ↦ \longrightarrow ⟶ \uparrow ↑ \downarrow ↓`.split(/\s+/);
const SIGN_PACKAGE: Record<string, string> = { "\\lvert": "amsmath", "\\rvert": "amsmath", "\\lVert": "amsmath", "\\rVert": "amsmath", "\\implies": "amsmath", "\\varnothing": "amssymb" };

/** The form in \begin{…}, and after it what the environment takes. */
const ENV_DOCS = parse(String.raw`
document :: The text of the document. What is before it is the preamble.
abstract :: The summary, after \maketitle.
itemize :: A list with bullets. Every entry starts with \item. :: \begin{itemize} \item One \item Two \end{itemize}
enumerate :: A list with numbers. Every entry starts with \item. With the enumitem package, [label=(\alph*)] sets how they look.
description :: A list of terms. :: \item[Epoch] One pass over the data.
figure[position] :: A figure that TeX places where it fits. Position: h here, t top, b bottom, p a page of its own, ! try harder. Inside: \centering, \includegraphics, \caption, \label. :: \begin{figure}[tb]
figure*[position] :: A figure over both columns of the page. Position: t or p.
table[position] :: A table that TeX places where it fits, with a \caption and a \label. The table itself is a tabular in it. Position: h here, t top, b bottom, p a page of its own, ! try harder. :: \begin{table}[tb]
table*[position] :: A table over both columns of the page. Position: t or p.
tabular[position]{columns} :: Rows and columns: & goes to the next cell, \\ ends a row. One letter for each column: l left, c centred, r right, p{4cm} text that wraps. | is a line between columns, *{3}{c} is ccc, @{} takes away the space at that edge. :: \begin{tabular}{lcr}
tabular*{width}[position]{columns} :: A tabular of a set width. @{\extracolsep{\fill}} spreads the columns. :: \begin{tabular*}{\textwidth}{@{\extracolsep{\fill}}lcr}
tabularx{width}[position]{columns} :: A tabular of a set width, where the X columns share what is left and wrap their text. Other columns as in tabular. :: \begin{tabularx}{\textwidth}{lXr} :: tabularx
longtable[position]{columns} :: A table over several pages; not inside a table environment. \endhead after the header repeats it on each page. Columns as in tabular. :: \begin{longtable}{lp{8cm}} :: longtable
center :: Centres its text, with some space before and after. In a figure use \centering.
flushleft :: Text against the left margin, not stretched.
flushright :: Text against the right margin.
quote :: A short quotation, indented on both sides.
quotation :: A longer quotation, whose paragraphs have an indent.
verse :: A poem. \\ ends a line, an empty line a stanza.
equation :: One equation with a number. Empty lines are not allowed in it.
equation* :: One equation without a number. ::  :: amsmath
align :: Equations under each other, each with a number. & marks where they line up, \\ ends a line. :: a &= b + c \\ d &= e :: amsmath
align* :: As align, without numbers. ::  :: amsmath
gather :: Equations under each other, each centred, with a number. \\ ends a line. ::  :: amsmath
gather* :: As gather, without numbers. ::  :: amsmath
multline :: One long equation over several lines: the first at the left, the last at the right. \\ breaks a line. ::  :: amsmath
multline* :: As multline, without a number. ::  :: amsmath
split :: One equation over several lines, lined up at &, with one number. Goes inside equation. ::  :: amsmath
cases :: A brace with a choice of values. & goes before the condition, \\ ends a line. Math. :: x & \text{if } x > 0 \\ 0 & \text{otherwise} :: amsmath
matrix :: A matrix without brackets. & goes to the next cell, \\ ends a row. Math. ::  :: amsmath
pmatrix :: A matrix in ( ). & goes to the next cell, \\ ends a row. Math. :: a & b \\ c & d :: amsmath
bmatrix :: A matrix in [ ]. & goes to the next cell, \\ ends a row. Math. :: a & b \\ c & d :: amsmath
vmatrix :: A determinant, in | |. & goes to the next cell, \\ ends a row. Math. :: a & b \\ c & d :: amsmath
array[position]{columns} :: As tabular, inside math. A letter for each column: l, c, r, with | for a line. :: \begin{array}{cc|c}
minipage[position]{width} :: A small page in the page, for things side by side. Position is how it lines up with what is beside it: t, c or b. :: \begin{minipage}[t]{0.48\textwidth}
subfigure[position]{width} :: One of several pictures in a figure, with a \caption and a \label of its own. :: \begin{subfigure}{0.48\textwidth} :: subcaption
wrapfigure[lines]{side}{width} :: A figure with the text around it. Side: r or l; R or L let it move a little. "Lines" is how many lines of text are made short. :: \begin{wrapfigure}{r}{0.4\textwidth} :: wrapfig
adjustbox{options} :: Changes the size or place of what is in it: max width=…, scale=…, center, angle=… :: \begin{adjustbox}{max width=\textwidth} :: adjustbox
landscape :: Pages turned on their side. ::  :: pdflscape
verbatim :: Prints the text exactly as typed.
lstlisting[options] :: Program code. Options: language=…, caption=…, label=…, numbers=left, basicstyle=\ttfamily. :: \begin{lstlisting}[language=Python] :: listings
minted[options]{language} :: Program code in colour. It needs Python with Pygments, and a build with -shell-escape. Options: linenos, frame=lines, fontsize=\small. :: \begin{minted}[linenos]{python} :: minted
algorithm[position] :: An algorithm that TeX places as it does a figure, with a \caption. The steps go in algorithmic. ::  :: algorithm
algorithmic[numbering] :: The steps of an algorithm: \State, \If, \For, \While, \Return. [1] numbers every line. :: \begin{algorithmic}[1] :: algpseudocode
theorem[name] :: A theorem with a number. \newtheorem must have made it in the preamble. :: \begin{theorem}[Pythagoras]
lemma[name] :: A lemma with a number. \newtheorem must have made it in the preamble.
proof[heading] :: A proof, with □ at its end. :: \begin{proof}[Proof of Lemma 2] :: amsthm
definition[name] :: A definition with a number. \newtheorem must have made it in the preamble.
corollary[name] :: A corollary with a number. \newtheorem must have made it in the preamble.
remark[name] :: A remark with a number. \newtheorem must have made it in the preamble.
example[name] :: An example with a number. \newtheorem must have made it in the preamble.
tikzpicture[options] :: A drawing. Inside: \draw, \node, \fill, each with a semicolon at its end. Options: scale=2, node distance=1cm. :: \draw (0,0) -- (1,1); :: tikz
axis[options] :: A plot, inside tikzpicture. Inside: \addplot. Options: xlabel, ylabel, xmin, xmax, legend pos=north west, ymode=log, width. :: \begin{axis}[xlabel=Epoch, ylabel=Loss] :: pgfplots
scope[options] :: A part of a tikzpicture with options of its own, such as shift={(2,0)}. ::  :: tikz
frame[options]{title} :: A slide of beamer. [fragile] is needed for verbatim and code. :: \begin{frame}{Results}
columns[options] :: Columns on a slide of beamer. Inside: column. Options: T lines them up at the top.
column{width} :: One column on a slide of beamer, inside columns. :: \begin{column}{0.5\textwidth}
block{title} :: A box with a title on a slide of beamer.
titlepage :: A page for a title that you set out yourself.
appendices :: The appendices, with letters. ::  :: appendix
threeparttable :: A table with notes under it, as wide as the table. Inside: \caption, tabular, tablenotes. ::  :: threeparttable
tablenotes :: The notes under a table, inside threeparttable. \tnote{a} is the mark in the table. :: \item[a] In seconds. :: threeparttable
thebibliography{widest number} :: A list of references written by hand, with \bibitem{key} for each. The argument is as wide as the widest number: 9 or 99. :: \begin{thebibliography}{99}
`);

/** The options of the commands of overtree-data.sty; the test sees to it that none is missing. */
const OPTION_DOCS = new Map(
  parse(String.raw`
type :: The kind of plot. Without it: line if x is a number, bar if it is text. :: type=scatter
x :: The column for the x axis: its name in the first line of the file, or its number. Without it, the first column. :: x=epoch
y :: The columns to draw. Several go in braces. Without it, every column of numbers. :: y={train, test}
group :: A series for each value of this column. :: group=model
error :: The column that holds the size of the error bars; for several y columns, one for each. :: error=sd
trend :: A dashed straight line, the best fit. Written alone, without a value. :: trend
names :: Other names, in the order of the columns: headers in a table, the legend in a plot. An empty place keeps the name from the file. :: names={Train, Test}
caption :: A caption. With it the result has a number and is placed as a figure or a table; without it, it stands in the text. :: caption={Loss by epoch}
label :: The name for \ref. Only together with caption. :: label=fig:loss
title :: Text over the plot. :: title={Run 3}
xlabel :: The text on the x axis. Without it, the name of the column. :: xlabel=Epoch
ylabel :: The text on the y axis. Without it, the name of the column, if there is only one. :: ylabel={Loss, nats}
legend :: Where the legend is: a corner, outside or none. Without it, above the plot. :: legend=south east
log :: A logarithmic axis: x, y or xy. :: log=y
xmin :: Where the x axis begins. :: xmin=0
xmax :: Where the x axis ends. :: xmax=100
ymin :: Where the y axis begins. :: ymin=0
ymax :: Where the y axis ends. :: ymax=1
bins :: The number of ranges in a histogram. Without it, 10. :: bins=20
values :: Prints the number on each bar or point. Written alone. :: values
markers :: Markers on the lines. On, unless a series has more than 30 points. :: markers=false
smooth :: A smooth curve instead of straight pieces. Written alone. :: smooth
grid :: The light grid. It is on. :: grid=false
width :: The width of the plot. Without it, 0.8\linewidth. :: width=8cm
height :: The height of the plot. Without it, 0.5\linewidth. :: height=5cm
place :: Where the float may go: h here, t top, b bottom, p a page of its own. Without it, htbp. :: place=t
axis :: Any other options of pgfplots for the axis. :: axis={xtick={0,5,10}}
style :: Any other options of pgfplots for the lines. :: style={dotted}
where :: Only the rows that fit. Signs: = != < > <= >=. With commas, all must fit. Text takes only = and !=. :: where={model=A, epoch>10}
rows :: Only these rows, counted after where and sort. 5 is one row, 5- goes to the end. :: rows=1-20
every :: Every n-th row, from the first. :: every=10
sort :: Sorts by a column, from low to high; with a minus, from high to low. :: sort=-accuracy
sep :: The sign between cells. It is found by itself; set it if that goes wrong. :: sep=;
header :: Whether the first line has the names of the columns. If not, they are 1, 2, 3… :: header=false
tex :: The cells hold LaTeX, such as $x^2$. Without it they are plain text. Written alone. :: tex
digits :: Rounds to so many places after the point, and fills with zeros. :: digits=2
columns :: Which columns to show, in this order. Without it, all. :: columns={model, accuracy}
align :: A letter for each column: l left, c centred, r right. Without it, numbers are right and text is left. :: align=lrr
bold :: The best number of each column in bold: max, min, or a rule for each column. :: bold={accuracy=max, loss=min}
font :: The size of the letters in the table. :: font=\small
fit :: Shrinks the table if it is wider than the line. Written alone. :: fit
long :: A table over several pages. By itself with more than 45 rows; false forbids it. :: long=false
`).map((d) => [d.sig, d]),
);
const VALUE_DOCS: Record<string, string> = {
  "type line": "Lines with markers.",
  "type scatter": "Points only.",
  "type bar": "Bars side by side.",
  "type hbar": "Bars lying down, the first row on top.",
  "type stacked": "Bars piled on each other.",
  "type area": "Filled areas, piled on each other.",
  "type step": "A line in steps.",
  "type hist": "A histogram: how many values fall in each range. There is no x.",
  "type box": "A box plot for each series. There is no x.",
  "type heatmap": "A grid of colours with the number in each box. It needs two rows and two columns of numbers.",
  "stat mean": "The average.",
  "stat sd": "The standard deviation of a sample (over n − 1).",
  "stat median": "The middle value.",
  "stat min": "The smallest value.",
  "stat max": "The largest value.",
  "stat sum": "The total.",
  "stat count": "How many cells have something in them.",
};
export const optionDoc = (option: string) => OPTION_DOCS.get(option);
/** `option` is "stat" for the statistics of \datastat. */
export const valueDoc = (option: string, value: string): Doc | undefined => {
  const text = VALUE_DOCS[`${option} ${value}`];
  return text ? { sig: option === "stat" ? value : `${option}=${value}`, text } : undefined;
};

const COMMAND_DOCS = new Map<string, Doc>();
for (const d of DOCS) COMMAND_DOCS.set(/^\\[a-zA-Z]+\*?/.exec(d.sig)![0], d);
for (const sig of FUNCTIONS) COMMAND_DOCS.set(sig, { sig, text: `The function "${sig.slice(1)}" in upright letters. Math.` });
for (let i = 0; i < SIGNS.length; i += 2) COMMAND_DOCS.set(SIGNS[i], { sig: SIGNS[i], text: `The sign ${SIGNS[i + 1]} in math.`, pkg: SIGN_PACKAGE[SIGNS[i]] });
COMMAND_DOCS.set("\\dataplot", { ...COMMAND_DOCS.get("\\plot")!, sig: "\\dataplot[options]{file.csv}" });
const ENVIRONMENT_DOCS = new Map(ENV_DOCS.map((d) => [/^\w+\*?/.exec(d.sig)![0], { ...d, sig: `\\begin{${/^\w+\*?/.exec(d.sig)![0]}}${d.sig.replace(/^\w+\*?/, "")}` }]));

export const environmentDoc = (name: string) => ENVIRONMENT_DOCS.get(name);
/** Of `\name`, `\name*`, `\left(` or `\begin{name}`. */
export function commandDoc(command: string): Doc | undefined {
  const env = /^\\begin\{([^{}]+)\}$/.exec(command);
  if (env) return environmentDoc(env[1]);
  const name = /^\\[a-zA-Z]+\*?/.exec(command)?.[0] ?? "";
  return COMMAND_DOCS.get(name) ?? COMMAND_DOCS.get(name.replace("*", ""));
}

type Bracket = "{" | "[";
/** The command in whose argument `before` ends: its name (`\begin{…}` for an environment), where it starts, and the kinds
 * of brackets up to the one that is open. Bare groups and brackets of the text are looked through. */
export function openArgument(before: string) {
  const escaped = (i: number) => /\\*$/.exec(before.slice(0, i))![0].length % 2 === 1;
  let [braces, brackets] = [0, 0];
  for (let i = before.length - 1; i >= 0; i--) {
    const c = before[i];
    if (!"{}[]".includes(c) || escaped(i)) continue;
    if (c === "}") braces++;
    else if (c === "{" && braces) braces--;
    else if (braces) continue;
    else if (c === "]") brackets++;
    else if (c === "[" && brackets) brackets--;
    else {
      // an open one: the command is before it, with the arguments it has already
      const m = /\\([a-zA-Z]+\*?)((?:\s{0,20}(?:\([^()]{0,20}\)|\[(?:[^\][{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\]|\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}))*)\s{0,20}$/.exec(before.slice(0, i));
      if (m && !escaped(m.index)) {
        const kinds: Bracket[] = [];
        let depth = 0;
        for (const ch of m[2].replace(/^\([^()]*\)/, "")) {
          if (!depth && (ch === "{" || ch === "[")) kinds.push(ch);
          if (ch === "{" || ch === "[") depth++;
          else if (ch === "}" || ch === "]") depth--;
        }
        const env = m[1] === "begin" ? /^\s*\{([^{}]+)\}/.exec(m[2])?.[1] : undefined;
        return { command: env ? `\\begin{${env}}` : `\\${m[1]}`, from: m.index, kinds: [...kinds, c as Bracket] };
      }
      brackets = 0;
    }
  }
  return null;
}

/** Whether `before` ends in an argument of the command that starts at `from`, at any depth. */
export function insideOf(before: string, from: number) {
  let open = openArgument(before);
  while (open && open.from > from) open = openArgument(before.slice(0, open.from));
  return open?.from === from;
}

/** Which part of `sig` is the last of `kinds`, or null: optional arguments that are not there are passed over. */
export function argumentIn(sig: string, kinds: Bracket[]): [from: number, to: number] | null {
  const parts = [...sig.matchAll(/\{[^{}]*\}|\[[^\]]*\]/g)];
  let at = -1;
  for (const kind of kinds) {
    do at++;
    while (at < parts.length && parts[at][0][0] !== kind && parts[at][0][0] === "[");
    if (parts[at]?.[0][0] !== kind) return null;
  }
  return [parts[at].index, parts[at].index + parts[at][0].length];
}

/** In these one writes on, and needs no telling. */
const PROSE = /^[{[](?:(?:short )?(?:text|title)|math|numerator|denominator|heading|degree|definition|start|end|above|below|environment|lines)[}\]]$/;

/** What to say while the text ends in `before` and goes on in `after`: the command, and its argument or option that is being written. */
export function helpAt(before: string, after: string) {
  before = before.slice(before.lastIndexOf("\n\n") + 1);
  if (/(^|[^\\])(\\\\)*%/.test(before.slice(before.lastIndexOf("\n") + 1))) return null; // a comment
  const open = openArgument(before);
  const doc = open && commandDoc(open.command);
  if (!open || !doc) return null;
  let active = argumentIn(doc.sig, open.kinds);
  // the one bracket of \citep[p. 3]{key} is what goes after; only of two is the first what goes before
  if (active && doc.sig.slice(...active) === "[before]" && !/^[^\[\]]*\]\[/.test(after)) active = argumentIn(doc.sig, ["[", "["]);
  if (!active || PROSE.test(doc.sig.slice(...active))) return null;
  const d = /^\\(plot|data)/.test(open.command) ? dataPlace(before, after) : null; // not of a command inside its options
  const option = d && (d.at === "option" || d.at === "value") ? optionDoc(d.at === "value" ? d.option : d.typed) : undefined;
  return { back: before.length - open.from, command: open.command, doc, active, option };
}
