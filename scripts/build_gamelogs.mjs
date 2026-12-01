// Builds gamelogs_nba_2026.js for NBA Slate IQ from ESPN's public box scores.
// Runs in a GitHub Action every morning (see .github/workflows/gamelogs.yml). No API key needed.
// Incremental: keeps what's already in the file and only fetches games from the last few days
// plus any dates not yet covered.
//
//   node scripts/build_gamelogs.mjs            normal daily run
//   node scripts/build_gamelogs.mjs --full     rebuild the whole season from scratch
import fs from 'node:fs';

const SEASON = 2027;                         // ESPN names the 2026-27 season "2027"
const SEASON_START = '2026-10-15';           // first date scanned (preseason games are skipped by type)
const OUT = 'gamelogs_nba_2026.js';
const REFETCH_DAYS = 3;                      // re-check recent days in case a box score was late or corrected
const SB = d => `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${d}&limit=100`;
const SUM = id => `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=${id}`;
// ESPN codes -> FanDuel codes (FanDuel uses GS, NO, NY, SA, PHO, UTA, WAS).
const ALIAS = { GSW: 'GS', NOP: 'NO', NYK: 'NY', SAS: 'SA', PHX: 'PHO', UTAH: 'UTA', WSH: 'WAS', BRK: 'BKN' };
const fd = t => ALIAS[String(t || '').toUpperCase()] || String(t || '').toUpperCase();
// fga/fta/oreb feed team pace and efficiency; pos (ESPN's G/F/C-style position) feeds points allowed by position.
const COLS = ['date', 'opp', 'home', 'start', 'min', 'pts', 'reb', 'ast', 'stl', 'blk', 'to', 'fg3m', 'team', 'gameId', 'fga', 'fta', 'oreb', 'pos'];

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJson(url){
  for (let a = 0; a < 4; a++){
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (nba-slate-iq gamelogs)' } });
      if (r.ok) return await r.json();
      console.warn(`HTTP ${r.status} ${url}`);
    } catch (e){ console.warn(`fetch error ${url}: ${e.message}`); }
    await sleep(1000 * (a + 1));
  }
  return null;
}
function ymd(d){ return d.toISOString().slice(0, 10); }
function etToday(){ return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })); }

function loadExisting(){
  if (process.argv.includes('--full') || !fs.existsSync(OUT)) return null;
  const txt = fs.readFileSync(OUT, 'utf8');
  const m = txt.match(/const NBA_GAMELOGS = (\{[\s\S]*\});\s*$/);
  if (!m) return null;
  try {
    const d = JSON.parse(m[1]);
    // A file written before columns were added gets rebuilt from scratch so every row has them.
    if (!d.meta || !d.meta.cols || d.meta.cols.length !== COLS.length){ console.log('Column layout changed: rebuilding the whole season.'); return null; }
    return d;
  } catch { return null; }
}

// Box score -> rows. Columns are found by label, not position, since ESPN's order can change.
function parseBox(summary, ev){
  const out = [];
  const comp = ev.competitions[0];
  const sides = {};
  comp.competitors.forEach(c => { sides[c.team.abbreviation] = c; });
  const date = new Date(ev.date).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  for (const tp of (summary.boxscore && summary.boxscore.players) || []){
    const abbr = tp.team.abbreviation, me = sides[abbr];
    const oppC = comp.competitors.find(c => c.team.abbreviation !== abbr);
    const st = (tp.statistics || [])[0]; if (!st) continue;
    const lab = (st.labels || st.names || []).map(x => String(x).toUpperCase());
    const ix = k => lab.indexOf(k);
    const I = { min: ix('MIN'), pts: ix('PTS'), reb: ix('REB'), ast: ix('AST'), stl: ix('STL'), blk: ix('BLK'), to: ix('TO'), tp: ix('3PT'), fg: ix('FG'), ft: ix('FT'), oreb: ix('OREB') };
    if (I.min < 0 || I.pts < 0) throw new Error(`Unexpected box score labels: ${lab.join(',')}`);
    for (const a of st.athletes || []){
      if (a.didNotPlay || !a.stats || !a.stats.length) continue;
      const num = i => { if (i < 0) return 0; const v = parseFloat(String(a.stats[i]).split('-')[0]); return isNaN(v) ? 0 : v; };
      const att = i => { if (i < 0) return 0; const v = parseFloat(String(a.stats[i]).split('-')[1]); return isNaN(v) ? 0 : v; };   // "made-attempted"
      const pos = (a.athlete.position && a.athlete.position.abbreviation) || '';
      const min = num(I.min); if (!min) continue;
      out.push({
        name: a.athlete.displayName, espnId: a.athlete.id,
        row: [date, fd(oppC.team.abbreviation), me && me.homeAway === 'home' ? 1 : 0, a.starter ? 1 : 0, min,
              num(I.pts), num(I.reb), num(I.ast), num(I.stl), num(I.blk), num(I.to), num(I.tp), fd(abbr), String(ev.id),
              att(I.fg), att(I.ft), num(I.oreb), pos]
      });
    }
  }
  return out;
}

