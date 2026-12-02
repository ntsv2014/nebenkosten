/* Rechenkern der Nebenkostenabrechnung Goethestraße 6.
   Läuft im Browser (window.NK) und in Node (require('./calc.js')).
   Konventionen:
   - Datumsangaben als 'JJJJ-MM-TT'. Ein Zeitraum von..bis schließt beide Tage ein.
   - Ein Zählerstand mit Datum d gilt für das Ende des Tages d.
   - Verbrauch im Zeitraum = Stand(Ende bis) − Stand(Ende des Vortags von von).
   - Fehlende Stände werden zwischen zwei Ablesungen linear interpoliert, nie extrapoliert. */
const NK = (() => {
  const DAY = 864e5;
  const dn = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d) / DAY; };
  const ds = n => new Date(n * DAY).toISOString().slice(0, 10);
  const fmtD = s => s ? s.slice(8, 10) + '.' + s.slice(5, 7) + '.' + s.slice(0, 4) : '';
  const r2 = x => Math.round((x + Number.EPSILON) * 100) / 100;
  const overlap = (a1, b1, a2, b2) => Math.max(0, Math.min(b1, b2) - Math.max(a1, a2) + 1);

  /* ---------- Zählerstände ---------- */
  function readingsOf(abl, nr, feld) {
    return abl.filter(a => a.zaehler === nr && a.status !== 'vorschlag' && a.status !== 'verworfen' && a[feld] != null)
      .map(a => ({ t: dn(a.datum) + 1, v: Number(a[feld]), a }))
      .sort((x, y) => x.t - y.t);
  }
  /* Stand zum Zeitpunkt t (Tagesgrenze). Liefert {v, art} oder null. */
  let HOCH = false;
  function valueAt(abl, nr, t, feld = 'wert') {
    const rs = readingsOf(abl, nr, feld);
    const ex = rs.find(r => r.t === t);
    if (ex) return { v: ex.v, art: ex.a.status === 'geschaetzt' ? 'geschätzt' : 'abgelesen' };
    let p = null, n = null;
    for (const r of rs) { if (r.t < t) p = r; else if (r.t > t && !n) n = r; }
    if (p && !n && HOCH && t - p.t <= 120) {
      // Zwischenstand: über den letzten Stand hinaus mit dem durchschnittlichen Tagesverbrauch des Vorjahres hochrechnen
      const q = rs.filter(r => r.t <= p.t - 300).pop();
      if (q) return { v: p.v + (p.v - q.v) / (p.t - q.t) * (t - p.t), art: 'hochgerechnet' };
    }
    if (!p || !n) return null;
    return { v: p.v + (n.v - p.v) * (t - p.t) / (n.t - p.t), art: 'interpoliert' };
  }
  /* Verbrauch eines Zählers im Zeitraum [von, bis] (Tagnummern, inklusive) */
  function consumption(abl, nr, von, bis, feld = 'wert') {
    const a = valueAt(abl, nr, von, feld), b = valueAt(abl, nr, bis + 1, feld);
    if (!a || !b) return null;
    return { v: b.v - a.v, art: a.art === 'abgelesen' && b.art === 'abgelesen' ? 'abgelesen' : (a.art === 'hochgerechnet' || b.art === 'hochgerechnet') ? 'hochgerechnet' : 'teilweise interpoliert' };
  }

  /* Zählertausch: Zähler mit ab/bis (Tauschtag D) zählen nur in ihrer Einbauzeit.
     Alter Zähler: Endstand am Ende von D, deckt Tage bis D. Neuer Zähler: Anfangsstand am Ende von D, deckt Tage ab D+1. */
  function consumptionZ(abl, z, von, bis, feld = 'wert') {
    const a = Math.max(von, z.ab ? dn(z.ab) + 1 : -Infinity), b = Math.min(bis, z.bis ? dn(z.bis) : Infinity);
    if (a > b) return { v: 0, art: 'abgelesen', leer: true };
    return consumption(abl, z.nr, a, b, feld);
  }
  /* Summe über alle Zähler einer Art (nacheinander eingebaute Zähler) */
  function consumptionKette(abl, zs, von, bis, feld = 'wert') {
    let v = 0, art = 'abgelesen', n = 0;
    for (const z of zs) { const c = consumptionZ(abl, z, von, bis, feld); if (!c) return null; if (c.leer) continue; n++; v += c.v; if (c.art !== 'abgelesen') art = c.art; }
    return n ? { v, art } : null;
  }

  /* ---------- Nutzer (Mietverhältnisse und Leerstand) im Zeitraum ---------- */
  function nutzerImZeitraum(stamm, P0, P1) {
    const out = [];
    for (const w of stamm.wohnungen) {
      const mvs = stamm.mietverhaeltnisse.filter(m => m.wohnung === w.id)
        .map(m => ({ m, a: Math.max(P0, dn(m.von)), b: Math.min(P1, m.bis ? dn(m.bis) : P1) }))
        .filter(x => x.a <= x.b).sort((x, y) => x.a - y.a);
      let cur = P0;
      const push = (m, a, b) => out.push({
        id: m ? m.id : `leer_${w.id}_${ds(a)}`, wohnung: w.id, wohnungName: w.name, flaeche: w.flaeche,
        name: m ? m.name : 'Leerstand (Vermieter)', mv: m, a, b, von: ds(a), bis: ds(b), tage: b - a + 1,
        personen: m ? (m.personen || 0) : 0, leer: !m || !!m.ohne_abrechnung, ohneAbrechnung: !!(m && m.ohne_abrechnung)
      });
      for (const x of mvs) { if (x.a > cur) push(null, cur, x.a - 1); push(x.m, x.a, x.b); cur = x.b + 1; }
      if (cur <= P1) push(null, cur, P1);
    }
    return out;
  }

  /* ---------- Vorauszahlungen ---------- */
  function vorauszahlungen(mv, a, b) {
    if (!mv) return 0;
    const plan = (mv.vorauszahlung || []).slice().sort((x, y) => x.ab.localeCompare(y.ab));
    let s = 0;
    for (let t = a; t <= b; t++) {
      const d = ds(t); let betrag = 0;
      for (const p of plan) if (p.ab <= d) betrag = p.betrag;
      const [y, m] = d.split('-').map(Number);
      s += betrag / new Date(Date.UTC(y, m, 0)).getUTCDate();
    }
    return s;
  }

  /* ---------- Heizstrom über den Zähler ---------- */
  function heizstromKosten(stamm, abl, P0, P1, warn) {
    const zs = stamm.zaehler.filter(x => x.art === 'heizstrom');
    if (!zs.length) return null;
    const preise = (stamm.strompreise || []).slice().sort((x, y) => x.ab.localeCompare(y.ab));
    const gr = [P0, ...preise.map(p => dn(p.ab)).filter(t => t > P0 && t <= P1), P1 + 1];
    let summe = 0, kwhHT = 0, kwhNT = 0; const teile = [];
    for (let i = 0; i < gr.length - 1; i++) {
      const a = gr[i], b = gr[i + 1] - 1;
      const pr = preise.filter(p => dn(p.ab) <= a).pop();
      const ht = consumptionKette(abl, zs, a, b, 'ht'), nt = consumptionKette(abl, zs, a, b, 'nt');
      if (!ht || !nt) return null;
      if (!pr) { warn.push(`Für den Heizstrom ab ${fmtD(ds(a))} ist kein Strompreis hinterlegt.`); return null; }
      const f = 1 + (pr.mwst ?? 19) / 100, tage = b - a + 1;
      const k = (ht.v * pr.ht_ct / 100 + nt.v * pr.nt_ct / 100 + (pr.grundpreis_jahr || 0) * tage / 365) * f;
      summe += k; kwhHT += ht.v; kwhNT += nt.v;
      teile.push({ von: ds(a), bis: ds(b), ht: ht.v, nt: nt.v, preis: pr, betrag: k, art: ht.art === 'abgelesen' && nt.art === 'abgelesen' ? 'abgelesen' : (ht.art === 'hochgerechnet' || nt.art === 'hochgerechnet') ? 'hochgerechnet' : 'teilweise interpoliert' });
    }
    return { betrag: summe, kwhHT, kwhNT, teile };
  }

  /* Anteil eines Belegs am Zeitraum (nach Tagen) */
  function belegAnteil(b, P0, P1) {
    const a = dn(b.von || b.datum), e = dn(b.bis || b.datum);
    const ov = overlap(P0, P1, a, e);
    return ov ? b.betrag * ov / (e - a + 1) : 0;
  }

  /* ---------- Verteilung ---------- */
  function verteile(nutzer, betrag, gewicht) {
    const g = nutzer.map(gewicht), s = g.reduce((x, y) => x + y, 0);
    return nutzer.map((n, i) => s ? betrag * g[i] / s : 0);
  }

  /* Verbrauch eines Nutzers für eine Zählerart (Summe aller Zähler seiner Wohnung) */
  function nutzerVerbrauch(stamm, abl, n, arten) {
    const zs = stamm.zaehler.filter(z => z.wohnung === n.wohnung && arten.includes(z.art) && !z.aussen);
    if (!zs.length) return { v: 0, art: 'kein Zähler', zaehler: [] };
    let v = 0, art = 'abgelesen'; const det = [];
    for (const z of zs) {
      const c = consumptionZ(abl, z, n.a, n.b);
      if (!c) return null;
      if (c.leer) continue;
      v += c.v; if (c.art !== 'abgelesen') art = c.art; det.push({ nr: z.nr, name: z.name, v: c.v });
    }
    return { v, art, zaehler: det };
  }

  /* ---------- Hauptfunktion ---------- */
  function abrechnen(stamm, ablesungen, belege, von, bis, opts = {}) {
    HOCH = !!opts.hochrechnen;
    try { return abrechnen1(stamm, ablesungen, belege, von, bis, opts); } finally { HOCH = false; }
  }
  function abrechnen1(stamm, ablesungen, belege, von, bis, opts) {
    const abl = ablesungen.liste || ablesungen, bel = (belege.liste || belege).filter(b => b.status !== 'vorschlag');
    const P0 = dn(von), P1 = dn(bis), warn = [];
    const nutzer = nutzerImZeitraum(stamm, P0, P1);
    nutzer.forEach(n => { n.posten = []; });
    const kostenarten = [];
    const flTage = n => n.flaeche * n.tage;
    const add = (ka, betrag, anteile, schl) => {
      nutzer.forEach((n, i) => n.posten.push({ kostenart: ka.id, name: ka.name, gesamt: betrag, schluessel: schl[i], betrag: anteile[i] }));
    };
    const verbrauchsAnteile = (betrag, arten, einheit, label) => {
      const vs = nutzer.map(n => nutzerVerbrauch(stamm, abl, n, arten));
      if (vs.some(v => v == null)) {
        warn.push(`${label}: Zählerstände fehlen für den Zeitraum – Verbrauchsanteil ersatzweise nach Wohnfläche verteilt.`);
        const an = verteile(nutzer, betrag, flTage);
        return { anteile: an, text: nutzer.map(n => `${fmtN(n.flaeche)} m² × ${n.tage} Tage (Ersatz)`), verbrauch: null };
      }
      const an = verteile(nutzer, betrag, (n, i) => Math.max(0, vs[i].v));
      return { anteile: an, text: vs.map(v => `${fmtN(v.v, 2)} ${einheit}${v.art !== 'abgelesen' ? ' (' + v.art + ')' : ''}`), verbrauch: vs };
    };

    for (const ka of stamm.kostenarten) {
      const zugehoerig = bel.filter(b => b.kostenart === ka.id);
      if (ka.schluessel === 'heizung') {
        const hs = heizstromKosten(stamm, abl, P0, P1, warn);
        let C, quelle;
        if (hs) { C = hs.betrag; quelle = { art: 'zaehler', ...hs }; }
        else {
          C = zugehoerig.reduce((s, b) => s + belegAnteil(b, P0, P1), 0);
          quelle = { art: 'belege', belege: zugehoerig.filter(b => belegAnteil(b, P0, P1) > 0).map(b => ({ text: b.text, von: b.von, bis: b.bis, betrag: b.betrag, anteil: belegAnteil(b, P0, P1) })) };
          if (C) warn.push('Heizstrom: Zählerstände am Anfang oder Ende des Zeitraums fehlen – Kosten anteilig nach Tagen aus den Stromrechnungen.');
        }
        if (!C) continue;
        const h = stamm.heizung || {}, tw = h.ww_temperatur ?? 60;
        const vWW = stamm.zaehler.filter(z => z.art === 'warmwasser').map(z => consumptionZ(abl, z, P0, P1));
        const qH = stamm.zaehler.filter(z => z.art === 'waerme').map(z => consumptionZ(abl, z, P0, P1));
        let anteilWW = 0, qwwKWh = null, qhKWh = null, vww = null;
        if (vWW.every(Boolean) && qH.every(Boolean)) {
          vww = vWW.reduce((s, c) => s + c.v, 0);
          qwwKWh = 2.5 * vww * (tw - 10);
          qhKWh = qH.reduce((s, c) => s + c.v, 0) * 1000;
          anteilWW = qwwKWh + qhKWh > 0 ? qwwKWh / (qwwKWh + qhKWh) : 0;
        } else warn.push('Warmwasseranteil: Zählerstände fehlen – Warmwasseranteil ersatzweise mit 30 % angesetzt.');
        if (qwwKWh == null) anteilWW = 0.3;
        const CH = C * (1 - anteilWW), CW = C * anteilWW;
        const gh = h.grundanteil_heizung ?? 0.4, gw = h.grundanteil_warmwasser ?? 0.4;
        const kaHG = { id: 'heizung_grund', name: `Heizung – Grundkosten (${Math.round(gh * 100)} % nach Fläche)` };
        const kaHV = { id: 'heizung_verbrauch', name: `Heizung – Verbrauchskosten (${Math.round((1 - gh) * 100)} % nach Wärmezähler)` };
        const kaWG = { id: 'ww_grund', name: `Warmwasser – Grundkosten (${Math.round(gw * 100)} % nach Fläche)` };
        const kaWV = { id: 'ww_verbrauch', name: `Warmwasser – Verbrauchskosten (${Math.round((1 - gw) * 100)} % nach Warmwasserzähler)` };
        add(kaHG, CH * gh, verteile(nutzer, CH * gh, flTage), nutzer.map(n => `${fmtN(n.flaeche)} m² × ${n.tage} Tage`));
        const hv = verbrauchsAnteile(CH * (1 - gh), ['waerme'], 'MWh', 'Heizung');
        add(kaHV, CH * (1 - gh), hv.anteile, hv.text);
        add(kaWG, CW * gw, verteile(nutzer, CW * gw, flTage), nutzer.map(n => `${fmtN(n.flaeche)} m² × ${n.tage} Tage`));
        const wv = verbrauchsAnteile(CW * (1 - gw), ['warmwasser'], 'm³', 'Warmwasser');
        add(kaWV, CW * (1 - gw), wv.anteile, wv.text);
        kostenarten.push({ id: ka.id, name: ka.name, betrag: C, heizung: { quelle, anteilWW, qwwKWh, qhKWh, vww, tw, CH, CW } });
        continue;
      }
      const T = zugehoerig.reduce((s, b) => s + belegAnteil(b, P0, P1), 0);
      if (!T) continue;
      const det = zugehoerig.filter(b => belegAnteil(b, P0, P1) > 0).map(b => ({ text: b.text, wohnung: b.wohnung, von: b.von, bis: b.bis, betrag: b.betrag, anteil: belegAnteil(b, P0, P1), notiz: b.notiz }));
      kostenarten.push({ id: ka.id, name: ka.name, betrag: T, belege: det });
      if (ka.schluessel === 'flaeche') {
        add(ka, T, verteile(nutzer, T, flTage), nutzer.map(n => `${fmtN(n.flaeche)} m² × ${n.tage} Tage`));
      } else if (ka.schluessel === 'personen') {
        add(ka, T, verteile(nutzer, T, n => n.personen * n.tage), nutzer.map(n => `${n.personen} Pers. × ${n.tage} Tage`));
      } else if (ka.schluessel === 'wasser') {
        // Außenzähler (Gartenwasser) zählt nicht extra: er hängt hinter dem Kaltwasserzähler von EG2,
        // das Gartenwasser steckt also schon in dessen Verbrauch.
        const v = verbrauchsAnteile(T, ['kaltwasser', 'warmwasser'], 'm³', 'Wasser');
        add(ka, T, v.anteile, v.text);
      } else if (ka.schluessel === 'einheit') {
        // je Wohnung gleich viel, innerhalb der Wohnung nach Tagen
        add(ka, T, verteile(nutzer, T, n => n.tage), nutzer.map(n => `1 von ${new Set(nutzer.map(x => x.wohnung)).size} Wohnungen × ${n.tage} Tage`));
      } else if (ka.schluessel === 'direkt') {
        const an = nutzer.map(() => 0);
        for (const b of zugehoerig) {
          const k = belegAnteil(b, P0, P1); if (!k) continue;
          const ns = nutzer.filter(n => n.wohnung === b.wohnung);
          if (!ns.length) { warn.push(`${ka.name}: Beleg „${b.text}“ ist keiner Wohnung zugeordnet.`); continue; }
          // innerhalb der Wohnung nach Tagen (nur der Teil des Belegs, der in den Zeitraum fällt)
          const bA = dn(b.von || b.datum), bE = dn(b.bis || b.datum);
          const g = ns.map(n => overlap(n.a, n.b, bA, bE)), s = g.reduce((x, y) => x + y, 0);
          ns.forEach((n, j) => { an[nutzer.indexOf(n)] += s ? k * g[j] / s : 0; });
        }
        add(ka, T, an, nutzer.map(n => `eigene Tonne ${n.wohnung}, ${n.tage} Tage`));
      }
    }
    for (const n of nutzer) {
      n.posten.forEach(p => { p.betrag = r2(p.betrag); });
      n.summe = r2(n.posten.reduce((s, p) => s + p.betrag, 0));
      n.vorauszahlung = r2(vorauszahlungen(n.mv, n.a, n.b));
      n.saldo = r2(n.summe - n.vorauszahlung); // > 0: Nachzahlung, < 0: Guthaben
      delete n.a; delete n.b;
    }
    // Plausibilität: Eichfristen
    for (const z of stamm.zaehler) if (z.eichfrist && z.eichfrist < bis && !(z.bis && z.bis < von)) warn.push(`Zähler ${z.name} (${z.nr}): Eichfrist am ${fmtD(z.eichfrist)} abgelaufen.`);
    if (HOCH) warn.unshift('Zwischenstand: Zählerstände nach der letzten Ablesung sind mit dem durchschnittlichen Verbrauch des Vorjahres bis zum Jahresende hochgerechnet; geschätzte Rechnungen sind enthalten.');
    return { von, bis, tage: P1 - P0 + 1, nutzer, kostenarten, gesamt: r2(kostenarten.reduce((s, k) => s + k.betrag, 0)), warnungen: warn };
  }

  function fmtN(x, d = 2) { return Number(x).toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d }); }

  /* Plausibilitätsprüfung eines neuen Zählerstands gegen den bisherigen Verlauf */
  function pruefeStand(stamm, ablesungen, nr, datum, wert, feld = 'wert') {
    const abl = ablesungen.liste || ablesungen, t = dn(datum) + 1;
    const rs = readingsOf(abl, nr, feld);
    const p = rs.filter(r => r.t < t).pop();
    const hinweise = [];
    if (!p) return { ok: true, hinweise: ['Erster Stand für diesen Zähler.'] };
    if (wert < p.v) hinweise.push(`Kleiner als der letzte Stand ${fmtN(p.v, 3)} vom ${fmtD(p.a.datum)}.`);
    const pp = rs.filter(r => r.t < p.t).pop();
    if (pp && wert >= p.v) {
      const rateAlt = (p.v - pp.v) / (p.t - pp.t), rateNeu = (wert - p.v) / Math.max(1, t - p.t);
      if (rateAlt > 0 && rateNeu > rateAlt * 3) hinweise.push(`Verbrauch pro Tag mehr als dreimal so hoch wie im Zeitraum davor (${fmtN(rateNeu, 3)} statt ${fmtN(rateAlt, 3)}). Einheit (kWh/MWh) oder Komma prüfen.`);
    }
    return { ok: hinweise.length === 0, hinweise, letzter: { wert: p.v, datum: p.a.datum } };
  }

  return { abrechnen, valueAt, consumption, pruefeStand, nutzerImZeitraum, dn, ds, fmtD, fmtN, r2 };
})();
if (typeof module !== 'undefined') module.exports = NK;
