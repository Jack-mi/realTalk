import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { getEvalHistory, type RealTalkStore, setLearnedRuleStatus } from "@realtalk/engine";

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

const UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>realTalk · Local Editorial Studio</title>
<style>
  :root { color-scheme: dark; --bg: #0e1116; --card: #161b22; --border: #30363d; --fg: #e6edf3; --muted: #8b949e; --accent: #58a6ff; --ok: #3fb950; --warn: #d29922; --bad: #f85149; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.5; }
  header { padding: 16px 24px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; }
  h1 { margin: 0; font-size: 18px; }
  select, button { background: var(--card); color: var(--fg); border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 13px; }
  button.ok { border-color: var(--ok); color: var(--ok); }
  button.bad { border-color: var(--bad); color: var(--bad); }
  main { max-width: 1120px; margin: 24px auto; padding: 0 20px; display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 16px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
  .card h2 { margin: 0 0 12px; font-size: 15px; color: var(--accent); }
  .muted { color: var(--muted); font-size: 13px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; border: 1px solid var(--border); margin-right: 6px; }
  .rule { border-top: 1px solid var(--border); padding: 10px 0; }
  .rule:first-child { border-top: none; }
  pre { background: #0b0d11; padding: 10px; border-radius: 6px; overflow: auto; font-size: 12px; max-height: 220px; }
</style>
</head>
<body>
<header>
  <h1>realTalk · Local Editorial Studio</h1>
  <div>
    <label class="muted" for="styleSelect">Style: </label>
    <select id="styleSelect"></select>
  </div>
</header>
<main>
  <section class="card">
    <h2>StyleProfile Voice Radar</h2>
    <div id="radarWrap" class="muted">Loading...</div>
    <div id="profileMeta" class="muted" style="margin-top:8px;"></div>
  </section>
  <section class="card">
    <h2>Learned Rules &amp; P1 Approval</h2>
    <div id="rulesWrap" class="muted">No learned rules yet.</div>
  </section>
  <section class="card">
    <h2>Blind Lineup &amp; Eval Drift</h2>
    <div id="evalWrap" class="muted">No evaluation runs yet.</div>
  </section>
  <section class="card">
    <h2>Recent Drafts &amp; Quality Reports</h2>
    <div id="draftsWrap" class="muted">No drafts yet.</div>
  </section>
</main>
<script>
let currentStyleId = null;
function renderRadar(voice) {
  if (!voice) return '<p class="muted">No active profile synthesized.</p>';
  const axes = [
    ['Casual', voice.formal_casual],
    ['Accessible', voice.technical_accessible],
    ['Playful', voice.serious_playful],
    ['Elaborate', voice.concise_elaborate],
    ['Expressive', voice.reserved_expressive],
  ];
  const cx = 130, cy = 120, r = 80;
  const pts = axes.map((a, i) => {
    const ang = -Math.PI / 2 + (i * 2 * Math.PI) / axes.length;
    const rad = (a[1] / 10) * r;
    return [cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad];
  });
  const grid = [0.25, 0.5, 0.75, 1].map(s => {
    const g = axes.map((_, i) => {
      const ang = -Math.PI / 2 + (i * 2 * Math.PI) / axes.length;
      return (cx + Math.cos(ang) * r * s).toFixed(1) + ',' + (cy + Math.sin(ang) * r * s).toFixed(1);
    }).join(' ');
    return '<polygon points="' + g + '" fill="none" stroke="#30363d" stroke-width="1"/>';
  }).join('');
  const labels = axes.map((a, i) => {
    const ang = -Math.PI / 2 + (i * 2 * Math.PI) / axes.length;
    const lx = cx + Math.cos(ang) * (r + 18);
    const ly = cy + Math.sin(ang) * (r + 18);
    return '<text x="' + lx.toFixed(1) + '" y="' + ly.toFixed(1) + '" fill="#8b949e" font-size="11" text-anchor="middle">' + a[0] + ' (' + a[1] + ')</text>';
  }).join('');
  const poly = pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
  return '<svg width="260" height="240" viewBox="0 0 260 240">' + grid + '<polygon points="' + poly + '" fill="rgba(88,166,255,0.28)" stroke="#58a6ff" stroke-width="2"/>' + labels + '</svg>';
}
async function decideRule(ruleId, status) {
  await fetch('/ui-api/rules/decision', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ styleId: currentStyleId, ruleId, status })
  });
  await refresh();
}
async function refresh() {
  const qs = currentStyleId ? '?styleId=' + encodeURIComponent(currentStyleId) : '';
  const res = await fetch('/ui-api/state' + qs);
  const data = await res.json();
  const sel = document.getElementById('styleSelect');
  sel.innerHTML = data.styles.map(s => '<option value="' + s.id + '">' + s.name + ' (' + s.id + ')</option>').join('');
  if (data.selectedStyleId) {
    currentStyleId = data.selectedStyleId;
    sel.value = currentStyleId;
  }
  const p = data.profile;
  document.getElementById('radarWrap').innerHTML = renderRadar(p && p.voice);
  document.getElementById('profileMeta').innerHTML = p
    ? '<span class="pill">v' + p.version + '</span><span class="pill">' + p.provenance.confidence + '</span><span class="pill">' + p.provenance.corpusDocs + ' train / ' + p.provenance.heldOutDocs + ' held-out</span>'
    : '';
  const rules = (p && p.learnedRules) || [];
  document.getElementById('rulesWrap').innerHTML = rules.length === 0
    ? '<span class="muted">No learned rules yet.</span>'
    : rules.map(r => '<div class="rule"><div><span class="pill">' + r.priority + '</span><span class="pill">' + r.status + '</span><strong>' + r.rule + '</strong></div><div class="muted">' + r.rationale + '</div>' + (r.status === 'pending' ? '<div style="margin-top:6px;"><button class="ok" onclick="decideRule(\\'' + r.id + '\\',\\'active\\')">Approve</button> <button class="bad" onclick="decideRule(\\'' + r.id + '\\',\\'rejected\\')">Reject</button></div>' : '') + '</div>').join('');
  const runs = data.evalHistory || [];
  document.getElementById('evalWrap').innerHTML = runs.length === 0
    ? '<span class="muted">No evaluation runs yet.</span>'
    : runs.map(r => '<div class="rule"><div><strong>' + r.modelId + '</strong> <span class="pill">foolScore: ' + r.realTalkAvgFoolScore.toFixed(3) + '</span>' + (r.baselineAvgFoolScore !== undefined ? '<span class="pill">baseline: ' + r.baselineAvgFoolScore.toFixed(3) + '</span>' : '') + '</div><div class="muted">slop/1k: ' + r.avgSlopPer1k.toFixed(2) + ' · dist: ' + r.avgStylometricDistance.toFixed(3) + '</div></div>').join('');
  const drafts = data.drafts || [];
  document.getElementById('draftsWrap').innerHTML = drafts.length === 0
    ? '<span class="muted">No drafts yet.</span>'
    : drafts.slice(0, 5).map(d => '<div class="rule"><div><span class="pill">' + d.channel + '</span><span class="pill">attempt ' + d.attempt + '</span>' + (d.report.lineup ? '<span class="pill">fool ' + d.report.lineup.foolScore.toFixed(2) + '</span>' : '') + '</div><pre>' + d.formatted.rawText.slice(0, 240) + '</pre></div>').join('');
}
document.getElementById('styleSelect').addEventListener('change', (e) => {
  currentStyleId = e.target.value;
  refresh();
});
refresh();
</script>
</body>
</html>`;

export interface LocalUiHandle {
  url: string;
  port: number;
  server: Server;
  close: () => Promise<void>;
}

export async function startLocalUiServer(params: {
  store: RealTalkStore;
  port?: number;
}): Promise<LocalUiHandle> {
  const requestedPort = params.port ?? 4173;
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && reqUrl.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(UI_HTML);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/ui-api/state") {
      const styles = params.store.listStyles();
      const requestedStyleId = reqUrl.searchParams.get("styleId");
      const selectedStyleId =
        styles.find((s) => s.id === requestedStyleId)?.id ?? styles[0]?.id ?? null;
      const profile = selectedStyleId
        ? (params.store.getActiveProfile(selectedStyleId) ?? null)
        : null;
      const evalHistory = selectedStyleId ? getEvalHistory(params.store, selectedStyleId) : [];
      const drafts = selectedStyleId ? params.store.listDraftsByStyle(selectedStyleId) : [];
      sendJson(res, 200, { styles, selectedStyleId, profile, evalHistory, drafts });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/ui-api/rules/decision") {
      try {
        const raw = await readRequestBody(req);
        const body = JSON.parse(raw) as {
          styleId: string;
          ruleId: string;
          status: "active" | "rejected";
        };
        const updated = setLearnedRuleStatus({
          store: params.store,
          styleId: body.styleId,
          ruleId: body.ruleId,
          status: body.status,
        });
        sendJson(res, 200, { ok: true, profile: updated });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    server,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}
