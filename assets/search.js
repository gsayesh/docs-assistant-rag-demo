/* Search engine of the in-browser mode: tokenizer, Porter stemmer, glossary expansion and BM25.
   It is the first stage of the full pipeline, without the vector index, the re-ranker and the LLM.
   No DOM in this file, so the same code can be measured outside a browser. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DocsSearch = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* ---------------------------------------------------------------- Porter stemmer (1980) */
  const VOWELS = "aeiou";
  function cons(w, i) {
    const c = w[i];
    if (VOWELS.indexOf(c) >= 0) return false;
    if (c === "y") return i === 0 || !cons(w, i - 1);
    return true;
  }
  function measure(s) {
    let m = 0, prevVowel = false;
    for (let i = 0; i < s.length; i++) {
      const c = cons(s, i);
      if (c && prevVowel) m++;
      prevVowel = !c;
    }
    return m;
  }
  function hasVowel(s) {
    for (let i = 0; i < s.length; i++) if (!cons(s, i)) return true;
    return false;
  }
  function doubleCons(s) {
    const n = s.length;
    return n >= 2 && s[n - 1] === s[n - 2] && cons(s, n - 1);
  }
  function cvc(s) {
    const n = s.length;
    return n >= 3 && cons(s, n - 3) && !cons(s, n - 2) && cons(s, n - 1) && "wxy".indexOf(s[n - 1]) < 0;
  }
  const STEP2 = [["ational", "ate"], ["ization", "ize"], ["iveness", "ive"], ["fulness", "ful"], ["ousness", "ous"],
    ["tional", "tion"], ["biliti", "ble"], ["entli", "ent"], ["ousli", "ous"], ["ation", "ate"], ["alism", "al"],
    ["aliti", "al"], ["iviti", "ive"], ["enci", "ence"], ["anci", "ance"], ["izer", "ize"], ["abli", "able"],
    ["alli", "al"], ["ator", "ate"], ["eli", "e"]];
  const STEP3 = [["icate", "ic"], ["ative", ""], ["alize", "al"], ["iciti", "ic"], ["ical", "ic"], ["ful", ""], ["ness", ""]];
  const STEP4 = ["ement", "ance", "ence", "able", "ible", "ment", "ant", "ent", "ion", "ism", "ate", "iti", "ous",
    "ive", "ize", "al", "er", "ic", "ou"];
  const ends = (w, s) => w.endsWith(s);
  const cut = (w, n) => w.slice(0, w.length - n);
  const stemCache = new Map();

  function stem(word) {
    if (word.length <= 2 || /[0-9]/.test(word)) return word;
    const hit = stemCache.get(word);
    if (hit !== undefined) return hit;
    let w = word;
    // step 1a
    if (ends(w, "sses")) w = cut(w, 2);
    else if (ends(w, "ies")) w = cut(w, 2);
    else if (ends(w, "ss")) { /* keep */ }
    else if (ends(w, "s")) w = cut(w, 1);
    // step 1b
    let extra = false;
    if (ends(w, "eed")) { if (measure(cut(w, 3)) > 0) w = cut(w, 1); }
    else if (ends(w, "ed") && hasVowel(cut(w, 2))) { w = cut(w, 2); extra = true; }
    else if (ends(w, "ing") && hasVowel(cut(w, 3))) { w = cut(w, 3); extra = true; }
    if (extra) {
      if (ends(w, "at") || ends(w, "bl") || ends(w, "iz")) w += "e";
      else if (doubleCons(w) && "lsz".indexOf(w[w.length - 1]) < 0) w = cut(w, 1);
      else if (measure(w) === 1 && cvc(w)) w += "e";
    }
    // step 1c
    if (ends(w, "y") && hasVowel(cut(w, 1))) w = cut(w, 1) + "i";
    // steps 2 and 3
    for (const table of [STEP2, STEP3]) {
      for (const [suf, rep] of table) {
        if (ends(w, suf)) {
          if (measure(cut(w, suf.length)) > 0) w = cut(w, suf.length) + rep;
          break;
        }
      }
    }
    // step 4
    for (const suf of STEP4) {
      if (ends(w, suf)) {
        const base = cut(w, suf.length);
        if (measure(base) > 1 && (suf !== "ion" || ends(base, "s") || ends(base, "t"))) w = base;
        break;
      }
    }
    // step 5
    if (ends(w, "e")) {
      const base = cut(w, 1);
      const m = measure(base);
      if (m > 1 || (m === 1 && !cvc(base))) w = base;
    }
    if (measure(w) > 1 && doubleCons(w) && ends(w, "l")) w = cut(w, 1);
    stemCache.set(word, w);
    return w;
  }

  /* ---------------------------------------------------------------- engine */
  const TOKEN_RE = /[a-z0-9]+(?:[.,][0-9]+)*/g;
  const isDigit = (c) => c >= "0" && c <= "9";

  /* cfg: { stopwords, contractions, rewrites, glossary, bm25: {k1, b, heading, title, expansion},
            historical, superseded_factor, clear_at } */
  function create(cfg) {
    const stop = new Set(cfg.stopwords);
    const P = cfg.bm25;
    const historical = new RegExp(cfg.historical, "i");

    function normalize(text) {
      let t = text.toLowerCase().replace(/[\u2019\u2018]/g, "'").replace(/\u2212/g, "-").replace(/[\u2013\u2014]/g, " ");
      for (const [a, b] of cfg.contractions) t = t.split(a).join(b);
      for (const [a, b] of cfg.rewrites) t = t.split(a).join(b);
      return t;
    }
    function rawTokens(text) {
      const out = [];
      for (let tok of normalize(text).match(TOKEN_RE) || []) {
        if (isDigit(tok[0])) {
          tok = tok.replace(/,/g, "");
          if (tok.endsWith(".0")) tok = tok.slice(0, -2);
        } else {
          tok = tok.split(".")[0].split(",")[0];
        }
        if (tok) out.push(tok);
      }
      return out;
    }
    function tokenize(text) {
      const out = [];
      for (const tok of rawTokens(text)) {
        if (stop.has(tok)) continue;
        if (tok.length === 1 && !isDigit(tok)) continue;
        out.push(stem(tok));
      }
      return out;
    }

    const glossary = cfg.glossary.map((g) => g.map(tokenize).filter((t) => t.length));
    function contains(seq, sub) {
      const n = sub.length;
      for (let i = 0; i + n <= seq.length; i++) {
        let ok = true;
        for (let j = 0; j < n; j++) if (seq[i + j] !== sub[j]) { ok = false; break; }
        if (ok) return true;
      }
      return false;
    }
    /* Query terms with weights: 1 for the user's own words, less for glossary terms. */
    function queryWeights(query, expand) {
      const terms = tokenize(query);
      const weights = new Map();
      for (const t of terms) weights.set(t, 1.0);
      if (expand !== false) {
        for (const group of glossary) {
          if (group.some((phrase) => contains(terms, phrase))) {
            for (const phrase of group) for (const t of phrase) if (!weights.has(t)) weights.set(t, P.expansion);
          }
        }
      }
      return weights;
    }

    /* chunks: [{title, heading, text, superseded, doc, units: [{id, text}]}]; doc and units are only
       needed for reply() */
    function buildIndex(chunks) {
      const n = chunks.length;
      const tf = new Array(n), length = new Array(n);
      const df = new Map();
      for (let i = 0; i < n; i++) {
        const m = new Map();
        const add = (text, w) => { for (const tok of tokenize(text)) m.set(tok, (m.get(tok) || 0) + w); };
        add(chunks[i].text, 1.0);
        add(chunks[i].heading, P.heading);
        add(chunks[i].title, P.title);
        let len = 0;
        for (const [t, f] of m) { len += f; df.set(t, (df.get(t) || 0) + 1); }
        tf[i] = m;
        length[i] = len;
      }
      const avgLen = length.reduce((a, b) => a + b, 0) / Math.max(1, n);
      const idf = new Map();
      for (const [t, d] of df) idf.set(t, Math.log(1.0 + (n - d + 0.5) / (d + 0.5)));
      const maxIdf = Math.log(1.0 + (n + 0.5) / 0.5);
      const termIdf = (t) => (idf.has(t) ? idf.get(t) : maxIdf);

      function scores(weights) {
        const out = new Array(n).fill(0);
        for (const [term, w] of weights) {
          const v = idf.get(term);
          if (v === undefined) continue;
          for (let i = 0; i < n; i++) {
            const f = tf[i].get(term);
            if (f) out[i] += (w * v * f * (P.k1 + 1)) / (f + P.k1 * (1 - P.b + (P.b * length[i]) / avgLen));
          }
        }
        return out;
      }

      /* opts.expand: use the glossary (default true)
         opts.demote: rank superseded documents lower unless the question asks about the past (default true) */
      function search(query, k, opts) {
        opts = opts || {};
        const weights = queryWeights(query, opts.expand);
        const sc = scores(weights);
        const past = historical.test(query);
        const demote = opts.demote !== false && !past;
        if (demote) for (let i = 0; i < n; i++) if (chunks[i].superseded) sc[i] *= cfg.superseded_factor;
        const order = [];
        for (let i = 0; i < n; i++) if (sc[i] > 0) order.push(i);
        order.sort((a, b) => sc[b] - sc[a] || a - b);
        const hits = order.slice(0, k || 5).map((i) => ({ index: i, score: sc[i] }));
        return { hits, weights, historical: past };
      }

      /* The sentences, list items or table rows of the best passages that share most with the question.
         passages: [{heading, units: [{id, text}]}], best first. A heading that matches the question
         (a FAQ entry, a section title) speaks for the first sentence under it. */
      function extract(weights, passages, limit) {
        const overlap = (seen) => { let s = 0; for (const [t, w] of weights) if (seen.has(t)) s += w * termIdf(t); return s; };
        const cands = [];
        passages.forEach((p, rank) => {
          const head = overlap(new Set(tokenize(p.heading || "")));
          p.units.forEach((u, k) => {
            const seen = new Set(tokenize(u.text));
            const s = overlap(seen) + (k === 0 ? head : 0);
            if (s > 0) cands.push({ passage: rank, unit: u.id, text: u.text, score: s / (1 + 0.5 * rank), seen });
          });
        });
        cands.sort((a, b) => b.score - a.score || a.passage - b.passage || a.unit - b.unit);
        const out = [];
        const covered = new Set();
        for (const c of cands) {
          if (out.length >= (limit || 2)) break;
          let fresh = 0;
          for (const [t, w] of weights) if (c.seen.has(t) && !covered.has(t)) fresh += w * termIdf(t);
          if (out.length && (c.score < 0.6 * out[0].score || fresh <= 0)) continue;
          out.push({ passage: c.passage, unit: c.unit, text: c.text });
          for (const t of c.seen) covered.add(t);
        }
        return out;
      }

      /* Share of the question's own words, weighted by rarity, that chunk i contains. A word also
         counts when the chunk holds another phrase of its glossary group ("vacation" and "PTO"). */
      function coverage(query, i) {
        const terms = tokenize(query);
        const viaGlossary = new Set();
        for (const group of glossary) {
          const matched = group.filter((phrase) => contains(terms, phrase));
          if (matched.length && group.some((phrase) => phrase.every((t) => tf[i].has(t)))) {
            for (const phrase of matched) for (const t of phrase) viaGlossary.add(t);
          }
        }
        let total = 0, found = 0;
        for (const t of new Set(terms)) {
          const w = termIdf(t);
          total += w;
          if (tf[i].has(t) || viaGlossary.has(t)) found += w;
        }
        return total ? found / total : 0;
      }

      /* What the page shows for a question without a recorded answer: the best passages, and an
         extract only when the best passage covers enough of the question (cfg.clear_at). A second
         extract comes from the same document as the first, never from another one. */
      function reply(query, k) {
        const res = search(query, k || 5);
        const cov = res.hits.length ? coverage(query, res.hits[0].index) : 0;
        const clear = res.hits.length > 0 && cov >= cfg.clear_at;
        let extracts = [];
        if (clear) {
          const doc = chunks[res.hits[0].index].doc;
          const same = [];
          res.hits.slice(0, 3).forEach((h, rank) => { if (chunks[h.index].doc === doc) same.push(rank); });
          extracts = extract(res.weights, same.map((rank) => {
            const c = chunks[res.hits[rank].index];
            return { heading: c.heading, units: c.units || [] };
          }), 2).map((x) => ({ passage: same[x.passage], unit: x.unit, text: x.text }));
        }
        return { hits: res.hits, weights: res.weights, historical: res.historical, coverage: cov, clear, extracts };
      }

      return { search, extract, coverage, reply, scores, termIdf, size: n };
    }

    return { normalize, rawTokens, tokenize, stem, queryWeights, buildIndex, isHistorical: (q) => historical.test(q) };
  }

  /* Chunk text exactly as the pipeline builds it from the units of a document. */
  function chunkText(doc, unitIds) {
    const lines = [];
    let last = null;
    for (const id of unitIds) {
      const u = doc.units[id];
      if (u[1]) lines.push(u[1] + u[2]);
      else if (u[0] === last) lines[lines.length - 1] += " " + u[2];
      else lines.push(u[2]);
      last = u[0];
    }
    return lines.join("\n");
  }

  return { create, stem, chunkText };
});
