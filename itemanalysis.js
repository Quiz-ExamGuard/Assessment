/* =========================================================
   ITEM ANALYSIS
   ---------------------------------------------------------
   Mirrors the DepEd-style Item Analysis / MPS workbook:
     • per learner : score, % score, rank, upper / lower 27%
                     group, mastery interpretation
     • per item    : correct / wrong / no response, difficulty
                     index + remarks, upper & lower group
                     counts, discrimination index + remarks
     • per exam    : MPS and the mastery-level distribution
   plus extras the spreadsheet never had: distractor analysis,
   an action recommendation per item, and KR-20 reliability.

   Part 1 is a pure calculation engine (no DOM, no globals) so it
   can be unit-tested. Part 2 is the viewer and the exports.
   ========================================================= */

(function (root) {

  "use strict";

  /* ---------- thresholds (same bands as the Excel template) ---------- */

  const MASTERY_LEVELS = [
    { min: 96, label: "Mastered",                      short: "Mastered",  range: "96–100" },
    { min: 86, label: "Closely Approximating Mastery", short: "Closely Approx.", range: "86–95" },
    { min: 66, label: "Moving Toward Mastery",         short: "Moving Toward", range: "66–85" },
    { min: 35, label: "Average",                       short: "Average",   range: "35–65" },
    { min: 15, label: "Low",                           short: "Low",       range: "15–34" },
    { min: 5,  label: "Very Low",                      short: "Very Low",  range: "5–14" },
    { min: 0,  label: "Absolutely No Mastery",         short: "No Mastery", range: "0–4" }
  ];

  function masteryLevel(pct) {
    const p = Math.max(0, Math.min(100, pct));
    return MASTERY_LEVELS.find(l => p >= l.min).label;
  }

  function difficultyRemark(p) {
    if (p === null) return "";
    if (p >= 0.86) return "Very Easy";
    if (p >= 0.71) return "Easy";
    if (p >= 0.40) return "Average";
    if (p >= 0.15) return "Difficult";
    return "Very Difficult";
  }

  function discriminationRemark(d) {
    if (d === null) return "";
    if (d >= 0.40) return "Very Good Item";
    if (d >= 0.30) return "Good Item";
    if (d >= 0.20) return "Subject to Improvement";
    return "Revise/Reject";
  }

  /* One-line recommendation that combines both indices. */
  function itemAction(p, d) {
    if (d === null) return "Not enough takers";
    if (d < 0)     return "Reject — check answer key";
    if (d < 0.20)  return "Revise or reject";
    if (d < 0.30)  return "Improve";
    if (p !== null && (p >= 0.86 || p < 0.15)) return "Retain — review difficulty";
    return "Retain";
  }

  const round2 = x => Math.round(x * 100) / 100;
  const round1 = x => Math.round(x * 10) / 10;

  /* ---------- engine ---------- */

  /* results : db.results-style records
     opts.match(studentAns, keyEntry) -> bool   (the app's answerMatches)
     opts.typeOf(paperItem)           -> type   (the app's questionTypeOf)
     opts.plain(text)                 -> string (strip image markup)    */
  function computeItemAnalysis(results, opts) {

    const match  = opts.match;
    const typeOf = opts.typeOf || (q => (q && q.type) || "MULTIPLE_CHOICE");
    const plain  = opts.plain  || (t => String(t == null ? "" : t));

    /* ----- item catalogue: first-seen order, matched by question id ----- */
    const items = [];
    const itemByID = new Map();

    /* order comes from the fullest paper, so a learner who was given
       fewer items can't shuffle the numbering */
    const byLength = [...results].sort(
      (a, b) => (b.questionIDs || []).length - (a.questionIDs || []).length);

    byLength.forEach(r => {
      (r.questionIDs || []).forEach((qID, i) => {
        if (itemByID.has(qID)) return;
        const paperItem = (r.paper || [])[i] || {};
        const keyEntry  = (r.key || [])[i] || {};
        const type = typeOf(paperItem) || keyEntry.t || "MULTIPLE_CHOICE";
        const item = {
          no: items.length + 1,
          qID,
          type,
          text: plain(paperItem.text || "").replace(/\s+/g, " ").trim(),
          choices: paperItem.choices || {},
          correctKey: keyEntry.c,
          options: type === "IDENTIFICATION" ? [] :
                   type === "TRUE_FALSE"     ? ["A", "B"] : ["A", "B", "C", "D"]
        };
        itemByID.set(qID, item);
        items.push(item);
      });
    });

    /* ----- per learner responses ----- */
    const learners = results.map((r, order) => {

      const cells = items.map(item => {

        const idx = (r.questionIDs || []).indexOf(item.qID);
        if (idx === -1) return { state: "NA", pick: null };       // never given

        const ans = (r.answers || [])[idx];
        const noResp = ans === null || ans === undefined || String(ans).trim() === "";
        if (noResp) return { state: "NR", pick: null };

        const keyEntry = (r.key || [])[idx];
        const ok = match(ans, keyEntry ? { c: keyEntry.c, t: item.type } : null);
        return { state: ok ? "C" : "W", pick: ans };
      });

      const given = cells.filter(c => c.state !== "NA").length;
      const score = cells.filter(c => c.state === "C").length;

      const name =
        r.surname || r.givenName
          ? [r.surname, r.givenName, r.suffix, r.middleInitial].filter(Boolean).join(", ")
          : r.studentName;

      return {
        id: r.id, name, sex: r.sex || "", order,
        cells, given, score,
        pct: given ? Math.round(score / given * 100) : 0,
        incomplete: r.status !== "SUBMITTED"
      };
    });

    const N = learners.length;
    const k = items.length;

    /* ----- rank (unique, ties broken by list order — same trick as the
       spreadsheet's COUNTIF offset) and the upper / lower 27% groups ----- */
    const n27 = Math.round(N * 0.27);

    [...learners]
      .sort((a, b) => (b.score / (b.given || 1)) - (a.score / (a.given || 1)) || a.order - b.order)
      .forEach((l, i) => { l.rank = i + 1; });

    learners.forEach(l => {
      l.group = n27 > 0 && l.rank <= n27 ? "UG" : n27 > 0 && l.rank > N - n27 ? "LG" : "";
      l.level = masteryLevel(l.pct);
    });

    /* ----- per item ----- */
    items.forEach((item, j) => {

      const tally = pool => {
        const t = { C: 0, W: 0, NR: 0, n: 0 };
        pool.forEach(l => {
          const s = l.cells[j].state;
          if (s === "NA") return;
          t[s]++; t.n++;
        });
        return t;
      };

      const all   = tally(learners);
      const upper = tally(learners.filter(l => l.group === "UG"));
      const lower = tally(learners.filter(l => l.group === "LG"));

      item.correct = all.C;
      item.wrong   = all.W;
      item.noResp  = all.NR;
      item.takers  = all.n;
      item.upper   = upper;
      item.lower   = lower;

      item.difficulty = all.n ? round2(all.C / all.n) : null;
      item.difficultyRemark = difficultyRemark(item.difficulty);

      item.discrimination =
        upper.n && lower.n ? round2(upper.C / upper.n - lower.C / lower.n) : null;
      item.discriminationRemark = discriminationRemark(item.discrimination);

      item.action = itemAction(item.difficulty, item.discrimination);

      /* ----- distractor analysis (multiple choice / true-false only) ----- */
      item.distractors = null;
      item.flags = [];

      if (item.options.length) {

        const ds = item.options.map(opt => {
          const pickedBy = pool => pool.filter(l => l.cells[j].pick === opt).length;
          return {
            option: opt,
            isKey: opt === item.correctKey,
            total: pickedBy(learners),
            upper: pickedBy(learners.filter(l => l.group === "UG")),
            lower: pickedBy(learners.filter(l => l.group === "LG"))
          };
        });

        item.distractors = ds;

        ds.filter(d => !d.isKey).forEach(d => {
          if (all.n >= 10 && d.total / all.n < 0.05)
            item.flags.push(`Option ${d.option} is non-functional (chosen by under 5%)`);
          if (d.upper > d.lower && d.upper > 0)
            item.flags.push(`Option ${d.option} attracts more high scorers than low scorers`);
        });

        const key = ds.find(d => d.isKey);
        if (key && ds.some(d => !d.isKey && d.total > key.total) && all.n >= 10)
          item.flags.push("A wrong option was chosen more often than the key — check the key");
      }

      if (item.discrimination !== null && item.discrimination < 0)
        item.flags.push("Negative discrimination — low scorers did better than high scorers");
    });

    /* ----- exam-level summary ----- */
    const scores = learners.map(l => l.score);
    const total  = scores.reduce((a, b) => a + b, 0);
    const mean   = N ? total / N : 0;
    const variance = N ? scores.reduce((a, s) => a + (s - mean) ** 2, 0) / N : 0;
    const sd = Math.sqrt(variance);

    const levelRows = MASTERY_LEVELS.map(l => {
      const freq = learners.filter(x => x.level === l.label).length;
      return { ...l, freq, pct: N ? round2(freq / N * 100) : 0 };
    });

    /* KR-20 only makes sense when everybody sat the same items */
    let kr20 = null;
    const uniform = N > 1 && k > 1 && learners.every(l => l.given === k);
    if (uniform && variance > 0) {
      const sumPQ = items.reduce((a, it) => {
        const p = it.correct / it.takers;
        return a + p * (1 - p);
      }, 0);
      kr20 = round2((k / (k - 1)) * (1 - sumPQ / variance));
    }

    const tallyBy = (key, labels) =>
      labels.map(label => ({ label, count: items.filter(i => i[key] === label).length }));

    return {
      items, learners,
      summary: {
        takers: N, itemCount: k, n27,
        highestPossible: k,
        highest: N ? Math.max(...scores) : 0,
        lowest:  N ? Math.min(...scores) : 0,
        totalScore: total,
        mean: round2(mean),
        sd: round2(sd),
        mps: k && N ? round2(mean / k * 100) : 0,
        kr20,
        sem: kr20 !== null && kr20 <= 1 ? round2(sd * Math.sqrt(1 - kr20)) : null,
        levels: levelRows,
        difficultyCounts: tallyBy("difficultyRemark",
          ["Very Easy", "Easy", "Average", "Difficult", "Very Difficult"]),
        discriminationCounts: tallyBy("discriminationRemark",
          ["Very Good Item", "Good Item", "Subject to Improvement", "Revise/Reject"]),
        meanDifficulty: k ? round2(items.reduce((a, i) => a + (i.difficulty || 0), 0) / k) : 0
      }
    };
  }

  function reliabilityNote(kr) {
    if (kr === null) return "n/a";
    if (kr >= 0.90) return "Excellent";
    if (kr >= 0.80) return "Good";
    if (kr >= 0.70) return "Acceptable";
    if (kr >= 0.60) return "Questionable";
    return "Low";
  }

  /* Learners grouped MALE / FEMALE / UNSPECIFIED, alphabetical inside a group
     (this is the layout teachers already use in the class record). */
  function groupLearners(learners) {
    const groups = [
      { label: "MALE",        sex: "Male",   list: [] },
      { label: "FEMALE",      sex: "Female", list: [] },
      { label: "UNSPECIFIED", sex: "",       list: [] }
    ];
    learners.forEach(l => (groups.find(g => g.sex === l.sex) || groups[2]).list.push(l));
    groups.forEach(g => g.list.sort((a, b) => a.name.localeCompare(b.name)));
    return groups.filter(g => g.list.length);
  }

  /* ---------- exports: one row model feeds both CSV and Excel ---------- */

  const OPT = v => (v === null || v === undefined ? "" : v);

  function buildSheets(a, examTitle) {

    const S = a.summary;
    const k = a.items.length;

    /* ===== Sheet 1 — Item Analysis (same layout as the template) ===== */
    const main = { name: "Item Analysis", rows: [], header: [], stat: [], kinds: {}, itemCol: 4 };
    const m = main.rows;

    m.push(["ITEM ANALYSIS"]);
    m.push([examTitle]);
    m.push([`Takers: ${S.takers}   |   Items: ${S.itemCount}   |   Upper / lower group: ${S.n27} learners each (27%)`]);
    m.push([]);

    main.header.push(m.length);
    m.push(["No.", "Name of Learners", "Sex", ...a.items.map(i => i.no),
            "Score", "% Score", "Rank", "Group", "Interpretation"]);

    const sym = c => (c.state === "C" ? 1 : c.state === "NA" ? "" : 0);

    let no = 0;
    groupLearners(a.learners).forEach(g => {
      m.push(["", g.label]);
      g.list.forEach(l => {
        no++;
        m.push([no, l.name + (l.incomplete ? " (incomplete)" : ""), l.sex ? l.sex[0] : "",
                ...l.cells.map(sym), l.score, l.pct, l.rank, l.group, l.level]);
      });
    });

    m.push([]);

    /* stat rows: [section label, group label, sub label, ...item values] */
    const stat = (kind, sec, grp, sub, fn) => {
      main.stat.push(m.length);
      main.kinds[m.length] = kind;
      m.push([sec, grp, sub, ...a.items.map(fn)]);
    };

    const DL = "DIFFICULTY LEVEL", XL = "DISCRIMINATION LEVEL";
    const UG = "UPPER GROUP (27% OF THE TEST TAKERS)", LG = "LOWER GROUP (27% OF THE TEST TAKERS)";

    stat("head",    "",  "TEST ITEM NUMBER",               "",                   i => i.no);
    stat("plain",   DL,  "TOTAL # OF CORRECT RESPONSES",   "",                   i => i.correct);
    stat("plain",   DL,  "TOTAL # OF WRONG ANSWERS",       "",                   i => i.wrong);
    stat("plain",   DL,  "TOTAL # OF NO RESPONSE",         "",                   i => i.noResp);
    stat("diffidx", DL,  "DIFFICULTY INDEX",               "",                   i => OPT(i.difficulty));
    stat("remark",  DL,  "REMARKS",                        "",                   i => i.difficultyRemark);
    stat("upper",   XL,  UG,                               "CORRECT ANSWERS",    i => i.upper.C);
    stat("upper",   XL,  UG,                               "WRONG ANSWERS",      i => i.upper.W);
    stat("upper",   XL,  UG,                               "NO RESPONSE",        i => i.upper.NR);
    stat("lower",   XL,  LG,                               "CORRECT ANSWERS",    i => i.lower.C);
    stat("lower",   XL,  LG,                               "WRONG ANSWERS",      i => i.lower.W);
    stat("lower",   XL,  LG,                               "NO RESPONSE",        i => i.lower.NR);
    stat("discidx", XL,  "DISCRIMINATION INDEX",           "",                   i => OPT(i.discrimination));
    stat("remark",  XL,  "REMARKS",                        "",                   i => i.discriminationRemark);
    stat("action",  "",  "ACTION",                         "",                   i => i.action);

    /* ===== Sheet 2 — MPS ===== */
    const mps = { name: "MPS", rows: [], header: [], stat: [] };
    const p = mps.rows;

    p.push(["MEAN PERCENTAGE SCORE (MPS)"]);
    p.push([examTitle]);
    p.push([]);
    p.push(["No. of takers", S.takers]);
    p.push(["No. of test items", S.itemCount]);
    p.push(["Highest possible score", S.highestPossible]);
    p.push(["Highest score obtained", S.highest]);
    p.push(["Lowest score obtained", S.lowest]);
    p.push(["Total score", S.totalScore]);
    p.push(["Mean score", S.mean]);
    p.push(["Standard deviation", S.sd]);
    p.push(["MPS (%)", S.mps]);
    p.push(["Mean difficulty index", S.meanDifficulty]);
    p.push(["KR-20 reliability", S.kr20 === null ? "n/a" : `${S.kr20} (${reliabilityNote(S.kr20)})`]);
    p.push(["Standard error of measurement", OPT(S.sem)]);
    p.push([]);
    mps.header.push(p.length);
    p.push(["Mastery level", "Range (%)", "Frequency", "%"]);
    S.levels.forEach(l => p.push([l.label, l.range, l.freq, l.pct]));
    p.push(["TOTAL", "", S.takers, S.takers ? 100 : 0]);

    /* ===== Sheet 3 — Distractors ===== */
    const dis = { name: "Distractors", rows: [], header: [], stat: [] };
    const d = dis.rows;

    d.push(["DISTRACTOR ANALYSIS"]);
    d.push([examTitle]);
    d.push(["★ = correct answer. Counts are learners who chose each option (all / upper 27% / lower 27%)."]);
    d.push([]);
    dis.header.push(d.length);
    d.push(["Item", "Question", "Option", "Correct?", "Chosen (all)", "Upper 27%", "Lower 27%", "Flags"]);

    a.items.filter(i => i.distractors).forEach(i => {
      i.distractors.forEach((x, n) => {
        d.push([n === 0 ? i.no : "", n === 0 ? i.text.slice(0, 120) : "", x.option,
                x.isKey ? "★" : "", x.total, x.upper, x.lower,
                n === 0 ? i.flags.join("; ") : ""]);
      });
    });

    return [main, mps, dis];
  }

  function toCSV(sheets) {
    const esc = v => `"${String(v === null || v === undefined ? "" : v).replace(/"/g, '""')}"`;
    return sheets
      .map(s => s.rows.map(r => r.map(esc).join(",")).join("\n"))
      .join("\n\n");
  }

  const EXCELJS_URL = "https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js";

  const REMARK_FILL = {
    "Very Easy": "FFD1FAE5", "Easy": "FFE0F2FE", "Average": "FFFEF9C3",
    "Difficult": "FFFFEDD5", "Very Difficult": "FFFEE2E2",
    "Very Good Item": "FFBBF7D0", "Good Item": "FFD1FAE5",
    "Subject to Improvement": "FFFEF9C3", "Revise/Reject": "FFFEE2E2",
    "Mastered": "FFBBF7D0", "Closely Approximating Mastery": "FFD1FAE5",
    "Moving Toward Mastery": "FFE0F2FE", "Low": "FFFFEDD5",
    "Very Low": "FFFEE2E2", "Absolutely No Mastery": "FFFECACA"
  };


  /* The bottom block, styled like the DepEd workbook: coloured bands,
     vertical section labels and rotated remarks. */
  function styleStatBlock(ws, s, solid, box, k) {

    const first = s.itemCol, last = s.itemCol + k - 1;
    const FILL = {
      head:    { label: "FF132C47", cell: "FF132C47", font: "FFFFFFFF" },
      diffidx: { label: "FFC5E0B3", cell: "FFC5E0B3" },
      upper:   { label: "FF0070C0", cell: "FFBDD7EE", font: "FFFFFFFF" },
      lower:   { label: "FFFF0000", cell: "FFF8CBAD", font: "FFFFFFFF" },
      discidx: { label: "FFFFF2CC", cell: "FFFFF2CC" }
    };
    const idxs = s.stat;

    idxs.forEach(i => {

      const kind = s.kinds[i], r = i + 1, row = ws.getRow(r), f = FILL[kind];
      const sub = s.rows[i][2];

      for (let c = 1; c <= last; c++) row.getCell(c).border = box;

      /* label cells (B / C) */
      if (kind === "action") ws.mergeCells(r, 1, r, 3);
      else if (!sub) ws.mergeCells(r, 2, r, 3);
      const lab = row.getCell(kind === "action" ? 1 : 2);
      if (kind === "action") lab.value = "ACTION";
      lab.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      lab.font = { bold: true, size: kind === "remark" ? 14 : 11, color: { argb: (f && f.font) || "FF000000" } };
      if (f) lab.fill = solid(f.label);
      if (sub) {
        const sc = row.getCell(3);
        sc.alignment = { horizontal: "right", vertical: "middle" };
        sc.font = { size: 10, bold: sub === "NO RESPONSE" };
        if (f) sc.fill = solid(f.cell);
      }

      /* value cells */
      let longest = 0;
      for (let c = first; c <= last; c++) {
        const cell = row.getCell(c);
        if (f) cell.fill = solid(f.cell);
        if (kind === "remark" || kind === "action") {
          cell.alignment = { textRotation: 90, horizontal: "center", vertical: "bottom" };
          longest = Math.max(longest, String(cell.value || "").length);
        } else {
          cell.alignment = { horizontal: "center", vertical: "middle" };
          if (kind === "head") cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
        }
        if (kind === "diffidx" || kind === "discidx") cell.numFmt = "0.00";
      }
      if (kind === "remark" || kind === "action") row.height = Math.max(60, longest * 6.2 + 12);
      else row.height = 20;
    });

    /* merge the 3-row UPPER / LOWER group labels */
    ["upper", "lower"].forEach(kind => {
      const rows = idxs.filter(i => s.kinds[i] === kind).map(i => i + 1);
      if (rows.length === 3) ws.mergeCells(rows[0], 2, rows[2], 2);
    });

    /* merge the vertical DIFFICULTY / DISCRIMINATION LEVEL labels in column A */
    const bySec = {};
    idxs.forEach(i => { const sec = s.rows[i][0]; if (sec) (bySec[sec] = bySec[sec] || []).push(i + 1); });
    Object.entries(bySec).forEach(([sec, rows]) => {
      ws.mergeCells(rows[0], 1, rows[rows.length - 1], 1);
      const c = ws.getCell(rows[0], 1);
      c.value = sec;
      c.alignment = { textRotation: 90, horizontal: "center", vertical: "middle" };
      c.font = { bold: true, size: 12 };
      c.border = box;
    });
  }

  async function toWorkbook(ExcelJS, sheets) {

    const wb = new ExcelJS.Workbook();
    wb.creator = "EXAMGUARD";
    const solid = argb => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
    const thin  = { style: "thin", color: { argb: "FFCBD5E1" } };
    const box   = { top: thin, left: thin, bottom: thin, right: thin };

    sheets.forEach(s => {

      const ws = wb.addWorksheet(s.name, {
        views: s.name === "Item Analysis"
          ? [{ state: "frozen", xSplit: 3, ySplit: (s.header[0] || 0) + 1 }]
          : []
      });

      s.rows.forEach(r => ws.addRow(r));

      ws.pageSetup = {
        orientation: s.name === "MPS" ? "portrait" : "landscape",
        fitToPage: true, fitToWidth: 1, fitToHeight: 0,
        margins: { left: .4, right: .4, top: .5, bottom: .5, header: .3, footer: .3 }
      };

      /* title block */
      ws.getRow(1).font = { bold: true, size: 15, color: { argb: "FF132C47" } };
      if (s.rows[1]) ws.getRow(2).font = { bold: true, size: 11, color: { argb: "FF475569" } };

      /* header rows */
      s.header.forEach(i => {
        const row = ws.getRow(i + 1);
        row.eachCell(c => {
          c.fill = solid("FF132C47");
          c.font = { bold: true, color: { argb: "FFFFFFFF" } };
          c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
          c.border = box;
        });
        row.height = 22;
      });

      /* body cells: borders, remark colours, 1/0 colouring */
      s.rows.forEach((r, i) => {
        if (!r.length || s.header.includes(i)) return;
        const row = ws.getRow(i + 1);
        const isStat = s.stat.includes(i);
        const isMatrix = s.name === "Item Analysis" && !isStat && i > (s.header[0] || 0) && r.length > 2;

        r.forEach((v, c) => {
          const cell = row.getCell(c + 1);
          if (REMARK_FILL[v] && !isStat) cell.fill = solid(REMARK_FILL[v]);
          if (isMatrix && c >= s.itemCol - 1 && c < s.itemCol - 1 + (r.length - 8)) {
            if (v === 1) cell.fill = solid("FFDCFCE7");
            if (v === 0) cell.fill = solid("FFFEE2E2");
          }
          if (r.length > 1 && (isStat || i > (s.header[0] || 0))) {
            cell.border = box;
            if (c >= 2 || s.name !== "Item Analysis")
              cell.alignment = { horizontal: typeof v === "number" ? "center" : "left", wrapText: isStat };
          }
        });

        if (isStat) row.getCell(2).font = { bold: true };
        if (r.length === 2 && ["MALE", "FEMALE", "UNSPECIFIED"].includes(r[1]))
          row.getCell(2).font = { bold: true };
      });

      /* widths */
      if (s.name === "Item Analysis") {
        const k = s.rows[s.header[0]].length - 8;
        const lastItem = s.itemCol - 1 + k;
        ws.getColumn(1).width = 8;
        ws.getColumn(2).width = 34;
        ws.getColumn(3).width = 20;
        for (let r = s.header[0] + 2; r <= s.rows.length; r++) {
          const c = ws.getCell(r, 3);
          if (c.value === 'M' || c.value === 'F') c.alignment = { horizontal: 'center' };
        }
        for (let c = s.itemCol; c <= lastItem; c++) ws.getColumn(c).width = 6;
        [8, 9, 7, 7].forEach((w, n) => { ws.getColumn(lastItem + 1 + n).width = w; });
        ws.getColumn(lastItem + 5).width = 30;
        styleStatBlock(ws, s, solid, box, k);
        ws.getRow(s.stat[0]).addPageBreak();   // keep the statistics block together when printed
      } else if (s.name === "MPS") {
        ws.getColumn(1).width = 34; ws.getColumn(2).width = 22;
        ws.getColumn(3).width = 12; ws.getColumn(4).width = 10;
      } else {
        [8, 50, 9, 10, 13, 11, 11, 70].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
      }
    });

    return wb;
  }

  const api = {
    MASTERY_LEVELS, masteryLevel, difficultyRemark, discriminationRemark, itemAction,
    computeItemAnalysis, groupLearners, reliabilityNote, buildSheets, toCSV, toWorkbook
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.ItemAnalysis = api;

})(typeof window !== "undefined" ? window : globalThis);


/* =========================================================
   PART 2 — viewer (browser only)
   ========================================================= */

(function () {

  if (typeof document === "undefined") return;

  const IA = window.ItemAnalysis;

  const state = { examID: null, includeIncomplete: false, tab: "items", analysis: null };

  const esc = v => escapeHTML(v === null || v === undefined ? "" : v);

  const PILL = {
    "Very Easy": "ok", "Easy": "ok", "Average": "mid", "Difficult": "warn", "Very Difficult": "bad",
    "Very Good Item": "ok", "Good Item": "ok", "Subject to Improvement": "mid", "Revise/Reject": "bad"
  };

  const pill = text =>
    text ? `<span class="ia-pill ia-${PILL[text] || "mid"}">${esc(text)}</span>` : "";

  const num = v => (v === null || v === undefined ? "—" : v);

  function examsWithResults() {
    const map = new Map();
    db.results.forEach(r => {
      if (!map.has(r.examID)) map.set(r.examID, { id: r.examID, title: r.examTitle, n: 0 });
      map.get(r.examID).n++;
    });
    return [...map.values()];
  }

  function currentResults() {
    return db.results.filter(r =>
      r.examID === state.examID &&
      (state.includeIncomplete || r.status === "SUBMITTED"));
  }

  function analyse() {
    state.analysis = IA.computeItemAnalysis(currentResults(), {
      match: answerMatches,
      typeOf: q => questionTypeOf(q),
      plain: t => (window.plainQuestionText ? window.plainQuestionText(t) : t)
    });
  }

  /* ---------- rendering ---------- */

  function renderCards(S) {
    const card = (label, value, sub) =>
      `<div class="ia-card"><span>${label}</span><strong>${value}</strong>${sub ? `<small>${sub}</small>` : ""}</div>`;

    return `
      <div class="ia-cards">
        ${card("Takers", S.takers)}
        ${card("Test items", S.itemCount)}
        ${card("Mean score", `${S.mean} / ${S.itemCount}`, `SD ${S.sd}`)}
        ${card("MPS", `${S.mps}%`, "mean percentage score")}
        ${card("Highest / Lowest", `${S.highest} / ${S.lowest}`)}
        ${card("KR-20", S.kr20 === null ? "n/a" : S.kr20, IA.reliabilityNote(S.kr20))}
      </div>`;
  }

  function renderItems(a) {

    const S = a.summary;

    const chips = (title, list, cls) =>
      `<div class="ia-chips"><b>${title}</b>${list.map(x =>
        `<span class="ia-pill ia-${PILL[x.label] || cls}">${esc(x.label)}: ${x.count}</span>`).join("")}</div>`;

    const rows = a.items.map(i => `
      <tr>
        <td class="ia-c"><b>${i.no}</b></td>
        <td class="ia-q" title="${esc(i.text)}">${esc(i.text.slice(0, 80)) || "—"}${i.text.length > 80 ? "…" : ""}</td>
        <td class="ia-c">${i.correct}</td>
        <td class="ia-c">${i.wrong}</td>
        <td class="ia-c">${i.noResp}</td>
        <td class="ia-c"><b>${num(i.difficulty)}</b></td>
        <td>${pill(i.difficultyRemark)}</td>
        <td class="ia-c">${i.upper.C}/${i.upper.W}/${i.upper.NR}</td>
        <td class="ia-c">${i.lower.C}/${i.lower.W}/${i.lower.NR}</td>
        <td class="ia-c"><b>${num(i.discrimination)}</b></td>
        <td>${pill(i.discriminationRemark)}</td>
        <td class="ia-act">${esc(i.action)}</td>
      </tr>`).join("");

    return `
      ${chips("Difficulty", S.difficultyCounts, "mid")}
      ${chips("Discrimination", S.discriminationCounts, "mid")}
      <div class="ia-scroll">
        <table class="ia-table">
          <thead>
            <tr>
              <th rowspan="2">#</th><th rowspan="2">Question</th>
              <th colspan="3">Responses</th>
              <th colspan="2">Difficulty</th>
              <th colspan="2">Upper / Lower 27%<br><small>correct/wrong/none</small></th>
              <th colspan="2">Discrimination</th>
              <th rowspan="2">Action</th>
            </tr>
            <tr>
              <th>✓</th><th>✗</th><th>–</th>
              <th>Index</th><th>Remark</th>
              <th>Upper</th><th>Lower</th>
              <th>Index</th><th>Remark</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <p class="ia-note">
        Difficulty index = correct ÷ takers. Discrimination index = (upper correct − lower correct) ÷ group size,
        using the top and bottom ${S.n27} learner(s) (27% of ${S.takers}).
      </p>`;
  }

  function renderLearners(a) {

    const head = a.items.map(i => `<th class="ia-c">${i.no}</th>`).join("");
    let no = 0;

    const body = IA.groupLearners(a.learners).map(g => `
      <tr class="ia-grp"><td></td><td colspan="${a.items.length + 6}">${g.label}</td></tr>
      ${g.list.map(l => {
        no++;
        return `
        <tr>
          <td class="ia-c">${no}</td>
          <td class="ia-name">${esc(l.name)}${l.incomplete ? ' <em class="ia-inc">incomplete</em>' : ""}</td>
          ${l.cells.map(c =>
            `<td class="ia-c ia-m ia-m-${c.state}">${c.state === "C" ? 1 : c.state === "NA" ? "" : 0}</td>`).join("")}
          <td class="ia-c"><b>${l.score}</b></td>
          <td class="ia-c">${l.pct}</td>
          <td class="ia-c">${l.rank}</td>
          <td class="ia-c">${l.group ? `<span class="ia-g ia-g-${l.group}">${l.group}</span>` : ""}</td>
          <td>${esc(l.level)}</td>
        </tr>`;
      }).join("")}`).join("");

    return `
      <div class="ia-scroll">
        <table class="ia-table ia-matrix">
          <thead><tr>
            <th>No.</th><th>Name of Learners</th>${head}
            <th>Score</th><th>%</th><th>Rank</th><th>Grp</th><th>Interpretation</th>
          </tr></thead>
          <tbody>${body}</tbody>
        </table>
      </div>
      <p class="ia-note"><b>UG</b> = upper 27% group, <b>LG</b> = lower 27% group. Green = correct, red = wrong or unanswered.</p>`;
  }

  function renderMastery(a) {

    const S = a.summary;
    const max = Math.max(1, ...S.levels.map(l => l.freq));

    return `
      <div class="ia-scroll">
        <table class="ia-table ia-narrow">
          <thead><tr><th>Mastery level</th><th>Range (%)</th><th>Freq.</th><th>%</th><th></th></tr></thead>
          <tbody>
            ${S.levels.map(l => `
              <tr>
                <td>${esc(l.label)}</td>
                <td class="ia-c">${l.range}</td>
                <td class="ia-c"><b>${l.freq}</b></td>
                <td class="ia-c">${l.pct}</td>
                <td class="ia-barcell"><i style="width:${l.freq / max * 100}%"></i></td>
              </tr>`).join("")}
            <tr class="ia-total"><td>TOTAL</td><td></td><td class="ia-c">${S.takers}</td><td class="ia-c">${S.takers ? 100 : 0}</td><td></td></tr>
          </tbody>
        </table>
      </div>
      <div class="ia-cards ia-cards-sm">
        <div class="ia-card"><span>Highest possible</span><strong>${S.highestPossible}</strong></div>
        <div class="ia-card"><span>Total score</span><strong>${S.totalScore}</strong></div>
        <div class="ia-card"><span>MPS</span><strong>${S.mps}%</strong></div>
        <div class="ia-card"><span>Mean difficulty</span><strong>${S.meanDifficulty}</strong></div>
        <div class="ia-card"><span>Std. error of meas.</span><strong>${num(S.sem)}</strong></div>
      </div>
      <p class="ia-note">MPS = total score ÷ takers ÷ number of items × 100. KR-20 is only computed when every learner answered the same items.</p>`;
  }

  function renderDistractors(a) {

    const list = a.items.filter(i => i.distractors || i.flags.length);

    if (!list.length)
      return `<div class="empty-state">No multiple-choice or true/false items to analyse.</div>`;

    return `
      <div class="ia-scroll">
        <table class="ia-table">
          <thead><tr>
            <th>#</th><th>Question</th><th>Option</th><th>Chosen</th><th>Upper</th><th>Lower</th><th>Flags</th>
          </tr></thead>
          <tbody>
            ${list.map(i => {
              const ds = i.distractors || [];
              const span = Math.max(1, ds.length);
              return (ds.length ? ds : [null]).map((x, n) => `
                <tr class="${n === 0 ? "ia-first" : ""}">
                  ${n === 0 ? `<td class="ia-c" rowspan="${span}"><b>${i.no}</b></td>
                    <td class="ia-q" rowspan="${span}" title="${esc(i.text)}">${esc(i.text.slice(0, 70))}${i.text.length > 70 ? "…" : ""}</td>` : ""}
                  <td class="ia-c ${x && x.isKey ? "ia-key" : ""}">${x ? x.option + (x.isKey ? " ★" : "") : "—"}</td>
                  <td class="ia-c">${x ? x.total : ""}</td>
                  <td class="ia-c">${x ? x.upper : ""}</td>
                  <td class="ia-c">${x ? x.lower : ""}</td>
                  ${n === 0 ? `<td class="ia-flags" rowspan="${span}">${i.flags.map(f => `<div>⚠ ${esc(f)}</div>`).join("") || '<span class="ia-muted">None</span>'}</td>` : ""}
                </tr>`).join("");
            }).join("")}
          </tbody>
        </table>
      </div>
      <p class="ia-note">★ marks the keyed answer. Identification items have no options to analyse.</p>`;
  }

  function render() {

    const body = document.getElementById("iaBody");
    const a = state.analysis;

    if (!a.learners.length) {
      body.innerHTML = `<div class="empty-state">
        No ${state.includeIncomplete ? "" : "submitted "}attempts for this exam yet.</div>`;
      return;
    }

    const tabs = [["items", "Items"], ["learners", "Learners"], ["mastery", "MPS & Mastery"], ["distractors", "Distractors"]];

    body.innerHTML = `
      ${renderCards(a.summary)}
      <div class="ia-tabs">
        ${tabs.map(([id, label]) =>
          `<button class="${state.tab === id ? "active" : ""}" onclick="iaSetTab('${id}')">${label}</button>`).join("")}
      </div>
      ${state.tab === "items" ? renderItems(a)
        : state.tab === "learners" ? renderLearners(a)
        : state.tab === "mastery" ? renderMastery(a)
        : renderDistractors(a)}`;
  }

  function refresh() { analyse(); render(); }

  /* ---------- public handlers ---------- */

  window.openItemAnalysis = function () {

    const exams = examsWithResults();

    if (!exams.length) { showToast("There are no results to analyze yet."); return; }

    if (!exams.some(e => e.id === state.examID)) state.examID = exams[0].id;

    let overlay = document.getElementById("iaOverlay");
    if (overlay) overlay.remove();

    overlay = document.createElement("div");
    overlay.id = "iaOverlay";
    overlay.className = "ia-overlay";
    overlay.innerHTML = `
      <div class="ia-modal" role="dialog" aria-label="Item analysis">
        <div class="ia-head">
          <div>
            <span>EXAMINATION RESULTS</span>
            <h3>Item Analysis</h3>
          </div>
          <div class="ia-controls">
            <select id="iaExam" onchange="iaSetExam(this.value)">
              ${exams.map(e =>
                `<option value="${esc(e.id)}" ${e.id === state.examID ? "selected" : ""}>${esc(e.title)} (${e.n})</option>`).join("")}
            </select>
            <label class="ia-check">
              <input type="checkbox" id="iaInc" ${state.includeIncomplete ? "checked" : ""} onchange="iaSetIncomplete(this.checked)">
              Include incomplete attempts
            </label>
            <button class="secondary-btn" onclick="downloadItemAnalysisExcel()">⬇ EXCEL</button>
            <button class="secondary-btn" onclick="downloadItemAnalysisCSV()">⬇ CSV</button>
            <button class="secondary-btn" onclick="closeItemAnalysis()">✕ CLOSE</button>
          </div>
        </div>
        <div id="iaBody" class="ia-content"></div>
      </div>`;

    overlay.addEventListener("click", e => { if (e.target === overlay) closeItemAnalysis(); });
    document.body.appendChild(overlay);
    document.addEventListener("keydown", escClose);

    refresh();
  };

  function escClose(e) { if (e.key === "Escape") closeItemAnalysis(); }

  window.closeItemAnalysis = function () {
    const o = document.getElementById("iaOverlay");
    if (o) o.remove();
    document.removeEventListener("keydown", escClose);
  };

  window.iaSetTab = function (t) { state.tab = t; render(); };
  window.iaSetExam = function (id) { state.examID = id; refresh(); };
  window.iaSetIncomplete = function (v) { state.includeIncomplete = v; refresh(); };

  function examTitle() {
    const r = db.results.find(x => x.examID === state.examID);
    return r ? r.examTitle : "Exam";
  }

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const fileStem = () =>
    "EXAMGUARD_Item_Analysis_" + examTitle().replace(/[^\w]+/g, "_").replace(/^_|_$/g, "").slice(0, 40);

  window.downloadItemAnalysisCSV = function () {
    if (!state.analysis || !state.analysis.learners.length) { showToast("Nothing to export yet."); return; }
    const csv = IA.toCSV(IA.buildSheets(state.analysis, examTitle()));
    saveBlob(new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8;" }), fileStem() + ".csv");
    showToast("Item analysis downloaded.");
  };

  function loadExcelJS() {
    if (window.ExcelJS) return Promise.resolve(window.ExcelJS);
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js";
      s.onload = () => (window.ExcelJS ? resolve(window.ExcelJS) : reject(new Error("ExcelJS missing")));
      s.onerror = () => reject(new Error("Could not load ExcelJS"));
      document.head.appendChild(s);
    });
  }

  window.downloadItemAnalysisExcel = async function () {

    if (!state.analysis || !state.analysis.learners.length) { showToast("Nothing to export yet."); return; }

    showToast("Preparing Excel file…");

    try {
      const ExcelJS = await loadExcelJS();
      const wb = await IA.toWorkbook(ExcelJS, IA.buildSheets(state.analysis, examTitle()));
      const buf = await wb.xlsx.writeBuffer();
      saveBlob(new Blob([buf], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      }), fileStem() + ".xlsx");
      showToast("Item analysis downloaded.");
    } catch (err) {
      console.error(err);
      showToast("Excel export needs an internet connection — CSV downloaded instead.");
      window.downloadItemAnalysisCSV();
    }
  };

  /* old button name kept so nothing else breaks */
  window.downloadItemAnalysis = window.openItemAnalysis;

})();
