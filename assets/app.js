/* Docs Assistant: the page logic. Data comes from data.js (window.DOCSCHAT), search from search.js. */
(function () {
  "use strict";
  const D = window.DOCSCHAT, S = window.DocsSearch;
  if (!D || !S) return;

  /* ------------------------------------------------------------------ helpers */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  /* rich(parent, "plain", ["b", "bold"], …) appends text and small inline elements without innerHTML */
  function rich(parent, ...parts) {
    for (const p of parts) parent.append(Array.isArray(p) ? el(p[0], p[2] || null, p[1]) : document.createTextNode(p));
    return parent;
  }
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  function fmtDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
    return m ? `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}` : iso || "";
  }
  const num = (n) => Number(n).toLocaleString("en-US");
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const wide = window.matchMedia("(min-width: 1080px)");

  const KIND = {
    lookup: "A plain fact", table: "A number in a table", exception: "A rule with an exception",
    changed: "A policy that changed", multi: "Needs two passages", reference: "A public reference",
    unanswerable: "Not in the documents",
  };
  const KIND_ORDER = ["lookup", "table", "exception", "changed", "multi", "reference", "unanswerable"];
  const TYPE = { faq: "FAQ", "release-notes": "Release notes" };
  const STATUS = { current: "Current", superseded: "Superseded", reference: "Public reference" };
  const SUGGESTED = [
    ["q01", "Meal allowance in Chicago"], ["n07", "Sick days"], ["n16", "Lost laptop"], ["q18", "Password changes"],
    ["q16", "A $40,000 software purchase"], ["n08", "Pay day"], ["q35", "401(k) match"],
  ];
  const DEFAULT_RUN = "q01";
  const FIRST_PASSAGES = 3;      // passages listed for an answer that cites none

  /* ------------------------------------------------------------------ data */
  const docs = D.docs;
  const docById = new Map(docs.map((d) => [d.id, d]));
  const chunks = D.chunks.map((c, i) => {
    const doc = docs[c[0]];
    const pages = doc.upages ? c[2].map((u) => doc.upages[u]) : null;
    return { index: i, doc, path: c[1], units: c[2], heading: c[1].join(" › "),
      page: pages ? Math.min(...pages) : null, pageEnd: pages ? Math.max(...pages) : null };
  });
  const runs = D.runs;
  const runById = new Map(runs.map((r) => [r.id, r]));
  const runByText = new Map(runs.map((r) => [norm(r.question), r]));
  const chunkText = (c) => S.chunkText(c.doc, c.units);
  const E = D.eval;
  /* "page 3" for a passage of a PDF document, "" for the other formats */
  const pageLabel = (c) => (c.page == null ? "" : c.page === c.pageEnd ? `page ${c.page}` : `pages ${c.page}–${c.pageEnd}`);
  const whereLabel = (c) => c.doc.title + (c.page == null ? "" : ", " + pageLabel(c));

  let engine = null, index = null, savedIndex = null;
  function getIndex() {
    if (!index) {
      engine = S.create(D.search);
      index = engine.buildIndex(chunks.map((c) => ({
        title: c.doc.title, heading: c.path.join(" > "), text: chunkText(c), superseded: c.doc.status === "superseded",
        doc: c.doc.id, units: c.units.map((id) => ({ id, text: c.doc.units[id][2] })),
      })));
    }
    return index;
  }
  /* The recorded questions closest to a typed one: the same search, run over each recorded question,
     its answer and the sections that answer cites. */
  function closestRecorded(question) {
    getIndex();
    if (!savedIndex) {
      savedIndex = engine.buildIndex(runs.map((r) => {
        const cited = new Set([].concat(...r.sentences.map((x) => x.cites)));
        const sections = [...cited].map((n) => chunks[r.passages[n - 1].chunk]).map((c) => c.doc.title + " " + c.path.join(" "));
        return { title: "", heading: r.question, text: r.sentences.map((x) => x.text).join(" ") + " " + sections.join(" "), superseded: false };
      }));
    }
    return savedIndex.search(question, 2, { demote: false }).hits.map((h) => runs[h.index]);
  }

  /* The conversation: one turn per question, oldest first. `active` is the turn whose passage the
     source panel shows. */
  const thread = [];
  let active = null;
  const state = { doc: null };

  /* ------------------------------------------------------------------ small pieces */
  function badge(doc) { return el("span", "badge " + doc.status, STATUS[doc.status]); }
  function icon(kind) { return el("span", "ico " + kind, { ok: "✓", warn: "!", bad: "✕", info: "i" }[kind]); }
  function checkRow(kind, ...parts) {
    const row = el("div", "check-row");
    row.append(icon(kind), rich(el("span"), ...parts));
    return row;
  }
  function link(href, text, cls) {
    const a = el("a", cls || null, text);
    a.href = href;
    return a;
  }
  /* text with the question's words marked; used only in the in-browser mode */
  function marked(text, terms) {
    const frag = document.createDocumentFragment();
    const re = /[A-Za-z0-9]+(?:[.,][0-9]+)*/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      const toks = engine.tokenize(m[0]);
      if (toks.length && toks.every((t) => terms.has(t))) {
        if (m.index > last) frag.append(text.slice(last, m.index));
        frag.append(el("mark", null, m[0]));
        last = m.index + m[0].length;
      }
    }
    if (last < text.length) frag.append(text.slice(last));
    return frag;
  }
  function markInside(node, terms) {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const texts = [];
    while (walker.nextNode()) texts.push(walker.currentNode);
    for (const t of texts) if (t.nodeValue.trim()) t.replaceWith(marked(t.nodeValue, terms));
  }
  function unmark(root) {
    for (const m of $$("mark", root)) m.replaceWith(document.createTextNode(m.textContent));
    root.normalize();
  }

  /* ------------------------------------------------------------------ assistant: suggestions */
  function renderSuggest(activeId) {
    const box = $("#suggest");
    box.textContent = "";
    box.append(el("span", "suggest-label", "Try:"));
    for (const [id, label] of SUGGESTED) {
      const r = runById.get(id);
      if (!r) continue;
      const a = link("#/q/" + id, label, "sug");
      a.title = r.question;
      if (id === activeId) a.setAttribute("aria-current", "true");
      box.append(a);
    }
    const more = link("#/eval/questions", `All ${runs.length} test questions`, "sug more");
    more.title = "The list of test questions with their results";
    box.append(more);
  }

  /* ------------------------------------------------------------------ assistant: turns */
  function savedTurn(run) {
    const cited = new Set([].concat(...run.sentences.map((s) => s.cites)));
    const gold = new Set([].concat(...run.gold));
    return {
      key: "q/" + run.id, mode: "saved", run, question: run.question, terms: null, extracts: [], all: false, scores: false,
      passages: run.passages.map((p, i) => ({ n: i + 1, chunk: chunks[p.chunk], scores: p.scores, cited: cited.has(i + 1), gold: gold.has(p.chunk) })),
      sel: { sentence: null, passage: null, extract: null },
    };
  }
  function liveTurn(question, key) {
    const res = getIndex().reply(question, 5);
    return {
      key, mode: "live", run: null, question, terms: new Set(res.weights.keys()), clear: res.clear, extracts: res.extracts,
      all: true, scores: false, closest: closestRecorded(question),
      passages: res.hits.map((h, i) => ({ n: i + 1, chunk: chunks[h.index], score: h.score })),
      sel: { sentence: null, passage: null, extract: null },
    };
  }
  function citeButton(n, p) {
    const b = el("button", "cite", String(n));
    b.type = "button";
    b.setAttribute("aria-label", `Open passage ${n}: ${whereLabel(p.chunk)}`);
    b.title = `${whereLabel(p.chunk)} › ${p.chunk.heading}`;
    return b;
  }

  function buildSaved(card, turn, newest) {
    const run = turn.run, set = E.sets[run.set];
    const mode = el("div", "mode");
    mode.append(el("span", "mode-tag", "Answer from the full assistant"),
      el("span", null, "recorded because this page runs without a server."));
    card.append(mode, el("h2", "question", run.question));

    const text = el("p", "answer-text");
    run.sentences.forEach((s, i) => {
      const span = el("span", "sent" + (s.cites.length ? "" : " none"));
      span.dataset.s = i;
      span.append(el("span", "sent-text", s.text));
      for (const n of s.cites) {
        const b = citeButton(n, turn.passages[n - 1]);
        b.dataset.s = i;
        b.dataset.n = n;
        span.append(b);
      }
      if (s.verdict === "weak") span.append(el("span", "flag", "weak support"));
      else if (s.verdict !== "supported" && s.verdict !== "refusal") span.append(el("span", "flag", "not confirmed"));
      text.append(span);
    });
    card.append(text);
    if (!newest) return;
    if (run.refusal && run.sentences.length === 1) {
      card.append(el("p", "refusal-note", "None of the passages the assistant read answers this question. The closest ones are listed below."));
    }

    const checks = el("div", "checks");
    const claims = run.sentences.filter((s) => s.verdict !== "refusal");
    const ok = claims.filter((s) => s.verdict === "supported").length;
    if (claims.length) {
      checks.append(checkRow(ok === claims.length ? "ok" : "warn", ["b", `${ok} of ${claims.length}`],
        ` cited ${claims.length === 1 ? "sentence" : "sentences"} confirmed against the passage ${claims.length === 1 ? "it cites" : "they cite"}.`));
    } else {
      checks.append(checkRow("info", "No claim to check: the assistant declined and cited nothing."));
    }
    const row = el("div", "check-row");
    const said = el("span");
    said.append(link("#/eval/questions", run.set === "new" ? `One of the ${set.questions} new test questions` : `One of the ${set.questions} test questions`));
    if (run.pass) said.append(run.answerable ? ": passed." : ": passed. The documents cannot answer this, and it said so.");
    else rich(said, ": ", ["b", "not passed. "], run.reasons.join(" "));
    row.append(icon(run.pass ? "ok" : "bad"), said);
    checks.append(row);
    card.append(checks);

    const related = run.related.map((id) => runById.get(id)).filter(Boolean);
    if (related.length) {
      const next = el("div", "next");
      next.append(el("span", "next-label", "Ask next:"));
      for (const r of related) next.append(link("#/q/" + r.id, r.question, "sug"));
      card.append(next);
    }
  }

  function buildLive(card, turn, newest) {
    const mode = el("div", "mode live");
    mode.append(el("span", "mode-tag", "In-browser mode"),
      el("span", null, "Keyword search running in this page. It shows passages and an extract; it does not write an answer."));
    card.append(mode, el("h2", "question", turn.question));

    if (turn.closest.length) {
      const box = el("div", "next closest");
      box.append(el("span", "next-label", "Closest questions the full assistant has answered:"));
      for (const r of turn.closest) box.append(link("#/q/" + r.id, r.question, "sug"));
      card.append(box);
    }
    if (!turn.passages.length) {
      card.append(el("p", "refusal-note", "No passage shares a word with this question. Try other words, or one of the recorded questions above."));
    } else if (!turn.clear) {
      card.append(el("p", "refusal-note", "No passage clearly answers this. The closest ones share only some of the question's words; they are listed below."));
    } else {
      const box = el("div", "extracts");
      turn.extracts.forEach((x, i) => {
        const p = turn.passages[x.passage];
        const q = el("div", "extract");
        q.dataset.x = i;
        q.append(marked(x.text, turn.terms));
        const b = citeButton(p.n, p);
        b.dataset.x = i;
        q.append(b, el("span", "extract-src", `${whereLabel(p.chunk)} › ${p.chunk.heading}`));
        box.append(q);
      });
      card.append(box);
    }
    if (!newest) return;
    const checks = el("div", "checks");
    const B = E.browser && E.browser.new;
    if (B) {
      checks.append(checkRow("info", `On ${B.n} new test questions this search ranked the right passage first for `, ["b", String(B.hit1)],
        " and in the top 5 for ", ["b", String(B.hit5)], `. It showed an extract for ${B.extract_shown}; ${B.extract_right} of those came from the right passage.`));
    }
    checks.append(checkRow("warn", "It cannot combine passages, read a table for you or be sure that the documents do not answer. ",
      "The recorded answers show what the full assistant does with the same documents."));
    card.append(checks);
  }

  function scoreLine(turn, p) {
    if (turn.mode === "live") return `BM25 score ${p.score.toFixed(1)}`;
    const s = p.scores, bits = [];
    if (s.rerank != null) bits.push(`re-rank ${s.rerank >= 0 ? "+" : "−"}${Math.abs(s.rerank).toFixed(2)}`);
    bits.push(`keywords ${s.bm25_rank ? "#" + s.bm25_rank : "none"}`);
    bits.push(`vectors ${s.vec_rank ? "#" + s.vec_rank : "none"}`);
    return bits.join(" · ");
  }
  function toggle(label, action, pressed) {
    const b = el("button", "mini", label);
    b.type = "button";
    b.dataset.act = action;
    b.setAttribute("aria-pressed", pressed ? "true" : "false");
    return b;
  }
  function buildPassages(turn, t) {
    const box = el("section", "passages");
    box.dataset.t = t;
    box.setAttribute("aria-label", "Retrieved passages");
    if (!turn.passages.length) return box;
    const saved = turn.mode === "saved";
    const anyCited = turn.passages.some((p) => p.cited);
    const shown = turn.all ? turn.passages : turn.passages.filter((p, i) => (anyCited ? p.cited : i < FIRST_PASSAGES));
    const h = el("h2", "sec-title", saved ? "Passages the assistant read" : "Closest passages");
    h.append(el("span", null, saved
      ? (turn.all ? `all ${turn.passages.length} it was sent` : anyCited ? `the ${shown.length} it cites, of ${turn.passages.length} it was sent` : `the first ${shown.length} of ${turn.passages.length} it was sent`)
      : "keyword search in this page"));
    const list = el("ol", "plist");
    for (const p of shown) {
      const doc = p.chunk.doc;
      const li = el("li");
      const card = el("button", "pcard" + (p.cited ? " is-cited" : "") + (doc.status === "superseded" ? " old" : ""));
      card.type = "button";
      card.dataset.n = p.n;
      const head = el("span", "phead");
      head.append(el("span", "ptitle", doc.title), badge(doc));
      const path = el("span", "ppath");
      if (p.chunk.page != null) path.append(el("span", "ppage", "PDF, " + pageLabel(p.chunk)));
      path.append(p.chunk.heading);
      const snip = el("span", "psnip");
      const text = chunkText(p.chunk).replace(/\n(- )?/g, " ").replace(/^- /, "");
      if (turn.terms) snip.append(marked(text.slice(0, 260), turn.terms)); else snip.textContent = text.slice(0, 260);
      const foot = el("span", "pfoot");
      if (turn.scores) foot.append(el("span", "pscore", scoreLine(turn, p)));
      if (p.scores && p.scores.penalty) foot.append(el("span", null, "moved down: superseded"));
      if (p.gold) foot.append(el("span", "ptag", "labelled as the answer in the test set"));
      card.append(el("span", "pnum", String(p.n)), head, path, snip);
      if (foot.childNodes.length) card.append(foot);
      li.append(card);
      list.append(li);
    }
    const tools = el("div", "ptools");
    if (saved && shown.length < turn.passages.length || (saved && turn.all && (anyCited || turn.passages.length > FIRST_PASSAGES))) {
      tools.append(toggle(turn.all ? "Show fewer passages" : `Show all ${turn.passages.length} passages`, "all", turn.all));
    }
    tools.append(toggle(turn.scores ? "Hide scores" : "Show scores", "scores", turn.scores));
    box.append(h, list, tools);
    if (turn.scores) {
      box.append(el("p", "hint", saved
        ? "Scores: the cross-encoder's relevance score, then the passage's rank in the keyword search and in the vector search. Filled numbers are passages the answer cites."
        : "Score: BM25 with the glossary, computed in this page."));
    }
    return box;
  }

  function renderThread() {
    const box = $("#thread");
    box.textContent = "";
    const last = thread.length - 1;
    const build = (t, newest) => {
      const turn = thread[t];
      const card = el("article", "card answer" + (newest ? "" : " past"));
      card.dataset.t = t;
      if (turn.mode === "saved") buildSaved(card, turn, newest); else buildLive(card, turn, newest);
      return card;
    };
    box.append(build(last, true), buildPassages(thread[last], last));
    if (last > 0) {
      const h = el("h2", "sec-title earlier", "Earlier in this conversation");
      const clear = el("button", "mini", "Clear");
      clear.type = "button";
      clear.dataset.act = "clear";
      h.append(clear);
      box.append(h);
      for (let t = last - 1; t >= 0; t--) box.append(build(t, false));
    }
    paint();
  }

  /* ------------------------------------------------------------------ assistant: selection */
  function paint() {
    for (const node of $$("#thread [data-t]")) {
      const turn = thread[+node.dataset.t];
      const sel = turn === active ? turn.sel : { sentence: null, passage: null, extract: null };
      for (const e of $$(".sent", node)) e.classList.toggle("is-active", sel.sentence != null && +e.dataset.s === sel.sentence);
      for (const e of $$(".extract", node)) e.classList.toggle("is-active", sel.extract != null && +e.dataset.x === sel.extract);
      for (const e of $$(".cite", node)) {
        const on = e.dataset.x != null ? sel.extract != null && +e.dataset.x === sel.extract
          : sel.sentence != null && +e.dataset.s === sel.sentence && +e.dataset.n === sel.passage;
        e.classList.toggle("is-active", on);
        e.setAttribute("aria-pressed", on ? "true" : "false");
      }
      for (const e of $$(".pcard", node)) e.classList.toggle("is-active", +e.dataset.n === sel.passage);
    }
  }
  function select(turn, sentence, n, open, trigger) {
    const p = turn.passages[n - 1];
    if (!p) return;
    active = turn;
    turn.sel = { sentence, passage: n, extract: null };
    paint();
    let support = [];
    if (turn.mode === "saved" && sentence != null) {
      support = turn.run.sentences[sentence].support.filter((x) => x[0] === n).map((x) => x[1]);
    }
    showDoc(p.chunk.doc, { n, chunk: p.chunk, units: p.chunk.units, support, terms: turn.terms });
    if (open) openSheet(trigger);
  }
  function selectExtract(turn, i, open, trigger) {
    const x = turn.extracts[i];
    const p = turn.passages[x.passage];
    active = turn;
    turn.sel = { sentence: null, passage: p.n, extract: i };
    paint();
    showDoc(p.chunk.doc, { n: p.n, chunk: p.chunk, units: p.chunk.units, support: [x.unit], terms: turn.terms });
    if (open) openSheet(trigger);
  }
  /* what the source panel shows when a turn is opened */
  function selectDefault(turn) {
    if (turn.mode === "saved") {
      const first = turn.run.sentences.findIndex((s) => s.cites.length);
      if (first >= 0) select(turn, first, turn.run.sentences[first].cites[0], false);
      else select(turn, null, 1, false);
    } else if (turn.extracts.length) selectExtract(turn, 0, false);
    else if (turn.passages.length) select(turn, null, 1, false);
    else { active = turn; paint(); showLibrary(); }
  }

  /* ------------------------------------------------------------------ source panel */
  function buildDoc(doc) {
    const wrap = el("div", "doc");
    const head = el("header", "doc-head");
    head.append(el("div", "doc-cat", `${doc.category} · ${TYPE[doc.type] || doc.type.charAt(0).toUpperCase() + doc.type.slice(1)}`));
    head.append(el("h2", null, doc.title));
    const meta = el("div", "doc-meta");
    meta.append(badge(doc));
    const bits = doc.status === "reference"
      ? [doc.owner, doc.retrieved ? "Retrieved " + fmtDate(doc.retrieved) : ""]
      : [doc.no, doc.version ? "Version " + doc.version : "", doc.effective ? "Effective " + fmtDate(doc.effective) : "", doc.owner];
    for (const b of bits) if (b) meta.append(el("span", null, b));
    if (doc.format === "pdf") meta.append(el("span", "fmt", `PDF, ${plural(doc.pages, "page")}`));
    head.append(meta);
    if (doc.status === "superseded") {
      const next = docById.get(doc.superseded_by);
      const ban = el("div", "doc-banner superseded");
      ban.append(`This version was replaced on ${fmtDate(doc.superseded_on)}. It is kept for reference; answers follow the current version. `);
      if (next) {
        const b = el("button", null, "Open the current version");
        b.type = "button";
        b.addEventListener("click", () => showDoc(next, null));
        ban.append(b);
      }
      head.append(ban);
    } else if (doc.status === "reference") {
      const ban = el("div", "doc-banner reference");
      rich(ban, "Public reference, not a company document. Source: ", `${doc.source}, `, ["span", doc.source_url, "url"], ". ", doc.licence ? doc.licence + "." : "");
      head.append(ban);
    } else if (doc.supersedes && docById.get(doc.supersedes)) {
      const prev = docById.get(doc.supersedes);
      const b = el("button", "link", "Earlier version");
      b.type = "button";
      b.addEventListener("click", () => showDoc(prev, null));
      meta.append(b);
    }
    const body = el("div", "doc-body");
    body.innerHTML = doc.html;   // produced by the project's own Markdown renderer from the sample documents
    wrap.append(head, body);
    return wrap;
  }
  function setWhere(doc, hl) {
    const where = $("#src-where");
    where.textContent = "";
    if (!doc) { where.append(el("b", null, "Document library")); return; }
    if (hl) where.append(el("span", "src-num", String(hl.n)));
    where.append(el("b", null, hl ? whereLabel(hl.chunk) : doc.title));
    if (hl && hl.chunk.heading) where.append(el("span", "src-path", hl.chunk.heading));
  }
  function showDoc(doc, hl) {
    const scroller = $("#src-scroll");
    const sameDoc = state.doc === doc;
    if (!sameDoc) {
      scroller.textContent = "";
      scroller.append(buildDoc(doc));
      state.doc = doc;
    }
    for (const e of $$(".in-passage, .is-support", scroller)) e.classList.remove("in-passage", "is-support");
    unmark(scroller);
    setWhere(doc, hl);
    $("#src-lib").hidden = false;
    let first = null, firstSupport = null;
    if (hl) {
      for (const u of hl.units) {
        const e = $(`[data-u="${u}"]`, scroller);
        if (!e) continue;
        e.classList.add("in-passage");
        first = first || e;
        if (hl.support.indexOf(u) >= 0) { e.classList.add("is-support"); firstSupport = firstSupport || e; }
        if (hl.terms) markInside(e, hl.terms);
      }
    }
    const target = firstSupport || first;
    if (!target) { scroller.scrollTop = 0; return; }
    const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTo({ top: Math.max(0, top - scroller.clientHeight * 0.28), behavior: sameDoc && !reduceMotion ? "smooth" : "auto" });
  }
  function showLibrary() {
    const scroller = $("#src-scroll");
    state.doc = null;
    scroller.textContent = "";
    setWhere(null);
    $("#src-lib").hidden = true;
    const wrap = el("div", "library");
    wrap.append(el("h2", null, "The document library"));
    wrap.append(el("p", null, `${D.stats.documents} documents: ${D.stats.company_documents} written for ${D.company}, a fictional company, ` +
      `${D.stats.superseded_documents} of them superseded versions, and ${D.stats.public_documents} public pages of US federal agencies. ` +
      `${D.stats.pdf_documents} are read from PDF, the others from Markdown.`));
    const groups = new Map();
    for (const d of docs) { if (!groups.has(d.category)) groups.set(d.category, []); groups.get(d.category).push(d); }
    const order = ["People", "Finance & Travel", "IT & Security", "Product & Support", "Operations & Facilities"];
    const cats = [...groups.keys()].sort((a, b) => (order.indexOf(a) < 0 ? 99 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 99 : order.indexOf(b)));
    for (const cat of cats) {
      const list = groups.get(cat);
      const g = el("section", "lib-group");
      g.append(el("h3", null, cat));
      for (const d of list) {
        const b = el("button", "lib-item");
        b.type = "button";
        b.append(el("span", "lib-title", d.title));
        if (d.status !== "current") b.append(badge(d));
        b.append(el("span", "lib-meta", (d.status === "reference" ? `${num(d.words)} words` : `${d.no} · v${d.version}`) + (d.format === "pdf" ? " · PDF" : "")));
        b.addEventListener("click", () => showDoc(d, null));
        g.append(b);
      }
      wrap.append(g);
    }
    scroller.append(wrap);
    scroller.scrollTop = 0;
  }
  /* On a phone the document opens as a sheet over the page. It gets its own history entry, so the
     Back button closes it instead of leaving the site, and the focus returns to the citation. */
  let sheetTrigger = null, sheetEntry = false;
  const sheetOpen = () => $("#source").classList.contains("open");
  function openSheet(trigger) {
    if (wide.matches) return;
    if (!sheetOpen()) {
      sheetTrigger = trigger || null;
      history.pushState({ sheet: true }, "");
      sheetEntry = true;
    }
    $("#source").classList.add("open");
    document.body.classList.add("sheet-open");
    $("#src-close").focus({ preventScroll: true });
  }
  function hideSheet() {
    $("#source").classList.remove("open");
    document.body.classList.remove("sheet-open");
    sheetEntry = false;
    if (sheetTrigger && sheetTrigger.isConnected) sheetTrigger.focus({ preventScroll: true });
    sheetTrigger = null;
  }
  function closeSheet() {
    if (!sheetOpen()) return;
    if (sheetEntry) history.back(); else hideSheet();      // history.back() ends in the popstate handler
  }

  /* ------------------------------------------------------------------ evaluation page */
  function meter(value, total, em, tipTitle, tipText) {
    const m = el("div", "meter" + (em ? " em" : ""));
    const track = el("div", "meter-track");
    const fill = el("div", "meter-fill");
    fill.style.width = (100 * value) / total + "%";
    track.append(fill);
    m.append(track, el("span", "meter-val", String(value)));
    m.tabIndex = 0;
    m.dataset.tipTitle = tipTitle;
    m.dataset.tip = tipText;
    m.setAttribute("role", "img");
    m.setAttribute("aria-label", `${tipTitle}: ${tipText}`);
    return m;
  }
  const pct = (a, b) => Math.round((100 * a) / b) + "%";
  const QUESTIONS_SHOWN = 10;

  function renderEval() {
    const N = E.sets.new, T = E.sets.tuned, G = E.generation, K = E.config.top_k;
    const root = $("#view-eval");
    root.textContent = "";
    const head = el("header", "page-head");
    head.append(el("h1", null, "How well it works"));
    head.append(el("p", null, `Measured on ${E.questions} labelled questions about the ${D.stats.documents} sample documents. ` +
      `${T.questions} of them were used to tune the search. The other ${N.questions} were written afterwards from the documents alone, ` +
      `before any search was run on them, and nothing was adjusted on them: they show what to expect on a question nobody prepared for. ` +
      `Every figure comes from the evaluation script, run on ${fmtDate(D.date)}. Nothing is estimated.`));
    root.append(head);

    /* stat tiles */
    const tiles = el("section", "tiles");
    tiles.setAttribute("aria-label", "Headline results");
    const tile = (label, a, b, note, first) => {
      const t = el("div", "card tile" + (first ? " first" : ""));
      const v = el("div", "tile-value", String(a));
      v.append(el("small", null, ` of ${b}`));
      t.append(el("div", "tile-label", label), v, el("div", "tile-note", note));
      return t;
    };
    const NG = N.generation, TG = T.generation, NF = N.retrieval.full, TF = T.retrieval.full;
    tiles.append(
      tile("New questions passed from start to finish", N.passed, N.questions,
        `nothing was tuned on these; on the ${T.questions} tuned questions: ${T.passed}`, true),
      tile("New questions with every needed passage in the top 5", NF.complete5, NF.n,
        `among the ${K} passages the model reads: ${NF.complete_k}; tuned questions: ${TF.complete5} and ${TF.complete_k} of ${TF.n}`),
      tile("Cited sentences confirmed by the check", G.supported, G.sentences, "all questions; each sentence compared with the passage it cites"),
      tile("Declined when the documents are silent", G.correct_refusals, G.unanswerable, "questions with no answer in the documents"),
      tile("Declined although an answer exists", G.wrong_refusals + G.partial_refusals, G.answerable,
        `${G.wrong_refusals} in full, ${G.partial_refusals} in part: an error, lower is better`));
    root.append(tiles);

    /* retrieval by configuration, new questions first */
    const abl = el("section", "card panel");
    abl.append(el("h2", null, "Finding the right passage"));
    abl.append(el("p", "sub", "For how many answerable questions a labelled passage is ranked first, in the top 3 and in the top 5, for each search set-up. The full pipeline is the one the assistant uses."));
    const CFG = [["bm25-plain", "Keywords only", "BM25"], ["bm25", "Keywords and glossary", "BM25 with company synonyms"],
      ["vector", "Vectors only", "sentence embeddings"], ["hybrid", "Keywords and vectors", "the two lists fused by rank"],
      ["full", "Full pipeline", "fused, then re-ranked"]];
    const ablTable = (set, title, fold) => {
      const R = set.retrieval;
      const wrap = el(fold ? "details" : "div", "abl-set");
      if (fold) {
        wrap.open = window.matchMedia("(min-width: 720px)").matches;      // folded on a phone
        wrap.append(el("summary", null, title));
      } else wrap.append(el("h3", null, title));
      const table = el("table", "abl");
      const thead = el("thead"), hr = el("tr");
      for (const h of ["Search set-up", "Ranked first", "In the top 3", "In the top 5", "MRR"]) hr.append(el("th", null, h));
      thead.append(hr);
      const tbody = el("tbody");
      for (const [key, name, sub] of CFG) {
        const r = R[key], em = key === "full";
        const tr = el("tr", em ? "em" : "");
        const c = el("td", "cfg");
        c.append(el("b", null, name), el("span", null, sub));
        tr.append(c);
        for (const [k, h] of [["hit1", "First"], ["hit3", "Top 3"], ["hit5", "Top 5"]]) {
          const td = el("td");
          td.dataset.h = h;
          td.append(meter(r[k], r.n, em, name, `${h === "First" ? "ranked first" : "in the " + h.toLowerCase()} for ${r[k]} of ${r.n} questions (${pct(r[k], r.n)})`));
          tr.append(td);
        }
        const mrr = el("td", "num", r.mrr.toFixed(3));
        mrr.dataset.h = "MRR";
        tr.append(mrr);
        tbody.append(tr);
      }
      table.append(thead, tbody);
      wrap.append(table);
      const f = R.full;
      wrap.append(el("p", "abl-note", `Full pipeline, every passage the answer needs: in the top 5 for ${f.complete5} of ${f.n} questions, among the ${K} the model reads for ${f.complete_k}.`));
      return wrap;
    };
    abl.append(ablTable(N, `${N.answerable} new questions, nothing tuned on them`),
      ablTable(T, `${T.answerable} questions the glossary and the settings were tuned on`, true));
    root.append(abl);

    /* by kind of question + stress test */
    const grid = el("div", "grid2");
    const kinds = el("section", "card panel");
    kinds.append(el("h2", null, "Passed, by kind of question"));
    kinds.append(el("p", "sub", "Both sets together. The questions are built around the traps that real document collections contain."));
    const kl = el("div", "mlist");
    for (const k of KIND_ORDER) {
      const a = N.by_type[k] || { n: 0, passed: 0 }, b = T.by_type[k] || { n: 0, passed: 0 };
      const n = a.n + b.n, passed = a.passed + b.passed;
      if (!n) continue;
      const row = el("div", "mrow");
      const m = meter(passed, n, true, KIND[k], `${passed} of ${n} questions passed (${pct(passed, n)}): new ${a.passed} of ${a.n}, tuned ${b.passed} of ${b.n}`);
      m.lastChild.remove();
      row.append(el("div", "name", KIND[k]), m, el("div", "fig", `${passed} of ${n}`));
      kl.append(row);
    }
    kinds.append(kl);

    const stress = el("section", "card panel");
    stress.append(el("h2", null, "Does the citation check catch mistakes?"));
    stress.append(el("p", "sub", "Every confirmed sentence was damaged on purpose in four ways and checked again. The check compares words and figures, so it catches the first three and is blind to the fourth."));
    const sl = el("div", "mlist");
    const SNAME = { number_changed: ["A figure was changed", "$75 becomes $78"], citation_swapped: ["The citation was moved", "to another retrieved passage"],
      foreign_sentence: ["A sentence was replaced", "by one from another answer"], negation_flipped: ["The meaning was reversed", "a “not” added or removed"] };
    const missed = [];
    for (const key of ["number_changed", "citation_swapped", "foreign_sentence", "negation_flipped"]) {
      const s = E.stress[key];
      const row = el("div", "mrow" + (key === "negation_flipped" ? " blind" : ""));
      const name = el("div", "name", SNAME[key][0]);
      name.append(el("small", null, SNAME[key][1]));
      const m = meter(s.caught, s.total, true, SNAME[key][0], `rejected ${s.caught} of ${s.total} damaged sentences (${pct(s.caught, s.total)})`);
      m.lastChild.remove();
      row.append(name, m, el("div", "fig", `${s.caught} of ${s.total}`));
      sl.append(row);
      if (key !== "negation_flipped") for (const x of s.missed) missed.push(x);
    }
    stress.append(sl);
    const neg = E.stress.negation_flipped;
    if (neg.missed.length) {
      stress.append(el("p", "blind-note", `Example it accepted: “${neg.missed[0].sentence}” A check of meaning needs an entailment model or a second model call; this sample has neither.`));
    }
    if (missed.length) {
      const det = el("details", "missed");
      det.append(el("summary", null, `The ${missed.length} changed figures and moved citations it let through`));
      const ul = el("ul");
      for (const x of missed) {
        const li = el("li", null, `“${x.sentence}”`);
        li.append(el("span", null, x.note ? x.note : "one figure or code was changed and the altered value also occurs in the cited rows"));
        ul.append(li);
      }
      det.append(ul);
      stress.append(det);
    }
    grid.append(kinds, stress);
    root.append(grid);

    /* all questions: the new ones first, ten rows until "Show all" */
    const qs = el("section", "card panel");
    qs.id = "questions";
    const ordered = runs.filter((r) => r.set === "new").concat(runs.filter((r) => r.set !== "new"));
    const qh = el("div", "qhead");
    qh.append(el("h2", null, `All ${runs.length} questions`));
    const seg = el("div", "seg");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "Filter the questions");
    const mk = (label, value, on) => {
      const b = el("button", null, label);
      b.type = "button";
      b.dataset.f = value;
      b.setAttribute("aria-pressed", on ? "true" : "false");
      return b;
    };
    seg.append(mk(`All ${runs.length}`, "all", true), mk(`New ${N.questions}`, "new", false), mk(`Tuned ${T.questions}`, "tuned", false),
      mk(`Not passed ${runs.filter((r) => !r.pass).length}`, "fail", false));
    qh.append(seg);
    qs.append(qh);
    qs.append(el("p", "sub", "Open a question to see its recorded answer, the passages and the document."));
    const qt = el("table", "qtable");
    const qth = el("thead"), qtr = el("tr");
    for (const h of ["", "Question", "Kind", "Right passage", "Sentences", "Result"]) qtr.append(el("th", null, h));
    qth.append(qtr);
    const qb = el("tbody");
    for (const r of ordered) {
      const tr = el("tr");
      tr.dataset.pass = r.pass ? "1" : "0";
      tr.dataset.set = r.set;
      tr.append(el("td", "qid", r.id));
      const q = el("td", "qq");
      q.append(link("#/q/" + r.id, r.question));
      if (!r.pass) q.append(el("span", "why", r.reasons.join(" ")));
      const claims = r.sentences.filter((s) => s.verdict !== "refusal");
      const okc = claims.filter((s) => s.verdict === "supported").length;
      tr.append(q, el("td", "kind", (r.set === "new" ? "New · " : "") + KIND[r.type]),
        el("td", "nums", r.answerable ? (r.rank ? "rank " + r.rank : `not in the top ${E.config.candidates}`) : "none exists"),
        el("td", "nums", claims.length ? `${okc} of ${claims.length} confirmed` : "declined"));
      const res = el("td", "res");
      const pill = el("span", "pill " + (r.pass ? "pass" : "fail"));
      pill.append(icon(r.pass ? "ok" : "bad"), r.pass ? "Passed" : "Not passed");
      res.append(pill);
      tr.append(res);
      qb.append(tr);
    }
    qt.append(qth, qb);
    const more = el("button", "show-all");
    more.type = "button";
    qs.append(qt, more);
    let filter = "all", expanded = false;
    const apply = () => {
      let n = 0;
      for (const tr of $$("tr", qb)) {
        const match = filter === "all" || (filter === "fail" ? tr.dataset.pass === "0" : tr.dataset.set === filter);
        if (match) n++;
        tr.hidden = !match || (!expanded && n > QUESTIONS_SHOWN);
      }
      more.hidden = n <= QUESTIONS_SHOWN;
      more.textContent = expanded ? `Show the first ${QUESTIONS_SHOWN}` : `Show all ${n}`;
    };
    seg.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      for (const x of $$("button", seg)) x.setAttribute("aria-pressed", x === b ? "true" : "false");
      filter = b.dataset.f;
      apply();
    });
    more.addEventListener("click", () => { expanded = !expanded; apply(); if (!expanded) qs.scrollIntoView(); });
    apply();
    root.append(qs);

    /* method and limits */
    const meth = el("section", "card panel");
    const mg = el("div", "method");
    const left = el("div"), right = el("div");
    left.append(el("h2", null, "How each figure is measured"));
    const dl = el("dl");
    dl.style.marginTop = "12px";
    const item = (t, d) => { dl.append(el("dt", null, t), el("dd", null, d)); };
    const S2 = E.stress, B = E.browser, W = E.prompt_words;
    item("Right passage", `For each answerable question the test set quotes the sentence or table row that answers it, in every place the documents state it, and the quote is resolved to its passage. A question counts for the top 3 when such a passage is ranked third or better; MRR is the mean of 1 divided by that rank. “Every needed passage” is stricter: a question that needs two passages counts only when both are there.`);
    item("What the model reads", `The ${K} best passages, a median of ${num(W.median)} words per question (the best 5 alone would be ${num(W.median_top5)}). Sending 5 left out the second passage of two-passage questions.`);
    item("Sentences confirmed", "Code, not a model, compares every cited sentence with its passage: the figures and identifiers must stand in the supporting sentence or table row, and at least 70% of the content words, weighted by rarity, must be found there. A document's number or version is not accepted as evidence for a figure.");
    item("Declining", `${G.unanswerable} questions have no answer in the documents. A correct reply starts with “The documents do not say.” Declining an answerable question counts as an error, in full or for a part of it.`);
    item("Passed from start to finish", `An answerable question passes when every passage it needs is among the ${K} the model reads, nothing is declined, the expected key facts are in the answer and every cited sentence is confirmed. An unanswerable one passes when the assistant declines and adds nothing unconfirmed.`);
    item("The recorded answers", `Each answer was written once by a language model (${E.model}) from the ${K} passages in its prompt and stored under the hash of that prompt. The page replays them; it does not call a model.`);
    if (B) item("Search inside this page", `The page's own keyword search, run on the questions outside the browser. New questions: right passage first for ${B.new.hit1} and in the top 5 for ${B.new.hit5} of ${B.new.n}; an extract shown for ${B.new.extract_shown}, from the right passage in ${B.new.extract_right}; no extract for ${B.new.unanswerable_no_extract} of the ${B.new.unanswerable} unanswerable ones. Tuned questions: first for ${B.tuned.hit1}, top 5 for ${B.tuned.hit5} of ${B.tuned.n}.`);
    left.append(dl);
    right.append(el("h2", null, "Limits you should know"));
    const ul = el("ul");
    ul.style.marginTop = "12px";
    const moved = S2.citation_swapped.total - S2.citation_swapped.caught, changed = S2.number_changed.total - S2.number_changed.caught;
    const failed = runs.filter((r) => !r.pass);
    const onCheck = failed.filter((r) => r.reasons.some((x) => x.includes("not confirmed"))).length;
    const onFact = failed.filter((r) => r.reasons.some((x) => x.includes("fact"))).length;
    const strictNote = `The check is strict: it wants the figures of a sentence in one supporting sentence or table row and most of its words there, so it also rejects sentences that are right but worded freely or that sum up several rows. Of the ${failed.length} questions that did not pass, ${onCheck} failed on such a sentence and ${onFact} on the fact test, which matches wording literally. The “Not passed” filter in the list shows each one.`;
    for (const t of [
      `Small test sets: one new question is ${(100 / N.questions).toFixed(1)} points. Read the figures as counts.`,
      "The questions and the recorded answers were written by the same author as the documents, so the answer figures are a best case. The new questions were kept out of all tuning, but they are not the questions of an outside user.",
      `The citation check compares words and figures, not meaning. It rejected ${S2.negation_flipped.caught} of ${S2.negation_flipped.total} sentences whose meaning was reversed with one “not”, and it let ${plural(changed, "changed figure")} and ${plural(moved, "moved citation")} through.`,
      strictNote,
      "The recorded answers come from one run of one model. Another model or another run will word things differently; the check runs again on whatever is written.",
      "The clients for Anthropic and OpenAI follow the official SDKs and are tested against stand-ins, but they were not run against the live services in this sample.",
      `${D.stats.pdf_documents} documents are read from PDF (${D.stats.pdf_pages} pages), the others from Markdown. The PDF reader needs a text layer and ruled tables; scans, slides and spreadsheets need an extraction step that is not part of this sample.`,
      "The in-browser mode is keyword search with an extract. It does not write answers, and its “no passage clearly answers this” is a word-overlap rule, not a judgement.",
    ]) ul.append(el("li", null, t));
    right.append(ul);
    mg.append(left, right);
    meth.append(mg);
    root.append(meth);
  }

  /* tooltip for chart marks: hover and keyboard focus show the same text */
  const tip = el("div", "tip");
  tip.hidden = true;
  tip.setAttribute("role", "tooltip");
  document.body.append(tip);
  function showTip(target) {
    tip.textContent = "";
    tip.append(el("b", null, target.dataset.tipTitle || ""), target.dataset.tip);
    tip.hidden = false;
    const r = target.getBoundingClientRect(), t = tip.getBoundingClientRect();
    let x = Math.min(Math.max(8, r.left + r.width / 2 - t.width / 2), window.innerWidth - t.width - 8);
    let y = r.top - t.height - 8;
    if (y < 8) y = r.bottom + 8;
    tip.style.left = x + "px";
    tip.style.top = y + "px";
  }
  document.addEventListener("pointerover", (e) => { const t = e.target.closest && e.target.closest("[data-tip]"); if (t) showTip(t); else tip.hidden = true; });
  document.addEventListener("focusin", (e) => { const t = e.target.closest && e.target.closest("[data-tip]"); if (t) showTip(t); else tip.hidden = true; });
  document.addEventListener("scroll", () => { tip.hidden = true; }, true);

  /* ------------------------------------------------------------------ routing */
  const TITLES = { ask: "Docs Assistant: answers with citations, and the page that proves them", eval: "How well it works · Docs Assistant", how: "How it works · Docs Assistant" };
  let evalBuilt = false;
  function show(view) {
    for (const v of ["ask", "eval", "how"]) $("#view-" + v).hidden = v !== view;
    for (const a of $$(".tabs a")) {
      if (a.dataset.tab === view) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    }
    document.title = TITLES[view];
    tip.hidden = true;
    if (view === "eval" && !evalBuilt) { renderEval(); evalBuilt = true; }
  }
  let lastAsk = null;
  function route() {
    const h = location.hash.replace(/^#\/?/, "");
    if (sheetOpen()) hideSheet();          // any navigation closes the document sheet
    if (h.indexOf("eval") === 0) {
      show("eval");
      if (h === "eval/questions") $("#questions").scrollIntoView(); else window.scrollTo(0, 0);
      return;
    }
    if (h.indexOf("how") === 0) { show("how"); window.scrollTo(0, 0); return; }
    show("ask");
    let key = h || "q/" + DEFAULT_RUN;
    if (key === lastAsk) return;           // back from another tab: the conversation is still there
    lastAsk = key;
    let run = null, question = "";
    if (key.indexOf("ask/") === 0) {
      try { question = decodeURIComponent(key.slice(4)); } catch (e) { question = key.slice(4); }
      question = question.trim().slice(0, 200);
      run = runByText.get(norm(question)) || null;
    } else run = runById.get(key.slice(2)) || runById.get(DEFAULT_RUN);
    if (!run && !question) run = runById.get(DEFAULT_RUN);
    if (run) key = "q/" + run.id;
    /* a question asked before moves back to the top instead of appearing twice */
    const at = thread.findIndex((t) => t.key === key);
    const turn = at >= 0 ? thread.splice(at, 1)[0] : run ? savedTurn(run) : liveTurn(question, key);
    thread.push(turn);
    $("#q").value = turn.question;
    renderSuggest(run ? run.id : null);
    renderThread();
    selectDefault(turn);
    window.scrollTo(0, 0);
  }

  /* ------------------------------------------------------------------ events */
  $("#ask-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const q = $("#q").value.trim();
    if (!q) return;
    const run = runByText.get(norm(q));
    const target = run ? "#/q/" + run.id : "#/ask/" + encodeURIComponent(q);
    if (location.hash === target) { lastAsk = null; route(); } else location.hash = target;
    $("#q").blur();
  });
  /* the recorded questions are offered while typing; picking one opens it at once */
  const savedExact = new Map(runs.map((r) => [r.question, r]));
  for (const r of runs) { const o = document.createElement("option"); o.value = r.question; $("#saved-questions").append(o); }
  $("#q").addEventListener("focus", (e) => e.target.select());
  $("#q").addEventListener("input", (e) => {
    const run = savedExact.get(e.target.value);
    const newest = thread[thread.length - 1];
    if (run && (!newest || newest.key !== "q/" + run.id)) location.hash = "#/q/" + run.id;
  });
  $("#thread").addEventListener("click", (e) => {
    const act = e.target.closest("[data-act]");
    if (act) {
      const name = act.dataset.act;
      if (name === "clear") thread.splice(0, thread.length - 1);
      else { const turn = thread[thread.length - 1]; turn[name] = !turn[name]; }
      renderThread();
      const again = $("#thread [data-act=" + name + "]");
      if (again) again.focus({ preventScroll: true });
      return;
    }
    const node = e.target.closest("[data-t]");
    if (!node) return;
    const turn = thread[+node.dataset.t];
    const cite = e.target.closest(".cite");
    if (cite) {
      if (cite.dataset.x != null) selectExtract(turn, +cite.dataset.x, true, cite); else select(turn, +cite.dataset.s, +cite.dataset.n, true, cite);
      return;
    }
    const ex = e.target.closest(".extract");
    if (ex) { selectExtract(turn, +ex.dataset.x, true, $(".cite", ex)); return; }
    const sent = e.target.closest(".sent");
    if (sent && turn.mode === "saved") {
      const s = turn.run.sentences[+sent.dataset.s];
      if (s.cites.length) select(turn, +sent.dataset.s, s.cites[0], true, $(".cite", sent));
      return;
    }
    const card = e.target.closest(".pcard");
    if (!card) return;
    const n = +card.dataset.n;
    if (turn.mode === "saved") {
      const cur = turn.sel.sentence;
      let sentence = null;
      if (cur != null && turn.run.sentences[cur].cites.indexOf(n) >= 0) sentence = cur;
      else { const i = turn.run.sentences.findIndex((s) => s.cites.indexOf(n) >= 0); sentence = i >= 0 ? i : null; }
      select(turn, sentence, n, true, card);
    } else {
      const i = turn.extracts.findIndex((x) => turn.passages[x.passage].n === n);
      if (i >= 0) selectExtract(turn, i, true, card); else select(turn, null, n, true, card);
    }
  });
  $("#src-lib").addEventListener("click", showLibrary);
  $("#src-close").addEventListener("click", closeSheet);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheet(); });
  /* Back closes the document sheet on a phone (it has its own history entry) */
  window.addEventListener("popstate", () => { if (sheetOpen()) hideSheet(); });
  window.addEventListener("hashchange", route);
  /* "Skip to content" moves the focus and leaves the address alone, so it never changes the view */
  $(".skip").addEventListener("click", (e) => {
    e.preventDefault();
    const main = $("#main");
    main.focus({ preventScroll: true });
    main.scrollIntoView();
  });

  /* numbers in the static parts of the page */
  for (const e of $$("[data-fill]")) {
    const v = e.dataset.fill.split(".").reduce((o, k) => (o == null ? o : o[k]), D);
    e.textContent = typeof v === "number" ? num(v) : v == null ? "" : String(v);
  }
  route();
  (window.requestIdleCallback || ((f) => setTimeout(f, 300)))(() => getIndex());
})();
