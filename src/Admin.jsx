import { useEffect, useRef, useState } from "react";
import { api, imgUrl, getLang, setLang } from "./api.js";
import { I } from "./Icons.jsx";
import { missingStrings } from "./i18n.js";
import { parseLink, buildLink, flatTree, descIds, byRelease } from "./lib/util.js";

const tg = window.Telegram?.WebApp;
const uid = () => Math.random().toString(16).slice(2, 12);
const srcFrom = (link) => ({ link, ...(parseLink(link) || {}) });
const ask = (msg) => new Promise((ok) => (tg?.showConfirm ? tg.showConfirm(msg, ok) : ok(window.confirm(msg))));
const choose = (title, message, buttons) =>
  new Promise((ok) => (tg?.showPopup ? tg.showPopup({ title, message, buttons }, ok) : ok(window.confirm(message) ? buttons[0].id : null)));

// ---------- Upload immagine (compressa nel browser, salva su Cloudflare R2) ----------
function Img({ value, url, onChange, label = "Immagine" }) {
  const [busy, setBusy] = useState(false);
  const pick = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    setBusy(true);
    try {
      const bmp = await createImageBitmap(f);
      const k = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      const { id } = await api("admin/image", { body: { dataUrl: c.toDataURL("image/jpeg", 0.82) } });
      onChange(id);
    } catch { alert("Upload non riuscito"); }
    setBusy(false);
  };
  const src = imgUrl(value) || url;
  return (
    <div className="imgup">
      {src ? <img src={src} alt="" /> : <div className="ph"><I.Image size={22} /></div>}
      <label className="btn small">{busy ? "Carico…" : label}<input type="file" accept="image/*" hidden onChange={pick} /></label>
      {value ? <button className="btn small" onClick={() => onChange("")}><I.X size={16} /></button> : null}
    </div>
  );
}

// ---------- Stagione con episodi ----------
function SeasonBlock({ s, up, delSeason, verify, tmdbId, say }) {
  const [r, setR] = useState({ a: "", b: "" });
  const eps = [...s.episodes].sort((x, y) => x.number - y.number);
  const upEp = (id, p) => up({ episodes: s.episodes.map((e) => (e.id === id ? { ...e, ...p } : e)) });
  const nextNum = () => Math.max(0, ...s.episodes.map((e) => e.number || 0)) + 1;
  const addEp = () => up({ episodes: [...s.episodes, { id: uid(), number: nextNum(), title: "", overview: "", cover: "", visible: true, source: null }] });
  const addRange = () => {
    const a = parseLink(r.a), b = parseLink(r.b);
    if (!a || !b || a.channelId !== b.channelId || b.messageId < a.messageId || b.messageId - a.messageId > 200) return alert("Link non validi");
    let n = nextNum();
    const eps2 = [];
    for (let i = a.messageId; i <= b.messageId; i++)
      eps2.push({ id: uid(), number: n++, title: "", overview: "", cover: "", visible: true, source: srcFrom(buildLink(a.channelId, i)) });
    up({ episodes: [...s.episodes, ...eps2] });
    setR({ a: "", b: "" });
  };
  // Importa titolo, descrizione e immagine degli episodi da TMDB (compila solo i campi vuoti, non tocca i link)
  const importTmdb = async () => {
    if (!tmdbId) return alert("Prima cerca la serie con il bottone TMDB e selezionala");
    try {
      const { episodes } = await api(`admin/tmdb-season?id=${tmdbId}&season=${s.number}`);
      const have = new Map(s.episodes.map((e) => [e.number, e]));
      const merged = s.episodes.map((e) => {
        const t = episodes.find((x) => x.number === e.number);
        if (!t) return e;
        return { ...e, title: e.title || t.title, overview: e.overview || t.overview, coverUrl: e.cover ? e.coverUrl : t.coverUrl || e.coverUrl };
      });
      // se la stagione è vuota crea gli episodi (senza video collegato)
      const created = s.episodes.length ? [] : episodes.filter((t) => !have.has(t.number)).map((t) => ({ id: uid(), number: t.number, title: t.title, overview: t.overview, cover: "", coverUrl: t.coverUrl, visible: true, source: null }));
      up({ episodes: [...merged, ...created] });
      say?.(`Importati ${episodes.length} episodi da TMDB`);
    } catch (e) { alert(e.data?.error || "Import TMDB non riuscito"); }
  };
  return (
    <div className="box">
      <div className="row2">
        <input className="in sm" type="number" value={s.number} onChange={(e) => up({ number: +e.target.value })} />
        <input className="in" placeholder="Nome stagione (opzionale)" value={s.name || ""} onChange={(e) => up({ name: e.target.value })} />
        <button className="btn small" onClick={delSeason}><I.Trash size={16} /></button>
      </div>
      <Img value={s.cover} label="Copertina stagione" onChange={(cover) => up({ cover })} />
      <button className="btn small" onClick={importTmdb}>Importa episodi da TMDB</button>
      {eps.map((e) => (
        <div className="ep-edit" key={e.id}>
          <div className="row2">
            <input className="in sm" type="number" value={e.number} onChange={(ev) => upEp(e.id, { number: +ev.target.value })} />
            <input className="in" placeholder="Titolo episodio" value={e.title} onChange={(ev) => upEp(e.id, { title: ev.target.value })} />
          </div>
          <textarea className="in" rows={2} placeholder="Descrizione" value={e.overview || ""} onChange={(ev) => upEp(e.id, { overview: ev.target.value })} />
          <Img value={e.cover} url={e.coverUrl} label="Immagine episodio" onChange={(cover) => upEp(e.id, { cover })} />
          <input className="in" placeholder="Link messaggio del canale" value={e.source?.link || ""} onChange={(ev) => upEp(e.id, { source: ev.target.value ? srcFrom(ev.target.value) : null })} />
          <div className="row2">
            <button className="btn small" onClick={() => verify(e.source?.link)}><I.Eye size={16} /> Verifica</button>
            <label className="chk"><input type="checkbox" checked={e.visible !== false} onChange={(ev) => upEp(e.id, { visible: ev.target.checked })} /> Visibile</label>
            <button className="btn small" onClick={() => up({ episodes: s.episodes.filter((x) => x.id !== e.id) })}><I.Trash size={16} /></button>
          </div>
        </div>
      ))}
      <button className="btn small" onClick={addEp}><I.Plus size={16} /> Episodio</button>
      <div className="row2">
        <input className="in" placeholder="Link primo episodio" value={r.a} onChange={(e) => setR({ ...r, a: e.target.value })} />
        <input className="in" placeholder="Link ultimo" value={r.b} onChange={(e) => setR({ ...r, b: e.target.value })} />
        <button className="btn small" onClick={addRange}><I.Plus size={16} /> Intervallo</button>
      </div>
    </div>
  );
}