async function main(){
  const prev = loadExisting();
  const data = prev || { meta: {}, players: {} };
  const today = etToday();
  const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
  let from = new Date(SEASON_START + 'T12:00:00Z');
  if (prev && prev.meta && prev.meta.through){
    const f = new Date(prev.meta.through + 'T12:00:00Z'); f.setDate(f.getDate() - REFETCH_DAYS + 1);
    if (f > from) from = f;
  }
  const fromStr = ymd(from), dates = [];
  for (const d = new Date(from); ymd(d) <= ymd(yesterday); d.setDate(d.getDate() + 1)) dates.push(ymd(d));
  console.log(`Scanning ${dates.length} date(s): ${dates[0] || '-'} to ${dates[dates.length - 1] || '-'}`);

  // Drop rows in the re-fetched window so corrected box scores replace them cleanly.
  for (const k of Object.keys(data.players)){
    data.players[k].w = data.players[k].w.filter(r => r[0] < fromStr);
  }

  let games = 0, rows = 0, lastDate = prev && prev.meta ? prev.meta.through : null;
  for (const d of dates){
    const sb = await getJson(SB(d.replace(/-/g, '')));
    if (!sb){ console.warn(`No scoreboard for ${d}; stopping here so the next run retries it.`); break; }
    const evs = (sb.events || []).filter(e => {
      const t = e.season && e.season.type;                     // 2 = regular season (incl. NBA Cup), 3 = playoffs, 5 = play-in
      const done = e.status && e.status.type && e.status.type.completed;
      return done && (t === 2 || t === 3 || t === 5) && (!e.season.year || e.season.year === SEASON);
    });
    for (const ev of evs){
      const sm = await getJson(SUM(ev.id));
      if (!sm){ console.warn(`No box score for game ${ev.id} on ${d}`); continue; }
      const got = parseBox(sm, ev);
      for (const g of got){
        const key = g.espnId;
        const p = data.players[key] = data.players[key] || { n: g.name, w: [] };
        p.n = g.name; p.t = g.row[12];
        p.w.push(g.row); rows++;
      }
      games++;
      await sleep(150);
    }
    if (evs.length) lastDate = d;
  }
  for (const k of Object.keys(data.players)){
    const p = data.players[k];
    p.w.sort((a, b) => a[0].localeCompare(b[0]));
    if (!p.w.length) delete data.players[k];
  }
  const nPlayers = Object.keys(data.players).length;
  if (!nPlayers){ console.error('No players parsed - stopping without writing, so the existing file is kept.'); process.exit(1); }
  data.meta = { source: 'ESPN box scores', season: '2026-27', cols: COLS, through: lastDate, pulled: ymd(new Date()), players: nPlayers };
  fs.writeFileSync(OUT, '// NBA 2026-27 player game logs (ESPN box scores), built daily by GitHub Actions. Load before app code.\nconst NBA_GAMELOGS = ' + JSON.stringify(data) + ';\n');
  console.log(`Done: ${games} game(s), ${rows} player rows added; ${nPlayers} players total, through ${lastDate}.`);
}
main().catch(e => { console.error(e); process.exit(1); });