// ---------- Form film/serie ----------
function MediaForm({ init, cats, onDone, onCancel }) {
  const [m, setM] = useState(init);
  const [res, setRes] = useState([]);
  const [msg, setMsg] = useState("");
  const set = (p) => setM((x) => ({ ...x, ...p }));
  const newSeason = () => ({ id: uid(), number: (m.seasons?.length || 0) + 1, name: "", cover: "", episodes: [] });
  const setType = (type) => set({ type, seasons: type === "series" && !m.seasons?.length ? [newSeason()] : m.seasons });
  const upSeason = (id, p) => set({ seasons: m.seasons.map((s) => (s.id === id ? { ...s, ...p } : s)) });

  const tmdb = async () => {
    try { setRes((await api("admin/tmdb?q=" + encodeURIComponent(m.title))).results); }
    catch { setMsg("TMDB non configurato (serve TMDB_API_KEY)"); }
  };
  const verify = async (link) => {
    if (!link) return setMsg("Incolla prima un link");
    const r = await api("admin/verify", { body: { link } }).catch((e) => e.data || {});
    setMsg(r.ok ? "Video inviato nella tua chat col bot: controlla che sia quello giusto" : "Errore: " + (r.error || "Errore"));
  };
  const save = async () => {
    if (!m.title.trim()) return alert("Inserisci un titolo");
    const bad = [m.source, ...(m.seasons || []).flatMap((s) => s.episodes.map((e) => e.source))].some((x) => x?.link && !x.messageId);
    if (bad) return alert("C'è un link non valido");
    if (m.player?.url && !/^https:\/\//.test(m.player.url)) return alert("L'indirizzo del player deve iniziare con https://");
    try { await api("admin/media", { body: m }); } catch (e) { return alert(e.data?.error || "Errore nel salvataggio"); }
    onDone();
  };

  return (
    <div className="page">
      <h1>{m.id ? "Modifica" : "Nuovo contenuto"}</h1>
      <div className="row2">
        <select className="in" value={m.type} onChange={(e) => setType(e.target.value)}><option value="movie">Film</option><option value="series">Serie TV</option></select>
        <input className="in sm" placeholder="Anno" value={m.year || ""} onChange={(e) => set({ year: e.target.value })} />
        <input className="in" type="date" title="Data di uscita (solo per l'ordinamento, non visibile agli utenti)" value={m.releaseDate || ""} onChange={(e) => set({ releaseDate: e.target.value, year: e.target.value ? e.target.value.slice(0, 4) : m.year })} />
      </div>
      <div className="row2">
        <input className="in" placeholder="Titolo" value={m.title} onChange={(e) => set({ title: e.target.value })} />
        <button className="btn small" onClick={tmdb}>TMDB</button>
      </div>
      {res.map((r, i) => (
        <button key={i} className="btn tmdb" onClick={() => { set({ title: r.title, year: r.year, releaseDate: r.releaseDate, tmdbId: r.tmdbId, overview: r.overview, posterUrl: r.posterUrl, backdropUrl: r.backdropUrl, type: r.type, seasons: r.type === "series" && !m.seasons?.length ? [newSeason()] : m.seasons }); setRes([]); }}>
          {r.title} ({r.year}) · {r.type === "movie" ? "Film" : "Serie"}
        </button>
      ))}
      <textarea className="in" rows={4} placeholder="Trama / descrizione" value={m.overview || ""} onChange={(e) => set({ overview: e.target.value })} />
      <Img value={m.posterImg} url={m.posterUrl} label="Poster" onChange={(posterImg) => set({ posterImg, posterUrl: posterImg ? "" : m.posterUrl })} />
      <Img value={m.backdropImg} url={m.backdropUrl} label="Sfondo (16:9)" onChange={(backdropImg) => set({ backdropImg })} />
      <div className="row2">
        <label className="chk"><input type="checkbox" checked={m.visible !== false} onChange={(e) => set({ visible: e.target.checked })} /> Visibile</label>
        <label className="chk"><input type="checkbox" checked={!!m.featured} onChange={(e) => set({ featured: e.target.checked })} /> In evidenza in Home (uno solo)</label>
        <label className="chk"><input type="checkbox" checked={!!m.soon} onChange={(e) => set({ soon: e.target.checked })} /> In arrivo (compare in Home nella sezione "In arrivo")</label>
        {m.soon && (
          <>
            <input className="in" type="date" title="Data di uscita prevista (facoltativa, visibile agli utenti)" value={m.soonDate || ""} onChange={(e) => set({ soonDate: e.target.value })} />
            <p className="hint">Data di uscita prevista, facoltativa: gli utenti la vedono. Quando colleghi un video il titolo smette da solo di essere "in arrivo".</p>
          </>
        )}
      </div>

      <h2>Categorie</h2>
      <div className="box">
        {flatTree(cats).map((c) => (
          <label key={c.id} className="chk" style={{ paddingLeft: c.depth * 18, display: "block" }}>
            <input type="checkbox" checked={m.categoryIds?.includes(c.id)} onChange={(e) => set({ categoryIds: e.target.checked ? [...(m.categoryIds || []), c.id] : m.categoryIds.filter((x) => x !== c.id) })} /> {c.emoji} {c.name}
          </label>
        ))}
      </div>

      <h2>Trailer</h2>
      <div className="box">
        <input className="in" placeholder="Link YouTube del trailer (o lascia vuoto)" defaultValue={m.trailer ? "https://youtu.be/" + m.trailer : ""} onChange={(e) => set({ trailer: ytKey(e.target.value) || undefined, trailerNone: undefined })} />
        <p className="hint">{m.trailer ? "Trailer collegato: gli utenti lo vedono nella scheda se la funzione \"Novità\" è attiva." : "Nessun trailer. Incolla un link YouTube, oppure usa \"Cerca trailer\" in Strumenti → Dati titoli."}</p>
      </div>

      {m.type === "movie" ? (
        <>
          <h2>Video</h2>
          <input className="in" placeholder="Link del messaggio (https://t.me/c/…/45)" value={m.source?.link || ""} onChange={(e) => set({ source: e.target.value ? srcFrom(e.target.value) : null })} />
          <button className="btn small" onClick={() => verify(m.source?.link)}><I.Eye size={16} /> Verifica link</button>
          <h2>Player integrato (beta)</h2>
          <div className="box">
            <input className="in" placeholder="Indirizzo del video su R2 (https://video.tuodominio.it/film.mp4)" value={m.player?.url || ""} onChange={(e) => set({ player: { mode: "off", ...(m.player || {}), url: e.target.value.trim() } })} />
            <div className="chips">
              {[["off", "Spento"], ["admin", "Solo admin (beta)"], ["all", "Tutti"]].map(([v, l]) => <button key={v} className={"chip" + ((m.player?.mode || "off") === v ? " on" : "")} onClick={() => set({ player: { url: "", ...(m.player || {}), mode: v } })}>{l}</button>)}
            </div>
            <p className="hint">Il video resta su R2: l'app lo legge e basta, non lo carica né lo copia. Il punto in cui l'utente si ferma resta solo sul suo dispositivo (e nel cloud personale di Telegram).</p>
          </div>
        </>
      ) : (
        <>
          <h2>Stagioni ed episodi</h2>
          {[...(m.seasons || [])].sort((a, b) => a.number - b.number).map((s) => (
            <SeasonBlock key={s.id} s={s} up={(p) => upSeason(s.id, p)} verify={verify} tmdbId={m.tmdbId} say={setMsg}
              delSeason={async () => (await ask("Eliminare la stagione?")) && set({ seasons: m.seasons.filter((x) => x.id !== s.id) })} />
          ))}
          <button className="btn small" onClick={() => set({ seasons: [...(m.seasons || []), newSeason()] })}><I.Plus size={16} /> Stagione</button>
        </>
      )}
      {msg && <p className="msg">{msg}</p>}
      <div className="actions sticky"><button className="btn red" onClick={save}><I.Save size={16} /> Salva</button><button className="btn" onClick={onCancel}>Annulla</button></div>
    </div>
  );
}

// ---------- Categorie ----------
function Cats({ cats, media = [], reload }) {
  const [edit, setEdit] = useState(null);
  const list = flatTree(cats);
  const save = async () => { if (!edit.name?.trim()) return alert("Nome mancante"); await api("admin/category", { body: edit }); setEdit(null); reload(); };
  const del = async (c) => {
    const mode = await choose("Elimina «" + c.name + "»", "I contenuti NON verranno cancellati.", [
      { id: "keep", type: "default", text: "Solo questa categoria" },
      { id: "cascade", type: "destructive", text: "Anche le sottocategorie" },
      { type: "cancel" },
    ]);
    if (!mode) return;
    await api(`admin/category/${c.id}?mode=${mode}`, { method: "DELETE" });
    reload();
  };
  const move = async (c, dir) => {
    const sibs = cats.filter((x) => (x.parentId || null) === (c.parentId || null)).sort((a, b) => (a.order || 0) - (b.order || 0));
    const i = sibs.findIndex((x) => x.id === c.id), j = i + dir;
    if (j < 0 || j >= sibs.length) return;
    [sibs[i], sibs[j]] = [sibs[j], sibs[i]];
    await api("admin/reorder", { body: { ids: sibs.map((x) => x.id) } });
    reload();
  };

  // titoli della categoria nell'ordine attuale: prima quelli ordinati a mano, poi per anno
  const orderedIn = (c) => {
    const o = c.mediaOrder || [], rel = byRelease("asc");
    return media.filter((m) => m.categoryIds?.includes(c.id)).sort((a, b) => {
      const x = o.indexOf(a.id), y = o.indexOf(b.id);
      return x >= 0 && y >= 0 ? x - y : x >= 0 ? -1 : y >= 0 ? 1 : rel(a, b);
    });
  };
  const moveTitle = (id, dir) => {
    const ids = orderedIn(edit).map((m) => m.id), i = ids.indexOf(id), j = i + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    setEdit({ ...edit, mediaOrder: ids });
  };

  if (edit) {
    const ban = new Set(edit.id ? descIds(cats, edit.id) : []);
    return (
      <div className="page">
        <h1>{edit.id ? "Modifica categoria" : "Nuova categoria"}</h1>
        <div className="row2">
          <input className="in sm" placeholder="😀" value={edit.emoji || ""} onChange={(e) => setEdit({ ...edit, emoji: e.target.value })} />
          <input className="in" placeholder="Nome" value={edit.name || ""} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
        </div>
        <select className="in" value={edit.parentId || ""} onChange={(e) => setEdit({ ...edit, parentId: e.target.value || null })}>
          <option value="">— Categoria principale —</option>
          {list.filter((c) => !ban.has(c.id)).map((c) => <option key={c.id} value={c.id}>{"— ".repeat(c.depth)}{c.name}</option>)}
        </select>
        <Img value={edit.cover} label="Copertina" onChange={(cover) => setEdit({ ...edit, cover })} />
        <div className="row2">
          <label className="chk"><input type="checkbox" checked={edit.visible !== false} onChange={(e) => setEdit({ ...edit, visible: e.target.checked })} /> Visibile</label>
        </div>
        {edit.id && (
          <>
            <h2 className="sub">Ordine dei titoli</h2>
            {orderedIn(edit).map((m) => (
              <div className="item" key={m.id}>
                <b>{m.title}</b> <small>{m.year}</small>
                <div className="actions">
                  <button className="btn small" onClick={() => moveTitle(m.id, -1)}><I.ArrowUp size={16} /></button>
                  <button className="btn small" onClick={() => moveTitle(m.id, 1)}><I.ArrowDown size={16} /></button>
                </div>
              </div>
            ))}
            {(edit.mediaOrder?.length > 0) && <button className="btn small" onClick={() => setEdit({ ...edit, mediaOrder: [] })}>Ripristina ordine per anno</button>}
          </>
        )}
        <div className="actions"><button className="btn red" onClick={save}><I.Save size={16} /> Salva</button><button className="btn" onClick={() => setEdit(null)}>Annulla</button></div>
      </div>
    );
  }
  return (
    <div className="page">
      <button className="btn red" onClick={() => setEdit({ name: "", emoji: "", parentId: null, visible: true, showInHome: true })}><I.Plus size={16} /> Nuova categoria</button>
      {list.map((c) => (
        <div className="item" key={c.id} style={{ marginLeft: c.depth * 16 }}>
          <b>{c.emoji} {c.name}</b>{c.visible === false && <small> (nascosta)</small>}
          <div className="actions">
            <button className="btn small" onClick={() => move(c, -1)}><I.ArrowUp size={16} /></button>
            <button className="btn small" onClick={() => move(c, 1)}><I.ArrowDown size={16} /></button>
            <button className="btn small" onClick={() => setEdit({ name: "", emoji: "", parentId: c.id, visible: true, showInHome: false })}><I.Plus size={16} /> Sub</button>
            <button className="btn small" onClick={() => setEdit(c)}><I.Pencil size={16} /></button>
            <button className="btn small" onClick={() => del(c)}><I.Trash size={16} /></button>
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------- Statistiche ----------
const when = (ts) => new Date(ts).toLocaleString("it-IT", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const who = (x) => (x.username ? "@" + x.username : x.name || "utente");

function Stats() {
  const [s, setS] = useState(null);
  useEffect(() => { api("admin/stats").then(setS); }, []);
  if (!s) return <p className="hint">Carico…</p>;
  const max = Math.max(1, ...s.days.map((d) => d.sends));
  const sub = s.subscription;
  return (
    <div>
      <div className="stat-grid">
        {[[s.users, "Utenti totali"], [s.activeToday, "Attivi oggi"], [s.active7, "Attivi 7 giorni"], [s.newToday, "Nuovi oggi"],
          [s.sendsToday, "Video inviati oggi"], [s.sends7, "Video 7 giorni"], [s.sendsTotal, "Video totali"], [`${s.openRequests} / ${s.openReports}`, "Richieste / segnalazioni aperte"]]
          .map(([n, l]) => <div className="stat" key={l}><b>{n}</b><small>{l}</small></div>)}
      </div>
      <h2 className="sub">Video inviati, ultimi 7 giorni</h2>
      <div className="bars">
        {s.days.map((d) => (
          <div key={d.d} className="bcol"><span>{d.sends}</span><i style={{ height: 6 + (d.sends / max) * 70 }} /><small>{d.d.slice(8)}/{d.d.slice(5, 7)}</small></div>
        ))}
      </div>
      <h2 className="sub">Più guardati</h2>
      {s.top.map((t, i) => <div className="item" key={t.id}><b>{i + 1}. {t.title}</b> <small>{t.sends} invii</small></div>)}
      <h2 className="sub">Iscrizione obbligatoria</h2>
      <div className="box">
        {sub.state === "off" && "Non attiva. Imposta REQUIRED_CHANNEL tra le variabili di Cloudflare per attivarla."}
        {sub.state === "ok" && `Attiva su ${sub.channel}. Il controllo funziona.`}
        {sub.state === "error" && `Controllo non funzionante: ${sub.detail}. Aggiungi il bot come amministratore del canale ${sub.channel}.`}
      </div>
    </div>
  );
}

// ---------- Testi non tradotti (versione inglese) ----------
// Mostra i testi italiani che l'app ha incontrato mentre la guardavi in inglese e che non hanno ancora una traduzione.
// Azzera la mia scelta lingua e ricarica l'app come al primo avvio (per testare la Home). Gli altri utenti non vengono toccati.
function ResetMyLang({ say }) {
  const reset = async () => {
    if (!(await ask("Azzerare la tua scelta della lingua? L'app si ricarica."))) return;
    try { await api("lang", { body: { reset: true } }); } catch { return say("Errore"); }
    try {
      sessionStorage.removeItem("mv_adminlang");
      localStorage.removeItem("mv_splash"); // così lo splash riparte dal logo neutrale
    } catch {}
    location.reload();
  };
  return (
    <>
      <button className="btn" onClick={reset}>Reset della mia lingua</button>
      <p className="hint">Solo il tuo profilo. La scelta ricompare se la versione inglese è attiva per admin o per tutti.</p>
    </>
  );
}

function Missing() {
  const [list, setList] = useState(missingStrings());
  if (!list.length && !document.documentElement.dataset.lang) return null;
  return (
    <div className="box">
      <b>Testi non tradotti</b>
      <p className="hint">Passa al catalogo inglese, naviga l'app, poi tocca Aggiorna: qui compaiono i testi ancora in italiano. Mandameli e li aggiungo a src/i18n.js.</p>
      <button className="btn small" onClick={() => setList(missingStrings())}>Aggiorna ({list.length})</button>
      {list.length > 0 && <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, marginTop: 8, userSelect: "all" }}>{list.join("\n")}</pre>}
    </div>
  );
}

// ---------- Limiti Cloudflare R2 ----------
function Credits({ say }) {
  const [d, setD] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => api("admin/meter").then(setD).catch(() => say("Non riesco a caricare i dati R2"));
  useEffect(() => { load(); }, []);
  if (!d) return <p className="hint">Carico…</p>;
  const rescan = async () => {
    setBusy(true);
    try { await api("admin/meter", { body: {} }); say("Spazio ricalcolato"); load(); }
    catch { say("Ricalcolo non riuscito"); }
    setBusy(false);
  };
  const fmt = (n) => Math.round(n).toLocaleString("it-IT");
  const gb = (d.storage?.bytes || 0) / 1073741824;
  const rows = [
    ["Spazio occupato", gb, d.limits.gb, gb.toFixed(2) + " GB", d.limits.gb + " GB"],
    ["Scritture (Class A) questo mese", d.month.a, d.limits.a, fmt(d.month.a), fmt(d.limits.a)],
    ["Letture (Class B) questo mese", d.month.b, d.limits.b, fmt(d.month.b), fmt(d.limits.b)],
  ];
  const last = d.days.slice(-14);
  const max = Math.max(1, ...last.map((x) => x.a + x.b));
  return (
    <div>
      {rows.map(([l, v, m, vs, ms]) => {
        const p = Math.min(100, (v / m) * 100);
        return (
          <div className="item" key={l}>
            <b>{l}: {vs} / {ms} ({p.toFixed(p < 10 ? 1 : 0)}%)</b>
            <div style={{ background: "#2a2a2a", borderRadius: 6, height: 8, marginTop: 6 }}>
              <div style={{ width: p + "%", height: 8, borderRadius: 6, background: p >= 95 ? "#e23636" : p >= 80 ? "#f0a500" : "#3aa655" }} />
            </div>
          </div>
        );
      })}
      <div className="box">
        Ricevi un messaggio Telegram quando una voce arriva all'{d.warnAt[0]}% e al {d.warnAt[1]}% del limite gratuito (una volta al mese per soglia).
        <button className="btn" disabled={busy} onClick={rescan}>{busy ? "Calcolo…" : "Ricalcola spazio"}</button>
        {d.storage && <small> Ultimo calcolo: {new Date(d.storage.at).toLocaleString("it-IT")} · {fmt(d.storage.objects)} file</small>}
      </div>
      <h2 className="sub">Operazioni al giorno (scritture + letture), questo mese</h2>
      <div className="bars">
        {last.map((x) => (
          <div key={x.d} className="bcol"><span>{fmt(x.a + x.b)}</span><i style={{ height: 6 + ((x.a + x.b) / max) * 70 }} /><small>{x.d.slice(8)}/{x.d.slice(5, 7)}</small></div>
        ))}
      </div>
      {[...d.days].reverse().map((x) => (
        <div className="item" key={x.d}>
          <b>{x.d.slice(8)}/{x.d.slice(5, 7)} · {fmt(x.a + x.b)} operazioni</b>
          <small> scritture {fmt(x.a)} · letture {fmt(x.b)} · richieste {fmt(x.req)} · {x.opens} aperture</small>
        </div>
      ))}
      <p className="hint">Sono conteggi stimati dal backend (il banda in uscita da R2 è gratuita). Il conteggio parte dal deploy di questa versione e si azzera ogni mese. Per i numeri ufficiali: dashboard Cloudflare → R2 → il tuo bucket → Metrics. Limiti modificabili con le variabili R2_LIMIT_GB, R2_LIMIT_A, R2_LIMIT_B (utile se passi al piano a pagamento).</p>
    </div>
  );
}

// ---------- Richieste e segnalazioni ----------
function Inbox({ kind }) {
  const [d, setD] = useState(null);
  const load = () => api("admin/inbox").then(setD);
  useEffect(() => { load(); }, []);
  if (!d) return <p className="hint">Carico…</p>;
  const list = [...(kind === "report" ? d.reports : d.requests)].sort((a, b) => (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1) || b.createdAt - a.createdAt);
  const toggleDone = async (it) => { await api("admin/inbox/status", { body: { kind, id: it.id, status: it.status === "done" ? "open" : "done" } }); load(); };
  const del = async (it) => { if (await ask("Eliminare?")) { await api(`admin/inbox/${kind}/${it.id}`, { method: "DELETE" }); load(); } };
  return (
    <>
      {list.map((it) => (
        <div className={"item" + (it.status === "done" ? " done" : "")} key={it.id}>
          {kind === "request"
            ? <b>{it.text}</b>
            : <><b>{it.title}{it.episodeLabel ? ` · ${it.episodeLabel}` : ""}</b><div className="hint">{d.reasons[it.reason]}{it.note ? ` — ${it.note}` : ""}</div></>}
          <small>{who(it)} · {when(it.createdAt)}</small>
          <div className="actions">
            <button className="btn small" onClick={() => toggleDone(it)}><I.Check size={16} /> {it.status === "done" ? "Riapri" : kind === "report" ? "Risolto" : "Aggiunto"}</button>
            <button className="btn small" onClick={() => del(it)}><I.Trash size={16} /></button>
          </div>
        </div>
      ))}
    </>
  );
}

// ---------- Controllo link rotti ----------
function LinkCheck() {
  const [st, setSt] = useState(null); // { done, total, broken, running }
  const run = async () => {
    let from = 0, total = 1, broken = [];
    setSt({ done: 0, total: 0, broken: [], running: true });
    try {
      while (from < total) {
        const r = await api("admin/check-links", { body: { from, count: 4 } });
        total = r.total; from = r.next; broken = [...broken, ...r.broken];
        setSt({ done: Math.min(from, total), total, broken, running: from < total });
      }
    } catch (e) { alert(e.data?.error || "Controllo interrotto"); }
    setSt((x) => x && { ...x, running: false });
  };
  return (
    <>
      <button className="btn small" disabled={st?.running} onClick={run}>{st?.running ? `Controllo ${st.done}/${st.total}…` : "Controlla link rotti"}</button>
      {st && !st.running && <p className="hint">{st.broken.length ? `${st.broken.length} link da sistemare su ${st.total}` : `Tutti i ${st.total} link funzionano ✅`}</p>}
      {st?.broken.map((b, i) => <div className="item" key={i}><b>⚠️ {b.label}</b><small>{b.error} · <a href={b.link} target="_blank" rel="noreferrer">post</a></small></div>)}
    </>
  );
}

// ---------- Importa lista timeline (titoli in inglese) ----------
function ImportList({ media, onApply, hint = "Incolla un titolo per riga, nell'ordine cronologico.", applyLabel = "Applica ordine" }) {
  const [text, setText] = useState("");
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState("");
  const [tmdbOn, setTmdbOn] = useState(true);
  const [merged, setMerged] = useState(0);
  // Pulisce ogni riga: toglie numerazione, note tra parentesi e dopo il trattino lungo; l'anno (2008) resta come aiuto
  const clean = (line) => {
    let l = line.trim().replace(/^\d+[.)]\s+/, "").replace(/^[-•*]\s+/, "");
    l = l.replace(/\)\s+[–—]\s+.*$/, ")");
    let year = 0;
    for (;;) {
      const m = l.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
      if (!m) break;
      if (/^\d{4}$/.test(m[2].trim())) year = year || +m[2];
      l = m[1];
    }
    return { q: l.replace(/\s+[–—]\s+.*$/, "").trim(), year };
  };
  const parse = (t) => {
    const seen = new Set(), out = [];
    let lines = 0;
    for (const raw of t.split("\n")) {
      if (!raw.trim()) continue;
      lines++;
      const it = clean(raw);
      if (!it.q) continue;
      const k = it.q.toLowerCase();
      if (!seen.has(k)) { seen.add(k); out.push(it); }
    }
    return { out, merged: lines - out.length };
  };
  const run = async () => {
    const { out: items, merged } = parse(text);
    if (!items.length) return;
    setMerged(merged);
    setRows(null);
    const all = [];
    try {
      for (let i = 0; i < items.length; i += 8) {
        setBusy(`Analizzo ${Math.min(i + 8, items.length)} / ${items.length}…`);
        const r = await api("admin/timeline-match", { body: { items: items.slice(i, i + 8) } });
        setTmdbOn(r.tmdbOn);
        all.push(...r.results);
      }
      setRows(all);
    } catch { alert("Analisi non riuscita, riprova"); }
    setBusy("");
  };
  const setId = (i, id) => setRows(rows.map((r, k) => (k === i ? { ...r, id: id || null, how: id ? "manuale" : null } : r)));
  const by = Object.fromEntries(media.map((m) => [m.id, m]));
  const sorted = [...media].sort((a, b) => a.title.localeCompare(b.title));
  const label = (r) => `${r.tmdb?.title || r.q}${r.year || r.tmdb?.year ? ` (${r.year || r.tmdb.year})` : ""}`;
  const missing = rows ? rows.filter((r) => !r.id) : [];
  const ok = rows ? rows.filter((r) => r.id) : [];
  const listed = [...new Set(ok.map((r) => r.id))];
  return (
    <div className="box">
      <b>Importa lista (titoli in inglese)</b>
      <p className="hint">{hint} L'anno tra parentesi è facoltativo, es. Iron Man (2008).</p>
      <textarea className="in" rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder={"Captain America: The First Avenger\nCaptain Marvel\nIron Man"} />
      <button className="btn red small" disabled={!!busy || !text.trim()} onClick={run}>{busy || "Analizza"}</button>
      {rows && (
        <>
          <p className="hint">Abbinati {ok.length} su {rows.length}.{merged > 0 && ` ${merged} righe unite perché ripetute (una serie spezzata resta al punto della prima apparizione).`}{!tmdbOn && " TMDB non configurato: abbino solo i titoli identici."}</p>
          {missing.length > 0 && (
            <>
              <b>Da aggiungere ({missing.length})</b>
              {rows.map((r, i) => !r.id && (
                <div className="item" key={i}>
                  <b>{label(r)}</b>{r.tmdb?.it && r.tmdb.it !== r.tmdb.title && <small> · {r.tmdb.it}</small>}
                  <select className="in" value="" onChange={(e) => setId(i, e.target.value)}>
                    <option value="">Collega a un titolo già presente…</option>
                    {sorted.map((m) => <option key={m.id} value={m.id}>{m.title}{m.year ? ` (${m.year})` : ""}</option>)}
                  </select>
                </div>
              ))}
              <textarea className="in" rows={Math.min(8, missing.length + 1)} readOnly value={missing.map(label).join("\n")} onFocus={(e) => e.target.select()} />
            </>
          )}
          {ok.length > 0 && (
            <details>
              <summary>Abbinati ({ok.length})</summary>
              {rows.map((r, i) => r.id && by[r.id] && (
                <div className="item" key={i}>
                  <b>{r.q}</b> <small>→ {by[r.id].title} · {r.how}</small>
                  <div className="actions"><button className="btn small" onClick={() => setId(i, null)}><I.X size={16} /> Scollega</button></div>
                </div>
              ))}
            </details>
          )}
          <button className="btn red" disabled={!listed.length} onClick={() => onApply(listed)}><I.Check size={16} /> {applyLabel} ({listed.length} titoli)</button>
          {missing.length > 0 && <p className="hint">I mancanti restano fuori dall'ordine: aggiungili al catalogo e rilancia l'import.</p>}
        </>
      )}
    </div>
  );
}

// ---------- Esporta / importa la timeline (per passare da un catalogo all'altro: IT ⇄ EN) ----------
// Ogni voce porta l'id TMDB (uguale nei due cataloghi), titolo e anno come ripiego, il numero stagione se è una stagione singola
// e il flag "escluso". All'importazione si riabbina al catalogo della lingua scelta in quel momento.
const TL_TAG = "MVT1:";
const tlB64 = (str) => { let x = ""; new TextEncoder().encode(str).forEach((c) => { x += String.fromCharCode(c); }); return btoa(x); };
const tlUnB64 = (str) => new TextDecoder().decode(Uint8Array.from(atob(str), (c) => c.charCodeAt(0)));

function TimelineCode({ media, ids, out, onApply, say }) {
  const by = Object.fromEntries(media.map((m) => [m.id, m]));
  const [txt, setTxt] = useState("");
  const [rows, setRows] = useState(null);
  const [links, setLinks] = useState({});
  const [err, setErr] = useState("");
  const outRef = useRef(null);

  const items = ids.map((k) => {
    const [mid, sid] = k.split("~"), m = by[mid], s = sid ? m?.seasons?.find((x) => x.id === sid) : null;
    if (!m || (sid && !s)) return null;
    return { i: m.tmdbId || undefined, t: m.title, y: m.year || undefined, k: m.type === "series" ? "s" : "m", n: s ? s.number : undefined, o: out.includes(k) ? 1 : undefined };
  }).filter(Boolean);
  const code = TL_TAG + tlB64(JSON.stringify({ v: 1, a: items }));
  const copy = async () => {
    let ok = false;
    try { await navigator.clipboard.writeText(code); ok = true; } catch {}
    if (!ok) { try { outRef.current?.select(); ok = document.execCommand("copy"); } catch {} }
    say(ok ? "Codice copiato" : "Copia non riuscita: tieni premuto sul codice e copialo a mano");
  };

  const kindOf = (m) => (m.type === "series" ? "s" : "m");
  const analyze = () => {
    setErr(""); setLinks({});
    let data;
    try {
      const t = txt.trim(), i = t.indexOf(TL_TAG);
      if (i < 0) throw 0;
      data = JSON.parse(tlUnB64(t.slice(i + TL_TAG.length).replace(/[^A-Za-z0-9+/=]/g, "")));
    } catch { setRows(null); return setErr("Codice non valido: incolla il codice esportato dalla timeline."); }
    if (data?.v !== 1 || !Array.isArray(data.a)) { setRows(null); return setErr("Codice non valido: incolla il codice esportato dalla timeline."); }
    const byTmdb = new Map(), byTitle = new Map();
    for (const m of media) {
      if (m.tmdbId) byTmdb.set(kindOf(m) + m.tmdbId, m);
      byTitle.set(kindOf(m) + "|" + nz(m.title) + "|" + (m.year || ""), m);
      if (!byTitle.has(kindOf(m) + "|" + nz(m.title))) byTitle.set(kindOf(m) + "|" + nz(m.title), m);
    }
    setRows(data.a.map((it) => ({
      it,
      m: (it.i && byTmdb.get(it.k + it.i)) || byTitle.get(it.k + "|" + nz(it.t) + "|" + (it.y || "")) || byTitle.get(it.k + "|" + nz(it.t)) || null,
    })));
  };
  // chiave finale della voce nel catalogo attuale (titolo intero oppure "mediaId~seasonId")
  const keyOf = (r, i) => {
    const m = by[links[i]] || r.m;
    if (!m) return null;
    if (r.it.n == null) return m.id;
    const s = (m.seasons || []).find((x) => x.number === r.it.n);
    return s ? `${m.id}~${s.id}` : null;
  };
  const keys = rows ? rows.map(keyOf) : [];
  const okN = keys.filter(Boolean).length;
  const missing = rows ? rows.map((r, i) => ({ r, i })).filter(({ i }) => !keys[i]) : [];
  const sorted = [...media].sort((a, b) => a.title.localeCompare(b.title));
  const label = (it) => `${it.t}${it.y ? ` (${it.y})` : ""}${it.n != null ? ` · stagione ${it.n}` : ""}`;
  const apply = () => {
    const seen = new Set(), list = [], outKeys = [];
    rows.forEach((r, i) => { const k = keys[i]; if (!k || seen.has(k)) return; seen.add(k); list.push(k); if (r.it.o) outKeys.push(k); });
    onApply(list, outKeys);
  };
  return (
    <div className="box">
      <b>Esporta timeline</b>
      <p className="hint">Copia questo codice, cambia catalogo (Profilo → Lingua), apri Timeline e incollalo in "Importa codice": le voci si ricollegano da sole al catalogo di quella lingua, nello stesso ordine, comprese le stagioni singole e le voci escluse.</p>
      <textarea ref={outRef} className="in" rows={3} readOnly value={code} onFocus={(e) => e.target.select()} />
      <button className="btn red small" disabled={!items.length} onClick={copy}>Copia codice ({items.length} voci)</button>
      <b style={{ marginTop: 14, display: "block" }}>Importa codice</b>
      <textarea className="in" rows={3} value={txt} onChange={(e) => { setTxt(e.target.value); setRows(null); setErr(""); }} placeholder="Incolla qui il codice" />
      <button className="btn small" disabled={txt.trim().length < 6} onClick={analyze}>Analizza</button>
      {err && <p className="hint">{err}</p>}
      {rows && (
        <>
          <p className="hint">Abbinate {okN} voci su {rows.length}.</p>
          {missing.length > 0 && (
            <>
              <b>Non trovate ({missing.length})</b>
              {missing.map(({ r, i }) => (
                <div className="item" key={i}>
                  <b>{label(r.it)}</b>
                  <select className="in" value="" onChange={(e) => setLinks({ ...links, [i]: e.target.value })}>
                    <option value="">Collega a un titolo già presente…</option>
                    {sorted.map((m) => <option key={m.id} value={m.id}>{m.title}{m.year ? ` (${m.year})` : ""}</option>)}
                  </select>
                  {r.m && r.it.n != null && <small>La serie c'è, ma non ha la stagione {r.it.n}.</small>}
                </div>
              ))}
              <p className="hint">Le voci non trovate restano fuori dall'ordine: aggiungile al catalogo e rilancia l'import, oppure collegale a mano qui sopra.</p>
            </>
          )}
          <button className="btn red" disabled={!okN} onClick={apply}><I.Check size={16} /> Applica ordine ({okN} voci)</button>
        </>
      )}
    </div>
  );
}

// ---------- Ordine cronologico ----------
// Una voce è un titolo intero ("mediaId") oppure una singola stagione di una serie ("mediaId~seasonId")
function Timeline({ media, timeline = [], out: outInit = [], q = "", say, onDone }) {
  const rel = byRelease("asc");
  const by = Object.fromEntries(media.map((m) => [m.id, m]));
  const mOf = (k) => by[k.split("~")[0]];
  const sOf = (k) => { const sid = k.split("~")[1]; return sid ? mOf(k)?.seasons?.find((x) => x.id === sid) : null; };
  const valid = (k) => !!mOf(k) && (!k.includes("~") || !!sOf(k));
  const pos = (k) => { const i = timeline.indexOf(k); return i < 0 ? Infinity : i; };
  const [ids, setIds] = useState(() => [...media.map((m) => m.id), ...timeline.filter((k) => k.includes("~") && valid(k))].sort((a, b) => (pos(a) === pos(b) ? rel(mOf(a), mOf(b)) : pos(a) - pos(b))));
  const [dirty, setDirty] = useState(false);
  const [imp, setImp] = useState(false);
  const [codeOpen, setCodeOpen] = useState(false);
  const [pickM, setPickM] = useState("");
  const [pickS, setPickS] = useState("");
  const applyList = (listed) => { const set = new Set(listed); setIds([...listed, ...ids.filter((x) => !set.has(x))]); setDirty(true); setImp(false); say("Ordine applicato: premi Salva ordine"); };
  const [out, setOut] = useState(outInit);
  const applyCode = (keys, outKeys) => {
    const set = new Set(keys);
    setIds([...keys, ...ids.filter((x) => !set.has(x))]);
    setOut([...out.filter((x) => !set.has(x)), ...outKeys]);
    setDirty(true); setCodeOpen(false);
    say("Timeline importata: controlla e premi Salva ordine");
  };
  const toggleOut = (id) => { setOut(out.includes(id) ? out.filter((x) => x !== id) : [...out, id]); setDirty(true); };
  const move = (i, j) => {
    if (j < 0 || j >= ids.length || i === j) return;
    const a = [...ids]; const [x] = a.splice(i, 1); a.splice(j, 0, x);
    setIds(a); setDirty(true);
  };
  // aggiunge la stagione scelta subito dopo il titolo intero della serie
  const addSeason = () => {
    const key = `${pickM}~${pickS}`;
    if (!pickM || !pickS) return;
    if (ids.includes(key)) return say("Questa stagione è già in timeline");
    const a = [...ids], at = a.indexOf(pickM);
    let j = at < 0 ? a.length : at + 1;
    while (j < a.length && a[j].startsWith(pickM + "~")) j++; // dopo le altre stagioni già inserite
    a.splice(j, 0, key);
    setIds(a); setDirty(true); setPickS("");
    say("Stagione aggiunta: spostala nel punto giusto e premi Salva ordine");
  };
  const delSeason = (key) => { setIds(ids.filter((x) => x !== key)); setOut(out.filter((x) => x !== key)); setDirty(true); };
  const series = [...media].filter((m) => m.type === "series" && (m.seasons || []).length).sort((a, b) => a.title.localeCompare(b.title));
  const pickSeasons = [...(by[pickM]?.seasons || [])].sort((a, b) => a.number - b.number);
  const save = async () => { try { await api("admin/timeline", { body: { ids: ids.filter(valid), out: out.filter(valid) } }); setDirty(false); say("Ordine cronologico salvato"); onDone?.(); } catch { alert("Salvataggio non riuscito"); } };
  return (
    <>
      <p className="hint">Ordine cronologico (storia) della TIMELINE MARVEL: frecce, oppure scrivi la posizione e premi invio. Con "Escludi" una voce sparisce dalla timeline (sia cronologica sia di uscita). Per una serie puoi anche inserire una <b>singola stagione</b> in un punto preciso (es. Daredevil stagione 2): aggiungila qui sotto, poi escludi il titolo intero se non lo vuoi. Poi salva.</p>
      <button className="btn red small" disabled={!dirty} onClick={save}>Salva ordine</button>
      <button className="btn small" style={{ marginLeft: 8 }} onClick={() => setImp(!imp)}><I.Plus size={16} /> Importa lista</button>
      <button className="btn small" style={{ marginLeft: 8 }} onClick={() => setCodeOpen(!codeOpen)}>⇅ Esporta / importa timeline</button>
      {imp && <ImportList media={media} onApply={applyList} />}
      {codeOpen && <TimelineCode media={media} ids={ids} out={out} onApply={applyCode} say={say} />}
      <div className="box">
        <b>Aggiungi una stagione</b>
        <select className="in" value={pickM} onChange={(e) => { setPickM(e.target.value); setPickS(""); }}>
          <option value="">Scegli la serie…</option>
          {series.map((m) => <option key={m.id} value={m.id}>{m.title}{m.year ? ` (${m.year})` : ""}</option>)}
        </select>
        {pickM && (
          <select className="in" value={pickS} onChange={(e) => setPickS(e.target.value)}>
            <option value="">Scegli la stagione…</option>
            {pickSeasons.map((x) => <option key={x.id} value={x.id}>{x.name || `Stagione ${x.number}`}{ids.includes(`${pickM}~${x.id}`) ? " (già inserita)" : ""}</option>)}
          </select>
        )}
        <button className="btn small" disabled={!pickM || !pickS} onClick={addSeason}><I.Plus size={16} /> Aggiungi alla timeline</button>
      </div>
      {ids.map((id, i) => mOf(id) && matchQ(mOf(id), q) && (
        <div className="item" key={id} style={out.includes(id) ? { opacity: 0.45 } : undefined}>
          <input className="in sm" type="number" min="1" max={ids.length} defaultValue={i + 1} key={i + ":" + id} title="Posizione"
            onKeyDown={(e) => e.key === "Enter" && move(i, Math.min(ids.length, Math.max(1, +e.target.value || 1)) - 1)} />
          <b>{mOf(id).title}{sOf(id) ? ` · ${sOf(id).name || `Stagione ${sOf(id).number}`}` : ""}</b> <small>{mOf(id).year}</small>
          <div className="actions">
            <button className="btn small" onClick={() => toggleOut(id)}>{out.includes(id) ? "Includi" : "Escludi"}</button>
            <button className="btn small" onClick={() => move(i, i - 1)}><I.ArrowUp size={16} /></button>
            <button className="btn small" onClick={() => move(i, i + 1)}><I.ArrowDown size={16} /></button>
            {sOf(id) && <button className="btn small" onClick={() => delSeason(id)}><I.Trash size={16} /></button>}
          </div>
        </div>
      ))}
    </>
  );
}

// ---------- Durate dei titoli (servono per le "ore viste") ----------
function Runtimes({ media, say, onDone }) {
  const [busy, setBusy] = useState("");
  const todo = media.filter((m) => !m.runtime);
  const run = async () => {
    const found = {};
    const flush = async () => { if (Object.keys(found).length) { await api("admin/runtimes", { body: { runtimes: { ...found } } }); Object.keys(found).forEach((k) => delete found[k]); } };
    let ok = 0;
    for (let i = 0; i < todo.length; i++) {
      const m = todo[i];
      setBusy(`TMDB ${i + 1}/${todo.length}…`);
      try {
        const qs = new URLSearchParams({ type: m.type, q: m.title, year: String(m.year || "").slice(0, 4) });
        if (m.tmdbId) qs.set("id", m.tmdbId);
        found[m.id] = (await api(`admin/tmdb-runtime?${qs}`)).minutes; ok++;
        if (Object.keys(found).length >= 10) await flush();
      } catch {}
    }
    try { await flush(); } catch {}
    setBusy("");
    say(`Durate trovate: ${ok} su ${todo.length}`);
    onDone?.();
  };
  return (
    <div className="box">
      <b>Durate per le ore viste</b>
      <p className="hint">{todo.length ? `${todo.length} titoli senza durata: le statistiche non li contano nelle ore.` : "Tutti i titoli hanno la durata."}</p>
      {todo.length > 0 && <button className="btn small" disabled={!!busy} onClick={run}>{busy || "↻ Prendi le durate da TMDB"}</button>}
    </div>
  );
}

// ---------- Visibilità di una novità ----------
function Vis({ k, features = {}, say, onDone, label = "Visibilità", def = "admin" }) {
  const cur = features[k] ?? def;
  const set = async (value) => { try { await api("admin/features", { body: { key: k, value } }); say(value === "all" ? "Ora è pubblica per tutti" : value === "admin" ? "Visibile solo agli admin" : "Nascosta"); onDone?.(); } catch { alert("Errore"); } };
  return (
    <div className="box">
      <b>{label}</b>
      <div className="chips">
        {[["off", "Nascosta"], ["admin", "Solo admin"], ["all", "Pubblica"]].map(([v, l]) => <button key={v} className={"chip" + (cur === v ? " on" : "")} onClick={() => set(v)}>{l}</button>)}
      </div>
      {cur !== "all" && <p className="hint">Gli utenti non la vedono. Quando è pronta, premi <b>Pubblica</b>.</p>}
    </div>
  );
}

// ---------- BuyMeACoffee: indirizzo e testo ----------
function Coffee({ coffee = {}, say, onDone }) {
  const [url, setUrl] = useState(coffee.url || "");
  const [text, setText] = useState(coffee.text || "");
  const save = async () => {
    try { await api("admin/coffee", { body: { url, text } }); say("Salvato"); onDone?.(); }
    catch (e) { alert(e.data?.error === "bad url" ? "Il link deve iniziare con https://" : "Errore"); }
  };
  return (
    <div className="box">
      <b>BuyMeACoffee</b>
      <input placeholder="Link (https://buymeacoffee.com/tuonome)" value={url} onChange={(e) => setUrl(e.target.value)} />
      <input placeholder="Testo (es. Offrici un caffè)" maxLength={60} value={text} onChange={(e) => setText(e.target.value)} />
      <button className="btn small" onClick={save}>Salva</button>
      <p className="hint">Compare come card piccola in fondo alla Home e come riga in Impostazioni. Gli utenti possono chiuderla (torna dopo 7 giorni).</p>
    </div>
  );
}

// ---------- Road to Doomsday ----------
function DoomAdmin({ media, doom = {}, q = "", say, onDone }) {
  const [ids, setIds] = useState(doom.ids || []);
  const [mins, setMins] = useState(doom.minutes || {});
  const [date, setDate] = useState(doom.date || "2026-12-16");
  const [dirty, setDirty] = useState(false);
  const [imp, setImp] = useState(false);
  const [busy, setBusy] = useState("");
  const by = Object.fromEntries(media.map((m) => [m.id, m]));
  const mark = (fn) => (...a) => { fn(...a); setDirty(true); };
  const add = mark((id) => id && !ids.includes(id) && setIds([...ids, id]));
  const del = mark((id) => setIds(ids.filter((x) => x !== id)));
  const move = mark((i, j) => { if (j < 0 || j >= ids.length) return; const a = [...ids]; const [x] = a.splice(i, 1); a.splice(j, 0, x); setIds(a); });
  const setMin = mark((id, v) => setMins((p) => ({ ...p, [id]: Math.max(0, Math.round(Number(v) || 0)) })));
  // la lista importata diventa l'ordine: i progetti già presenti e non nella lista restano in fondo
  const applyList = (listed) => { const set = new Set(listed); setIds([...listed, ...ids.filter((x) => !set.has(x))]); setDirty(true); setImp(false); say("Lista applicata: premi Salva Road to Doomsday"); };
  // Durata da TMDB: cerca direttamente per titolo e anno, senza bisogno che il titolo sia già collegato a TMDB nel catalogo
  const getRuntime = async (m) => {
    const qs = new URLSearchParams({ type: m.type, q: m.title, year: String(m.year || "").slice(0, 4) });
    if (m.tmdbId) qs.set("id", m.tmdbId);
    return (await api(`admin/tmdb-runtime?${qs}`)).minutes;
  };
  const fromTmdb = async (m) => {
    try { setMin(m.id, await getRuntime(m)); }
    catch (e) { alert(e.data?.error || "Durata non trovata: scrivila a mano"); }
  };
  const fillMissing = async () => {
    const todo = ids.filter((id) => by[id] && !mins[id]);
    let ok = 0;
    for (let i = 0; i < todo.length; i++) {
      setBusy(`TMDB ${i + 1}/${todo.length}…`);
      try { setMin(todo[i], await getRuntime(by[todo[i]])); ok++; } catch {}
    }
    setBusy("");
    say(`Durate trovate: ${ok} su ${todo.length}`);
  };
  const total = ids.reduce((t, id) => t + (mins[id] || 0), 0);
  const missing = ids.filter((id) => by[id] && !mins[id]).length;
  const save = async () => { try { await api("admin/doomsday", { body: { ids, minutes: mins, date } }); setDirty(false); say("Road to Doomsday salvata"); onDone?.(); } catch { alert("Salvataggio non riuscito"); } };
  return (
    <>
      <p className="hint">Scegli i progetti da vedere prima di Avengers: Doomsday, nell'ordine consigliato, e indica la durata totale in minuti (il tasto TMDB la calcola da solo, anche se il titolo non è collegato a TMDB). La sezione resta visibile fino al 16 dicembre 2026.</p>
      <label className="hint">Data di uscita per il countdown (Italia)</label>
      <input className="in" type="date" value={date} onChange={(e) => { setDate(e.target.value); setDirty(true); }} />
      <select className="in" value="" onChange={(e) => add(e.target.value)}>
        <option value="">+ Aggiungi progetto…</option>
        {[...media].filter((m) => !ids.includes(m.id) && matchQ(m, q)).sort((a, b) => a.title.localeCompare(b.title)).map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
      </select>
      <p className="hint">{ids.length} progetti · {Math.floor(total / 60)}h {total % 60}m totali{missing > 0 && ` · ${missing} senza durata`}</p>
      <button className="btn red small" disabled={!dirty} onClick={save}>Salva Road to Doomsday</button>
      <button className="btn small" style={{ marginLeft: 8 }} onClick={() => setImp(!imp)}><I.Plus size={16} /> Importa lista</button>
      {missing > 0 && <button className="btn small" style={{ marginLeft: 8 }} disabled={!!busy} onClick={fillMissing}>{busy || "↻ Durate mancanti da TMDB"}</button>}
      {imp && <ImportList media={media} onApply={applyList} hint="Incolla un titolo per riga, nell'ordine in cui vanno visti." applyLabel="Applica lista" />}
      {ids.map((id, i) => by[id] && matchQ(by[id], q) && (
        <div className="item" key={id}>
          <b>{i + 1}. {by[id].title}</b>
          <div className="row2">
            <input className="in sm" type="number" min="0" placeholder="minuti" value={mins[id] || ""} onChange={(e) => setMin(id, e.target.value)} />
            <small>min</small>
            <button className="btn small" onClick={() => fromTmdb(by[id])}>↻ TMDB</button>
          </div>
          <div className="actions">
            <button className="btn small" onClick={() => move(i, i - 1)}><I.ArrowUp size={16} /></button>
            <button className="btn small" onClick={() => move(i, i + 1)}><I.ArrowDown size={16} /></button>
            <button className="btn small" onClick={() => del(id)}><I.Trash size={16} /></button>
          </div>
        </div>
      ))}
    </>
  );
}

// ---------- Backup ----------
function Backup({ say }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try { await api("admin/backup", { body: {} }); say("Backup inviato nella chat col bot"); }
    catch (e) { alert(e.data?.error || "Backup non riuscito"); }
    setBusy(false);
  };
  return (
    <div className="box">
      <b>Backup del catalogo</b>
      <p className="hint">Il bot ti manda un file nella chat. Per ripristinarlo, rimandalo al bot con la didascalia <b>/ripristina</b>.</p>
      <button className="btn small" disabled={busy} onClick={run}>{busy ? "Invio…" : "Invia backup in chat"}</button>
    </div>
  );
}

// ---------- Date di uscita da TMDB ----------
// link YouTube (watch, youtu.be, embed, shorts) o chiave di 11 caratteri -> chiave
const ytKey = (v) => { const t = String(v || "").trim(); return (t.match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([A-Za-z0-9_-]{11})/) || (/^[A-Za-z0-9_-]{11}$/.test(t) ? [0, t] : []))[1] || ""; };

function TrailerFetch({ say, onDone }) {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState(null);
  const run = async (force) => {
    setBusy(true);
    try { const r = await api("admin/tmdb-trailers", { body: { force } }); setRes(r); say(r.found.length ? `Trovati ${r.found.length} trailer` : "Nessun trailer nuovo"); onDone?.(); }
    catch (e) { alert(e.data?.error || "Ricerca non riuscita"); }
    setBusy(false);
  };
  return (
    <div className="box">
      <b>Trailer da TMDB</b>
      <p className="hint">Cerca su TMDB il trailer ufficiale dei titoli collegati a TMDB che non ne hanno uno e salva il link YouTube (nella lingua del catalogo, altrimenti in inglese). Gli utenti lo vedono nella scheda solo se la funzione "Novità" è attiva. Puoi cambiarlo a mano dalla scheda del titolo.</p>
      <button className="btn small" disabled={busy} onClick={() => run(false)}>{busy ? "Cerco…" : "Cerca trailer"}</button>
      <button className="btn small" style={{ marginLeft: 8 }} disabled={busy} onClick={() => run(true)}>Riprova anche quelli senza</button>
      {res && (
        <>
          <p className="hint">Trailer trovati: {res.found.length}{res.missing.length ? ` · non trovati: ${res.missing.length}` : ""}{res.noLink.length ? ` · senza collegamento TMDB: ${res.noLink.length}` : ""}</p>
          {res.remaining > 0 && <p className="hint">Ne restano {res.remaining}: premi di nuovo per continuare.</p>}
          {res.missing.length > 0 && <p className="hint">Senza trailer su TMDB: {res.missing.join(", ")}</p>}
          {res.noLink.length > 0 && <p className="hint">Da collegare a TMDB con il bottone TMDB: {res.noLink.join(", ")}</p>}
        </>
      )}
    </div>
  );
}

function TmdbDates({ say, onDone }) {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState(null);
  const run = async () => {
    setBusy(true);
    try { const r = await api("admin/tmdb-dates", { body: {} }); setRes(r); say(r.updated.length ? `Aggiornate ${r.updated.length} date` : "Nessuna data da aggiornare"); onDone?.(); }
    catch (e) { alert(e.data?.error || "Ricerca non riuscita"); }
    setBusy(false);
  };
  return (
    <div className="box">
      <b>Date di uscita da TMDB</b>
      <p className="hint">Cerca su TMDB la data di uscita completa dei titoli che non ce l'hanno (servono per gli anniversari). Se un titolo non è collegato a TMDB lo cerca per nome e anno e lo collega solo se la corrispondenza è sicura. Non tocca le date già presenti.</p>
      <button className="btn small" disabled={busy} onClick={run}>{busy ? "Cerco…" : "Forza ricerca date"}</button>
      {res && (
        <>
          <p className="hint">Date aggiornate: {res.updated.length} · collegati a TMDB: {res.linked.length}{res.failed.length ? ` · senza data su TMDB: ${res.failed.length}` : ""}{res.unsure.length ? ` · non trovati con sicurezza: ${res.unsure.length}` : ""}.</p>
          {res.remaining > 0 && <p className="hint">Ne restano {res.remaining}: premi di nuovo per continuare.</p>}
          {res.failed.length > 0 && <p className="hint">Senza data: {res.failed.join(", ")}</p>}
          {res.unsure.length > 0 && <p className="hint">Da collegare a mano con il bottone TMDB: {res.unsure.join(", ")}</p>}
        </>
      )}
    </div>
  );
}

// ---------- Messaggio a tutti gli utenti ----------
const BC_IT = "Ciao! Il bot ha cambiato indirizzo: da ora trovi tutto su @MarvelStreamingBot. Tocca il pulsante qui sotto, premi START e continua a guardare da lì.";
const BC_EN = "Hi! The bot has a new address: you can now find everything at @MarvelStreamingBot. Tap the button below, press START and keep watching from there.";
function Broadcast({ say }) {
  const [it, setIt] = useState(BC_IT);
  const [en, setEn] = useState("");
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(null);
  const call = (extra) => api("admin/broadcast", { body: { text: it, textEn: en, ...extra } });
  const preview = async () => {
    if (!it.trim()) return alert("Scrivi il messaggio");
    setBusy(true);
    try { const r = await call({ test: true }); say(r.ok ? "Anteprima inviata a te nella chat col bot" : "Non è arrivata: premi START sul bot e riprova"); }
    catch (e) { alert(e.data?.error || "Invio non riuscito"); }
    setBusy(false);
  };
  const sendAll = async () => {
    if (!it.trim()) return alert("Scrivi il messaggio");
    let total = 0;
    try { total = (await call({ countOnly: true })).total; } catch { return alert("Non riesco a contare i destinatari"); }
    if (!total) return alert("Non ci sono utenti a cui scrivere");
    if (!window.confirm(`Inviare questo messaggio a ${total} utenti? Non si può annullare.`)) return;
    setBusy(true);
    let offset = 0, sent = 0, blocked = 0, failed = 0;
    setProg({ done: 0, total, sent, blocked, failed });
    try {
      for (;;) {
        const r = await call({ offset });
        if (r.retry) { await new Promise((ok) => setTimeout(ok, (r.retry + 1) * 1000)); continue; }
        offset = r.next; sent += r.sent; blocked += r.blocked; failed += r.failed;
        setProg({ done: Math.min(offset, total), total, sent, blocked, failed });
        if (r.done) break;
      }
      say(`Messaggio inviato a ${sent} utenti`);
    } catch (e) { alert((e.data?.error || "Invio interrotto") + `: già inviati ${sent}`); }
    setBusy(false);
  };
  return (
    <div className="box">
      <b>Messaggio a tutti gli utenti</b>
      <p className="hint">Arriva nella chat del bot, con un pulsante che apre il nuovo bot. Prima mandalo a te con "Anteprima". Il messaggio parte dal vecchio bot se sul server c\'è la variabile OLD_BOT_TOKEN (il token del vecchio bot), altrimenti dal bot collegato al sito. Chi ha bloccato il bot che lo invia non lo riceve.</p>
      <textarea className="in" rows={4} value={it} onChange={(e) => setIt(e.target.value)} placeholder="Messaggio (italiano)" />
      <textarea className="in" rows={3} value={en} onChange={(e) => setEn(e.target.value)} placeholder="Messaggio in inglese (facoltativo: lo ricevono gli utenti che usano il catalogo inglese)" />
      <button className="btn small" disabled={busy} onClick={preview}>Anteprima a me</button>
      <button className="btn red small" style={{ marginLeft: 8 }} disabled={busy} onClick={sendAll}>{busy ? "Invio…" : "Invia a tutti"}</button>
      {prog && <p className="hint">Inviati {prog.sent} su {prog.total}{prog.blocked ? ` · hanno bloccato il bot: ${prog.blocked}` : ""}{prog.failed ? ` · non riusciti: ${prog.failed}` : ""}{prog.done >= prog.total ? " · finito" : ` · in corso (${prog.done}/${prog.total})`}</p>}
    </div>
  );
}

// ---------- Furbetti (usciti dal canale) ----------
function CheckSubs() {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState(null);
  const run = async () => {
    if (!(await ask("Controllo tutti gli utenti e mando la richiesta di iscrizione a chi non è nel canale. Procedo?"))) return;
    setBusy(true);
    const t = { done: 0, total: 0, out: 0, warned: 0, errors: 0, detail: "" };
    try {
      for (let offset = 0; ;) {
        const r = await api("admin/check-subs", { body: { offset } });
        offset = r.next;
        t.done = r.next; t.total = r.total; t.out += r.out; t.warned += r.warned; t.errors += r.errors; t.detail = r.detail || t.detail;
        setRes({ ...t });
        if (r.done) break;
      }
    } catch (e) { alert(e.data?.error || "Controllo interrotto"); }
    setBusy(false);
  };
  return (
    <div className="box">
      <b>Controllo iscritti al canale</b>
      <p className="hint">Chi è uscito (o non si è mai iscritto) riceve dal bot la richiesta di iscriversi. Gli admin sono esclusi.</p>
      <button className="btn red small" disabled={busy} onClick={run}>{busy ? "Controllo…" : "Controlla e avvisa"}</button>
      {res && <p className="hint">Controllati {res.done} su {res.total} · fuori dal canale: {res.out} · avvisati: {res.warned}{res.errors ? ` · non verificabili: ${res.errors} (${res.detail})` : ""}</p>}
    </div>
  );
}

// ---------- Anniversari ----------
function Anniv({ say }) {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState(null);
  const run = async () => {
    setBusy(true);
    try { setRes(await api("admin/anniv", { body: {} })); say("Ricerca completata"); }
    catch (e) { alert(e.data?.error || "Ricerca non riuscita"); }
    setBusy(false);
  };
  return (
    <div className="box">
      <b>Anniversari di uscita</b>
      <p className="hint">Ogni mattina il bot avvisa solo gli admin se oggi un titolo compie gli anni. Qui puoi forzare la ricerca subito: se c'è qualcosa, ti arriva in chat.</p>
      <button className="btn small" disabled={busy} onClick={run}>{busy ? "Cerco…" : "Forza ricerca"}</button>
      {res && (res.found.length
        ? <p className="hint">Oggi ({res.day}): {res.found.map((x) => `${x.title} (${x.years} ${x.years === 1 ? "anno" : "anni"})`).join(", ")}. Inviato in chat.</p>
        : <p className="hint">Nessun anniversario oggi ({res.day}). Contano solo i titoli con la data di uscita completa.</p>)}
    </div>
  );
}

// ---------- Da collegare (post del canale non riconosciuti con certezza) ----------
function AutoLink({ media, onDone }) {
  const [items, setItems] = useState(null);
  const [recent, setRecent] = useState([]);
  const [pick, setPick] = useState({}); // id -> { mediaId, episodeId }
  const load = () => api("admin/autolink").then((d) => { setRecent(d.recent || []); setItems(d.items); setPick(Object.fromEntries(d.items.map((x) => [x.id, { mediaId: x.mediaId || "", episodeId: x.episodeId || "" }]))); });
  useEffect(() => { load(); }, []);
  if (!items) return <p className="hint">Carico…</p>;
  const check = <LinkCheck />;
  const log = recent.length > 0 && (
    <>
      <h2 className="sub">Collegati di recente</h2>
      {[...recent].reverse().map((r, i) => <div className="item" key={i}><b>{r.saved === false ? "⚠️ " : "✅ "}{r.label}</b><small>{when(r.at)} · <a href={r.link} target="_blank" rel="noreferrer">post</a></small></div>)}
    </>
  );
  if (!items.length) return <>{check}<p className="hint">Nessun post da confermare 🎉</p>{log}</>;
  const epsOf = (mid) => { const m = media.find((x) => x.id === mid); return m?.type === "series" ? [...(m.seasons || [])].sort((a, b) => a.number - b.number).flatMap((s) => [...s.episodes].sort((a, b) => a.number - b.number).map((e) => ({ id: e.id, t: `S${s.number} E${e.number}${e.title ? " · " + e.title : ""}${e.source ? " (già collegato)" : ""}` }))) : null; };
  const set = (id, p) => setPick({ ...pick, [id]: { ...pick[id], ...p } });
  const confirm = async (it) => { try { await api("admin/autolink-confirm", { body: { id: it.id, ...pick[it.id] } }); await load(); onDone?.(); } catch (e) { alert(e.data?.error || "Errore"); } };
  const createTmdb = async (it) => { try { await api("admin/autolink-confirm", { body: { id: it.id, createFromTmdb: true } }); await load(); onDone?.(); } catch (e) { alert(e.data?.error || "Errore"); } };
  const dismiss = async (it) => { await api("admin/autolink-dismiss", { body: { id: it.id } }); load(); };
  return (
    <>
      {check}
      {items.map((it) => {
        const p = pick[it.id] || {}, eps = epsOf(p.mediaId);
        return (
          <div className="item" key={it.id}>
            <b>{it.text}</b>
            <div className="hint">{it.reason}{it.label ? ` — Suggerito: ${it.label}` : ""}</div>
            <small>{when(it.createdAt)} · <a href={it.link} target="_blank" rel="noreferrer">apri post</a></small>
            <select className="in" value={p.mediaId} onChange={(e) => set(it.id, { mediaId: e.target.value, episodeId: "" })}>
              <option value="">— Scegli titolo —</option>
              {[...media].sort((a, b) => a.title.localeCompare(b.title)).map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
            </select>
            {eps && (
              <select className="in" value={p.episodeId} onChange={(e) => set(it.id, { episodeId: e.target.value })}>
                <option value="">— Scegli episodio —</option>
                {eps.map((e) => <option key={e.id} value={e.id}>{e.t}</option>)}
              </select>
            )}
            {it.tmdbSuggest && (
              <div className="hint">
                Suggerito da TMDB: <b>{it.tmdbSuggest.name}</b> {it.tmdbSuggest.year && `(${it.tmdbSuggest.year})`}
                <button className="btn small red" onClick={() => createTmdb(it)}>Crea serie e collega</button>
              </div>
            )}
            <div className="actions">
              <button className="btn small red" onClick={() => confirm(it)}><I.Check size={16} /> Conferma</button>
              <button className="btn small" onClick={() => dismiss(it)}><I.Trash size={16} /> Scarta</button>
            </div>
          </div>
        );
      })}
      {log}
    </>
  );
}

// ricerca progetti (titolo + anno, senza accenti né punteggiatura)
const nz = (t = "") => String(t).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const matchQ = (m, q) => !q || !q.trim() || nz(m.title + " " + (m.year || "")).includes(nz(q));

// ---------- Pannello ----------
// Navigazione dell'admin: 4 sezioni, ognuna con le sue schede
const GROUPS = [
  { id: "catalog", label: "Catalogo", tabs: [["media", "Contenuti"], ["cats", "Categorie"], ["timeline", "Timeline"], ["doom", "Doomsday"], ["autolink", "Da collegare"]] },
  { id: "users", label: "Utenti", tabs: [["requests", "Richieste"], ["reports", "Segnalazioni"]] },
  { id: "data", label: "Dati", tabs: [["stats", "Statistiche"], ["credits", "Limiti R2"]] },
  { id: "tools", label: "Strumenti", tabs: [["features", "Funzioni"], ["titles", "Dati titoli"], ["bot", "Bot e backup"]] },
];
const HINTS = {
  media: "Aggiungi, modifica o elimina film e serie.",
  cats: "Organizza le categorie e le sottocategorie.",
  timeline: "Ordine cronologico dei titoli e chi può vedere la Timeline.",
  doom: "Piano e conto alla rovescia della Road to Doomsday.",
  autolink: "Video appena arrivati nel canale, da collegare al titolo giusto.",
  requests: "Titoli chiesti dagli utenti. Segnali come fatti quando li aggiungi.",
  reports: "Problemi segnalati dagli utenti sui video.",
  stats: "Utenti, video inviati e titoli più guardati.",
  credits: "Spazio e operazioni del bucket R2 rispetto ai limiti gratuiti.",
  features: "Scegli chi può vedere le statistiche personali e MCU Wrapped.",
  titles: "Durate e date di uscita prese da TMDB.",
  bot: "Backup del catalogo, messaggio a tutti gli utenti e controllo degli anniversari.",
};

export default function Admin({ say, onChange }) {
  const [tab, setTab] = useState("media");
  const [q, setQ] = useState("");
  useEffect(() => setQ(""), [tab]);
  const [db, setDb] = useState(null);
  const [form, setForm] = useState(null);
  const [lang, setL] = useState(getLang()); // quale catalogo stai modificando (italiano o inglese)
  const switchLang = (l) => {
    if (l === lang) return;
    setLang(l); setL(l); setDb(null); setForm(null);
    try { sessionStorage.setItem("mv_adminlang", l); } catch {}
    try { sessionStorage.setItem("mv_openadmin", "1"); } catch {}
    location.reload(); // ricarica l'app nella lingua scelta e torna qui
  };
  const shown = (db?.media || []).filter((m) => matchQ(m, q)).sort((a, b) => b.createdAt - a.createdAt);
  const reload = () => api("admin/catalog").then((d) => { setDb(d); onChange?.(); });
  useEffect(() => { api("admin/catalog").then(setDb).catch(() => say("Accesso negato")); }, []);
  const grp = GROUPS.find((g) => g.tabs.some(([k]) => k === tab)) || GROUPS[0];
  const [last, setLast] = useState({}); // ultima scheda aperta in ogni sezione
  useEffect(() => { setLast((l) => ({ ...l, [grp.id]: tab })); }, [tab]);
  const [n, setN] = useState({ req: 0, rep: 0, link: 0 }); // richieste, segnalazioni e video da collegare ancora aperti
  useEffect(() => {
    Promise.allSettled([api("admin/inbox"), api("admin/autolink")]).then(([i, l]) => setN({
      req: i.status === "fulfilled" ? i.value.requests.filter((x) => x.status === "open").length : 0,
      rep: i.status === "fulfilled" ? i.value.reports.filter((x) => x.status === "open").length : 0,
      link: l.status === "fulfilled" ? (l.value.items || []).length : 0,
    }));
  }, [tab]);
  if (!db) return <div className="page">Carico…</div>;
  if (form)
    return <MediaForm init={form} cats={db.categories} onCancel={() => setForm(null)} onDone={() => { setForm(null); reload(); say("Salvato"); }} />;

  const del = async (m) => { if (await ask(`Eliminare «${m.title}»?`)) { await api("admin/media/" + m.id, { method: "DELETE" }); reload(); } };
  const body = () => {
    if (tab === "cats") return <Cats cats={db.categories} media={db.media} reload={reload} />;
    if (tab === "stats") return <Stats />;
    if (tab === "credits") return <Credits say={say} />;
    if (tab === "features") return <><Vis k="lang" label="Versione inglese (scelta lingua per tutti)" def="off" features={db.features} say={say} onDone={reload} /><ResetMyLang say={say} /><Missing /><Vis k="novita" label="Novità: X su Continua a guardare e Segna visto in Timeline" features={db.features} say={say} onDone={reload} /><Vis k="stats" label="Statistiche personali" features={db.features} say={say} onDone={reload} /><Vis k="wrap" label="MCU Wrapped (lancio manuale)" def="off" features={db.features} say={say} onDone={reload} /><Vis k="coffee" label="Card BuyMeACoffee" def="off" features={db.features} say={say} onDone={reload} /><Coffee coffee={db.coffee} say={say} onDone={reload} /></>;
    if (tab === "titles") return <><Runtimes media={db.media} say={say} onDone={reload} /><TmdbDates say={say} onDone={reload} /><TrailerFetch say={say} onDone={reload} /></>;
    if (tab === "bot") return <><Backup say={say} /><Broadcast say={say} /><CheckSubs /><Anniv say={say} /></>;
    if (tab === "timeline") return <><Vis k="timeline" features={db.features} say={say} onDone={reload} /><Timeline media={db.media} timeline={db.timeline} out={db.timelineOut} q={q} say={say} onDone={reload} /></>;
    if (tab === "doom") return <><Vis k="doom" features={db.features} say={say} onDone={reload} /><DoomAdmin media={db.media} doom={db.doomsday} q={q} say={say} onDone={reload} /></>;
    if (tab === "autolink") return <AutoLink media={db.media} onDone={reload} />;
    if (tab === "requests") return <Inbox kind="request" />;
    if (tab === "reports") return <Inbox kind="report" />;
    return (
      <>
        <button className="btn red" onClick={() => setForm({ type: "movie", title: "", year: "", overview: "", categoryIds: [], visible: true, featured: false, seasons: [], source: null })}><I.Plus size={16} /> Aggiungi contenuto</button>
        {q.trim() && !shown.length && <p className="hint">Nessun progetto trovato.</p>}
        {shown.map((m) => (
          <div className="item" key={m.id}>
            <b>{m.title}</b> <small>{m.type === "movie" ? "Film" : `Serie · ${m.seasons?.reduce((n, s) => n + s.episodes.length, 0)} ep.`}{m.visible === false ? " · nascosto" : ""}{m.soon ? " · in arrivo" : ""}</small>
            <div className="actions"><button className="btn small" onClick={() => setForm(m)}><I.Pencil size={16} /> Modifica</button><button className="btn small" onClick={() => del(m)}><I.Trash size={16} /></button></div>
          </div>
        ))}
      </>
    );
  };
  return (
    <div className="page">
      <h1>Admin <span className="badge">ADMIN</span></h1>
      <div className="chips" style={{ marginBottom: 10 }}>
        {[["it", "🇮🇹 Catalogo italiano"], ["en", "🇬🇧 Catalogo inglese"]].map(([v, l]) => <button key={v} className={"chip" + (lang === v ? " on" : "")} onClick={() => switchLang(v)}>{l}</button>)}
      </div>
      <div className="agroups">
        {GROUPS.map((g) => {
          const c = g.id === "users" ? n.req + n.rep : g.id === "catalog" ? n.link : 0;
          return <button key={g.id} className={g.id === grp.id ? "on" : ""} onClick={() => setTab(last[g.id] || g.tabs[0][0])}>{g.label}{c > 0 && <span className="n">{c}</span>}</button>;
        })}
      </div>
      <div className="chips">
        {grp.tabs.map(([k, l]) => {
          const c = k === "requests" ? n.req : k === "reports" ? n.rep : k === "autolink" ? n.link : 0;
          return <button key={k} className={"chip" + (tab === k ? " on" : "")} onClick={() => setTab(k)}>{l}{c > 0 && <span className="n">{c}</span>}</button>;
        })}
      </div>
      <p className="hint">{HINTS[tab]}</p>
      {["media", "timeline", "doom"].includes(tab) && <input className="in" placeholder={`Cerca tra ${db.media.length} progetti…`} value={q} onChange={(e) => setQ(e.target.value)} />}
      {body()}
    </div>
  );
}
